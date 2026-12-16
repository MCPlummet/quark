use matrix_sdk::{
    media::{MediaFormat, MediaRequestParameters, MediaThumbnailSettings},
    ruma::{
        api::client::media::create_content,
        events::room::{EncryptedFile, MediaSource},
        MxcUri, UInt,
    },
    Client, Room, TransmissionProgress,
};
use eyeball::SharedObservable;
use matrix_sdk_base::crypto::AttachmentEncryptor;
use serde::{Deserialize, Serialize};
use std::path::Path;
use tracing::{info, warn};

use crate::media_cache::MediaCache;

/// Result of a media download — base64-encoded bytes + mime type.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaDownload {
    /// Base64-encoded file content.
    pub data_base64: String,
    pub mime_type: String,
    pub filename: Option<String>,
}

/// Encode bytes to base64 without an external crate.
pub(crate) fn to_base64(data: &[u8]) -> String {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut result = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = if chunk.len() > 1 { chunk[1] as usize } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as usize } else { 0 };

        result.push(CHARS[b0 >> 2] as char);
        result.push(CHARS[((b0 & 3) << 4) | (b1 >> 4)] as char);
        if chunk.len() > 1 {
            result.push(CHARS[((b1 & 0xf) << 2) | (b2 >> 6)] as char);
        } else {
            result.push('=');
        }
        if chunk.len() > 2 {
            result.push(CHARS[b2 & 0x3f] as char);
        } else {
            result.push('=');
        }
    }
    result
}

/// Decode standard base64 to bytes.
pub(crate) fn from_base64(s: &str) -> Result<Vec<u8>, String> {
    const VALS: [i8; 256] = {
        let mut v = [-1i8; 256];
        let chars = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut i = 0usize;
        while i < chars.len() {
            v[chars[i] as usize] = i as i8;
            i += 1;
        }
        v
    };
    let s = s.trim_end_matches('=');
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let a = VALS[bytes[i] as usize];
        if a < 0 { return Err(format!("Invalid base64 char at {i}")); }
        if i + 1 >= bytes.len() { break; }
        let b = VALS[bytes[i + 1] as usize];
        if b < 0 { return Err(format!("Invalid base64 char at {}", i + 1)); }
        out.push(((a as u8) << 2) | ((b as u8) >> 4));
        if i + 2 >= bytes.len() { break; }
        let c = VALS[bytes[i + 2] as usize];
        if c < 0 { return Err(format!("Invalid base64 char at {}", i + 2)); }
        out.push(((b as u8) << 4) | ((c as u8) >> 2));
        if i + 3 >= bytes.len() { break; }
        let d = VALS[bytes[i + 3] as usize];
        if d < 0 { return Err(format!("Invalid base64 char at {}", i + 3)); }
        out.push(((c as u8) << 6) | (d as u8));
        i += 4;
    }
    Ok(out)
}

/// Public interface to decode a base64 string to bytes.
pub fn decode_base64(s: &str) -> Result<Vec<u8>, String> {
    from_base64(s)
}

/// Decide encryption from a room's encryption state, `None` when it could not
/// be read.
///
/// The two ways to be wrong are not symmetric: encrypting in a plaintext room
/// is merely unnecessary, while uploading in the clear to an encrypted room
/// publishes the file to anyone who can reach the media endpoint (#81). So an
/// unreadable state encrypts.
///
/// Split from `room_needs_encryption` only so that direction can be pinned by a
/// test — `Room` needs a live client, this does not.
fn encrypt_for_room_state(is_encrypted: Option<bool>) -> bool {
    is_encrypted.unwrap_or(true)
}

/// Whether attachments sent to `room` must be encrypted before upload.
async fn room_needs_encryption(room: &Room) -> bool {
    encrypt_for_room_state(room.latest_encryption_state().await.ok().map(|s| s.is_encrypted()))
}

/// Turn a failed upload into the message the user sees.
///
/// Pure so it can be tested without a homeserver: the callers below pull the
/// HTTP status and errcode out of matrix-sdk's error and hand them here.
///
/// A file over the homeserver's (or its reverse proxy's — nginx's
/// `client_max_body_size` answers with an HTML page, so there is no errcode)
/// size limit comes back as HTTP 413 / `M_TOO_LARGE`, which matrix-sdk renders
/// as "the server returned an error: [413] <non-json-bytes>" (#151). The client
/// cannot make that upload succeed, so say what happened instead. Any other
/// failure keeps `context` plus the SDK's own text.
pub(crate) fn upload_error_message(
    context: &str,
    status: Option<u16>,
    errcode_too_large: bool,
    size_bytes: usize,
    raw: &str,
) -> String {
    if status == Some(413) || errcode_too_large {
        return format!(
            "File ({}) is too large for your homeserver's upload limit. \
             Try a smaller file, or ask your server admin to raise the limit.",
            format_megabytes(size_bytes)
        );
    }
    format!("{context}: {raw}")
}

/// Render a byte count as megabytes with one decimal ("56.3 MB"), in binary
/// units (1 MB = 1024² bytes) to match the attachment row's `formatBytes`, so
/// the size in the error agrees with the one the user just watched upload.
fn format_megabytes(bytes: usize) -> String {
    format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
}

/// `upload_error_message` for a client-API error, whichever matrix-sdk wrapper
/// it arrived in.
fn client_api_upload_error(
    context: &str,
    api: Option<&matrix_sdk::ruma::api::error::Error>,
    size_bytes: usize,
    raw: &dyn std::fmt::Display,
) -> String {
    use matrix_sdk::ruma::api::error::ErrorKind;
    let status = api.map(|e| e.status_code.as_u16());
    let too_large = api.is_some_and(|e| matches!(e.error_kind(), Some(ErrorKind::TooLarge)));
    upload_error_message(context, status, too_large, size_bytes, &raw.to_string())
}

/// Map an upload failure. Plain, encrypted and avatar uploads all report
/// `matrix_sdk::Error` as of matrix-sdk 0.20.
///
/// Since 0.20 the SDK also refuses a file over the homeserver's advertised
/// `m.upload.size` itself, before any request (`MediaTooLargeToUpload`). That
/// is the same situation as the server's 413, so it gets the same message
/// (#191).
pub(crate) fn map_upload_sdk_error(
    context: &str,
    e: &matrix_sdk::Error,
    size_bytes: usize,
) -> String {
    if matches!(
        e,
        matrix_sdk::Error::Media(matrix_sdk::media::MediaError::MediaTooLargeToUpload { .. })
    ) {
        return upload_error_message(context, None, true, size_bytes, &e.to_string());
    }
    client_api_upload_error(context, e.as_client_api_error(), size_bytes, e)
}

/// Upload `data` to the media repository, unencrypted, reporting progress on
/// `progress`. Every upload in the app goes through here — plain, encrypted
/// (as ciphertext, from `upload_encrypted_bytes`), avatars and pack images.
///
/// matrix-sdk 0.20's `Media::upload` first asks the homeserver for its
/// `m.upload.size` and fails the upload outright when it cannot learn it: the
/// key is optional in the spec and some servers (or proxies) leave it out, and
/// a failed `/media/config` or `/versions` request fails it the same way
/// (#191). The SDK offers no way to skip that check or to seed the limit, so
/// ask first with the SDK's own (caching) lookup: when the limit is known, the
/// SDK's upload runs its pre-flight check as intended; when it is not, send the
/// upload request directly and let the server's own 413 decide.
///
/// Progress streams only when `progress` already has a subscriber before this
/// is awaited — see `upload_media_with_progress`.
pub(crate) async fn upload_bytes(
    client: &Client,
    mime: &mime::Mime,
    data: Vec<u8>,
    progress: SharedObservable<TransmissionProgress>,
) -> Result<create_content::v3::Response, matrix_sdk::Error> {
    match client.load_or_fetch_max_upload_size().await {
        Ok(_) => {
            client
                .media()
                .upload(mime, data, None)
                .with_send_progress_observable(progress)
                .await
        }
        Err(e) => {
            warn!("Upload size limit unknown ({e}); uploading without the pre-flight size check");
            let config = client.request_config().timeout(upload_timeout(data.len()));
            let mut request = create_content::v3::Request::new(data);
            request.content_type = Some(mime.essence_str().to_owned());
            Ok(client
                .send(request)
                .with_request_config(config)
                .with_send_progress_observable(progress)
                .await?)
        }
    }
}

/// The request timeout for an upload of `len` bytes, as matrix-sdk's
/// `Media::upload` picks it (its `reasonable_upload_timeout` is crate-private):
/// a conservative 1 Mbps, but never under five minutes.
fn upload_timeout(len: usize) -> std::time::Duration {
    const UPLOAD_SPEED_BYTES_PER_SEC: u64 = 125_000;
    const MIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5 * 60);
    std::time::Duration::from_secs(len as u64 / UPLOAD_SPEED_BYTES_PER_SEC).max(MIN_TIMEOUT)
}

/// Encrypt `data` as an attachment and upload the ciphertext through
/// `upload_bytes`, returning the `EncryptedFile` (URL plus key material) an
/// event references it by. What `Client::upload_encrypted_file` does, except
/// that the upload itself survives a homeserver that does not advertise its
/// size limit (#191).
async fn upload_encrypted_bytes(
    client: &Client,
    data: Vec<u8>,
    progress: SharedObservable<TransmissionProgress>,
) -> Result<EncryptedFile, matrix_sdk::Error> {
    use std::io::Read;
    let mut cursor = std::io::Cursor::new(data);
    let mut encryptor = AttachmentEncryptor::new(&mut cursor);
    let mut ciphertext = Vec::new();
    encryptor.read_to_end(&mut ciphertext)?;
    let response =
        upload_bytes(client, &mime::APPLICATION_OCTET_STREAM, ciphertext, progress).await?;
    let keys = encryptor.finish();
    Ok(EncryptedFile::new(response.content_uri, keys.encryption_info, keys.hashes))
}

/// Upload a file to the homeserver and return the source to reference it by.
///
/// Returns a `MediaSource` rather than an mxc URL because an encrypted upload
/// produces key material that has to travel into the event beside the URL, and
/// a bare `String` cannot carry it. Taking the `Room` rather than a bool means
/// no caller can forget to ask (#81).
pub async fn upload_media(
    client: &Client,
    room: &Room,
    data: Vec<u8>,
    mime_type: &str,
) -> Result<MediaSource, String> {
    let mime: mime::Mime = mime_type
        .parse()
        .map_err(|e| format!("Invalid MIME type: {e}"))?;

    if room_needs_encryption(room).await {
        let size = data.len();
        let file = upload_encrypted_bytes(client, data, SharedObservable::default())
            .await
            .map_err(|e| map_upload_sdk_error("Failed to upload encrypted media", &e, size))?;
        info!(url = %file.url, "Media uploaded (encrypted)");
        return Ok(MediaSource::Encrypted(Box::new(file)));
    }

    let uri = upload_plain(client, &mime, data).await?;
    info!(url = %uri, "Media uploaded");
    Ok(MediaSource::Plain(uri))
}

/// Upload bytes to the homeserver's media repo, unencrypted.
///
/// Shared by the only two callers that do a plain upload — `upload_media`'s
/// non-encrypted branch and `upload_file` — so the call and its error text live
/// in one place. Takes an already-parsed mime: `upload_media` needs one for the
/// encrypted branch as well, and parsing it twice to share this would be a
/// strange trade.
async fn upload_plain(
    client: &Client,
    mime: &mime::Mime,
    data: Vec<u8>,
) -> Result<matrix_sdk::ruma::OwnedMxcUri, String> {
    let size = data.len();
    let response = upload_bytes(client, mime, data, SharedObservable::default())
        .await
        .map_err(|e| map_upload_sdk_error("Failed to upload media", &e, size))?;
    Ok(response.content_uri)
}

/// Download media from an mxc:// URL, consulting the disk cache first.
///
/// If `cache` is `Some`, a cache hit returns the stored bytes without hitting
/// the network. On a cache miss the bytes are fetched and then stored.
pub async fn download_media(
    client: &Client,
    mxc_url: &str,
    allow_thumbnail: bool,
    thumbnail_width: Option<u32>,
    thumbnail_height: Option<u32>,
) -> Result<MediaDownload, String> {
    download_media_with_cache(client, mxc_url, allow_thumbnail, thumbnail_width, thumbnail_height, None, None).await
}

/// Sniff the MIME type of a byte slice from its magic bytes.
/// Returns the detected type, or `"application/octet-stream"` as a fallback.
fn sniff_mime_type(data: &[u8]) -> &'static str {
    match data {
        [0x47, 0x49, 0x46, ..] => "image/gif",          // GIF87a / GIF89a
        [0x52, 0x49, 0x46, 0x46, _, _, _, _, 0x57, 0x45, 0x42, 0x50, ..] => "image/webp", // RIFF....WEBP
        [0x89, 0x50, 0x4e, 0x47, ..] => "image/png",    // PNG
        [0xff, 0xd8, 0xff, ..] => "image/jpeg",         // JPEG
        [0x00, 0x00, 0x00, _, 0x66, 0x74, 0x79, 0x70, ..] => "video/mp4", // ftyp box
        _ => "application/octet-stream",
    }
}

/// Like `download_media` but with an optional cache and optional E2EE encryption info.
///
/// `encryption_info` is a JSON-serialized `EncryptedFile` (from `ruma_events::room`).
/// When provided, the source is treated as E2EE-encrypted and the SDK handles decryption.
pub async fn download_media_with_cache(
    client: &Client,
    mxc_url: &str,
    allow_thumbnail: bool,
    thumbnail_width: Option<u32>,
    thumbnail_height: Option<u32>,
    cache: Option<&MediaCache>,
    encryption_info: Option<&str>,
) -> Result<MediaDownload, String> {
    // Build a cache key that includes thumbnail dimensions so full and thumbnail
    // variants are stored independently.
    let cache_key = if allow_thumbnail {
        let w = thumbnail_width.unwrap_or(320);
        let h = thumbnail_height.unwrap_or(240);
        format!("{mxc_url}?thumb={w}x{h}")
    } else {
        mxc_url.to_string()
    };

    // Cache hit: read file from disk and return base64-encoded bytes.
    if let Some(cache) = cache {
        if let Some(cached) = cache.get(&cache_key) {
            match std::fs::read(&cached.path) {
                Ok(bytes) => {
                    info!(url = %mxc_url, "Media cache hit");
                    return Ok(MediaDownload {
                        data_base64: to_base64(&bytes),
                        mime_type: cached.mime_type,
                        filename: None,
                    });
                }
                Err(e) => {
                    // Stale index entry; fall through to re-download.
                    tracing::warn!("Cache file missing, re-downloading: {e}");
                    let _ = cache.remove(&cache_key);
                }
            }
        }
    }

    // Cache miss (or no cache): fetch from the homeserver.
    let mxc_uri = <&MxcUri>::try_from(mxc_url).map_err(|e| format!("Invalid mxc URI: {e}"))?;

    // Use an encrypted source when key material is available (E2EE rooms); the
    // SDK will authenticate, download, and decrypt the ciphertext automatically.
    let source = if let Some(info_json) = encryption_info {
        use matrix_sdk::ruma::events::room::EncryptedFile;
        let file: EncryptedFile = serde_json::from_str(info_json)
            .map_err(|e| format!("Invalid encryption info: {e}"))?;
        MediaSource::Encrypted(Box::new(file))
    } else {
        MediaSource::Plain(mxc_uri.to_owned())
    };

    let format = if allow_thumbnail {
        let width = thumbnail_width.unwrap_or(320);
        let height = thumbnail_height.unwrap_or(240);
        MediaFormat::Thumbnail(MediaThumbnailSettings::new(
            UInt::try_from(width as u64).unwrap_or(UInt::from(320u32)),
            UInt::try_from(height as u64).unwrap_or(UInt::from(240u32)),
        ))
    } else {
        MediaFormat::File
    };

    let request = MediaRequestParameters { source, format };

    let bytes = client
        .media()
        .get_media_content(&request, true)
        .await
        .map_err(|e| format!("Failed to download media: {e}"))?;

    // Detect the actual MIME type from magic bytes so animated GIF/WEBP
    // data URLs are constructed with the correct type and animate in the UI.
    let mime_type = sniff_mime_type(&bytes).to_string();

    // Store in cache (best-effort; errors are logged but not propagated).
    if let Some(cache) = cache {
        if let Err(e) = cache.put(&cache_key, &bytes, &mime_type) {
            tracing::warn!("Failed to cache media {mxc_url}: {e}");
        } else {
            info!(url = %mxc_url, "Media cached");
        }
    }

    let data_base64 = to_base64(&bytes);
    Ok(MediaDownload {
        data_base64,
        mime_type,
        filename: None,
    })
}

/// Upload a file from disk to the homeserver.
pub async fn upload_file(
    client: &Client,
    file_path: &str,
) -> Result<String, String> {
    let path = Path::new(file_path);

    if !path.exists() {
        return Err(format!("File not found: {file_path}"));
    }

    let data = std::fs::read(path).map_err(|e| format!("Failed to read file: {e}"))?;

    let mime_type = match path.extension().and_then(|e| e.to_str()) {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mp3") => "audio/mpeg",
        Some("ogg") => "audio/ogg",
        Some("pdf") => "application/pdf",
        _ => "application/octet-stream",
    };

    // Deliberately not routed through `upload_media`: that one takes a `Room` in
    // order to ask whether the upload has to be encrypted (#81), and this path
    // has no room to ask about — it is not a room attachment. Only the plain
    // upload leg is shared.
    let mime: mime::Mime = mime_type
        .parse()
        .map_err(|e| format!("Invalid MIME type: {e}"))?;
    let mxc_url = upload_plain(client, &mime, data).await?.to_string();

    info!(url = %mxc_url, "File uploaded");
    Ok(mxc_url)
}

// ── Attachment upload progress ───────────────────────────────────────────────

/// Tauri event carrying real byte progress for an in-flight attachment upload.
/// The frontend correlates events to its composer row via `upload_id`, which it
/// mints and passes to `send_file` / `send_video` / `send_pasted_image`.
pub const EVENT_ATTACHMENT_PROGRESS: &str = "quark://attachment/progress";

/// Payload of [`EVENT_ATTACHMENT_PROGRESS`].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttachmentProgress {
    pub upload_id: String,
    /// Bytes handed to the transport so far.
    pub transferred: u64,
    /// Total bytes of the request body (0 until the SDK records it).
    pub total: u64,
}

/// How often progress may be reported when the percentage hasn't moved.
/// Percentage changes are always reported, so this only paces uploads big
/// enough that a single percent takes a while.
const PROGRESS_MIN_INTERVAL: std::time::Duration = std::time::Duration::from_millis(250);

/// Upload a file to the homeserver, reporting real transfer progress.
///
/// matrix-sdk only *streams* — and therefore only measures — a request body
/// when something is subscribed to its send-progress observable before the
/// request is awaited (`subscriber_count() != 0` in its native http client), so
/// the subscribe-then-await ordering here is load-bearing, and `upload_media`
/// deliberately stays subscription-free for callers that don't need progress.
///
/// The observable only advances while the upload future is polled, so the
/// subscriber is drained on a side task that is aborted once the upload
/// resolves.
pub async fn upload_media_with_progress<F>(
    client: &Client,
    room: &Room,
    data: Vec<u8>,
    mime_type: &str,
    on_progress: F,
) -> Result<MediaSource, String>
where
    F: Fn(u64, u64) + Send + 'static,
{
    let mime: mime::Mime = mime_type
        .parse()
        .map_err(|e| format!("Invalid MIME type: {e}"))?;

    // Both legs end in `upload_bytes`, which hands the observable to whichever
    // request it sends, so the encrypted leg reports real bytes exactly as the
    // plain one does — the progress row (#63) does not care which path ran. What
    // it measures on the encrypted leg is the ciphertext, which is what actually
    // goes over the wire.
    let size = data.len();
    if room_needs_encryption(room).await {
        let observable = SharedObservable::<TransmissionProgress>::new(Default::default());
        let pump = spawn_progress_pump(observable.subscribe(), on_progress);

        let result = upload_encrypted_bytes(client, data, observable).await;
        pump.abort();

        let file = result
            .map_err(|e| map_upload_sdk_error("Failed to upload encrypted media", &e, size))?;
        info!(url = %file.url, "Media uploaded (encrypted, with progress)");
        return Ok(MediaSource::Encrypted(Box::new(file)));
    }

    let observable = SharedObservable::<TransmissionProgress>::new(Default::default());
    let pump = spawn_progress_pump(observable.subscribe(), on_progress);

    let response = upload_bytes(client, &mime, data, observable).await;
    pump.abort();

    let response =
        response.map_err(|e| map_upload_sdk_error("Failed to upload media", &e, size))?;

    info!(url = %response.content_uri, "Media uploaded (with progress)");
    Ok(MediaSource::Plain(response.content_uri))
}

/// Drain a send-progress subscriber onto `on_progress`, paced by
/// `PROGRESS_MIN_INTERVAL`.
///
/// The observable only advances while the upload future is polled, so this runs
/// on a side task that the caller aborts once the upload resolves.
fn spawn_progress_pump<S, F>(mut progress: S, on_progress: F) -> tokio::task::JoinHandle<()>
where
    // Generic over the stream rather than naming eyeball's `Subscriber`, so a
    // test can feed it any stream; callers pass `SharedObservable::subscribe()`
    // on the observable they hand to `upload_bytes`.
    S: futures_util::Stream<Item = matrix_sdk::TransmissionProgress> + Unpin + Send + 'static,
    F: Fn(u64, u64) + Send + 'static,
{
    use futures_util::StreamExt;
    tokio::spawn(async move {
        let mut last_percent = u64::MAX;
        let mut last_emit: Option<std::time::Instant> = None;
        while let Some(p) = progress.next().await {
            let transferred = p.current as u64;
            let total = p.total as u64;
            let percent = (transferred * 100).checked_div(total).unwrap_or(0);
            let stale = last_emit.is_none_or(|t| t.elapsed() >= PROGRESS_MIN_INTERVAL);
            if percent != last_percent || stale {
                last_percent = percent;
                last_emit = Some(std::time::Instant::now());
                on_progress(transferred, total);
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── upload error mapping (#151) ──────────────────────────────────────────

    #[test]
    fn http_413_without_errcode_names_the_size_limit() {
        // nginx's client_max_body_size: 413 with an HTML body, no errcode.
        let msg = upload_error_message(
            "Failed to upload media",
            Some(413),
            false,
            59_000_000,
            "the server returned an error: [413] <non-json-bytes>",
        );
        assert!(msg.contains("too large for your homeserver's upload limit"), "{msg}");
        assert!(msg.contains("56.3 MB"), "{msg}");
        assert!(!msg.contains("non-json"), "{msg}");
    }

    #[test]
    fn m_too_large_errcode_is_mapped_even_without_413() {
        let msg = upload_error_message("Failed to upload media", Some(400), true, 1_572_864, "raw");
        assert!(msg.contains("too large"), "{msg}");
        assert!(msg.contains("1.5 MB"), "{msg}");
    }

    #[test]
    fn other_upload_errors_keep_context_and_sdk_text() {
        let msg = upload_error_message("Failed to upload encrypted media", Some(500), false, 10, "boom");
        assert_eq!(msg, "Failed to upload encrypted media: boom");
        let msg = upload_error_message("Failed to upload media", None, false, 10, "timed out");
        assert_eq!(msg, "Failed to upload media: timed out");
    }

    #[test]
    fn client_api_413_error_routes_to_size_message() {
        use matrix_sdk::ruma::api::error::{Error, ErrorBody};
        let err = Error::new(
            matrix_sdk::ruma::exports::http::StatusCode::PAYLOAD_TOO_LARGE,
            ErrorBody::NotJson {
                bytes: Default::default(),
                deserialization_error: std::sync::Arc::new(
                    serde_json::from_str::<serde_json::Value>("<html>").unwrap_err(),
                ),
            },
        );
        let msg = client_api_upload_error("Failed to upload media", Some(&err), 59_000_000, &"raw");
        assert!(msg.contains("56.3 MB"), "{msg}");
    }

    /// A 413 with a non-JSON body, wrapped the way matrix-sdk hands it back.
    fn non_json_413() -> matrix_sdk::ruma::api::error::Error {
        use matrix_sdk::ruma::api::error::{Error, ErrorBody};
        Error::new(
            matrix_sdk::ruma::exports::http::StatusCode::PAYLOAD_TOO_LARGE,
            ErrorBody::NotJson {
                bytes: Default::default(),
                deserialization_error: std::sync::Arc::new(
                    serde_json::from_str::<serde_json::Value>("<html>").unwrap_err(),
                ),
            },
        )
    }

    fn wrap_http(err: matrix_sdk::ruma::api::error::Error) -> matrix_sdk::HttpError {
        use matrix_sdk::ruma::api::error::FromHttpResponseError;
        use matrix_sdk::RumaApiError;
        matrix_sdk::HttpError::Api(Box::new(FromHttpResponseError::Server(RumaApiError::MatrixError(err))))
    }

    // Pins the real unwrapping, so a matrix-sdk upgrade that changes the error
    // nesting fails here instead of bringing back "[413] <non-json-bytes>".
    #[test]
    fn upload_sdk_413_maps_through_sdk_wrappers() {
        let e = matrix_sdk::Error::Http(Box::new(wrap_http(non_json_413())));
        let msg = map_upload_sdk_error("Failed to upload encrypted media", &e, 59_000_000);
        assert!(msg.contains("too large for your homeserver's upload limit"), "{msg}");
    }
    // ── uploads on matrix-sdk 0.20's size pre-check (#191) ───────────────────

    #[test]
    fn sdk_too_large_to_upload_gets_the_size_limit_message() {
        use matrix_sdk::media::MediaError;
        use matrix_sdk::ruma::uint;
        let e = matrix_sdk::Error::Media(MediaError::MediaTooLargeToUpload {
            max: uint!(1_000_000),
            current: uint!(59_000_000),
        });
        let msg = map_upload_sdk_error("Failed to upload media", &e, 59_000_000);
        assert!(msg.contains("too large for your homeserver's upload limit"), "{msg}");
        assert!(msg.contains("56.3 MB"), "{msg}");
    }

    #[test]
    fn unknown_size_limit_alone_is_not_reported_as_too_large() {
        use matrix_sdk::media::MediaError;
        let e = matrix_sdk::Error::Media(MediaError::FetchMaxUploadSizeFailed("nope".into()));
        let msg = map_upload_sdk_error("Failed to upload media", &e, 10);
        assert!(msg.starts_with("Failed to upload media: "), "{msg}");
    }

    mod homeserver {
        use super::super::*;
        use crate::matrix::test_support::TestHomeserver;
        use serde_json::json;
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, ResponseTemplate};

        const UPLOAD: &str = "/_matrix/media/v3/upload";

        /// `/media/config` answering `body` (the test server advertises v1.1,
        /// so the SDK asks the unauthenticated v3 endpoint).
        async fn mount_media_config(hs: &TestHomeserver, body: serde_json::Value) {
            Mock::given(method("GET"))
                .and(path("/_matrix/media/v3/config"))
                .respond_with(ResponseTemplate::new(200).set_body_json(body))
                .mount(&hs.server)
                .await;
        }

        async fn mount_upload(hs: &TestHomeserver, response: ResponseTemplate) {
            Mock::given(method("POST"))
                .and(path(UPLOAD))
                .respond_with(response)
                .mount(&hs.server)
                .await;
        }

        fn uploaded() -> ResponseTemplate {
            ResponseTemplate::new(200).set_body_json(json!({ "content_uri": "mxc://example.org/up" }))
        }

        #[tokio::test]
        async fn uploads_when_the_server_does_not_advertise_m_upload_size() {
            let hs = TestHomeserver::new().await;
            mount_media_config(&hs, json!({})).await;
            mount_upload(&hs, uploaded()).await;

            let response = upload_bytes(&hs.client, &mime::IMAGE_PNG, vec![0; 64], Default::default())
                .await
                .expect("upload without m.upload.size");
            assert_eq!(response.content_uri.as_str(), "mxc://example.org/up");
            assert_eq!(hs.requests_to(UPLOAD).await, 1);
        }

        #[tokio::test]
        async fn uploads_when_media_config_itself_fails() {
            let hs = TestHomeserver::new().await;
            // `/media/config` left unmounted: it answers 404.
            mount_upload(&hs, uploaded()).await;

            upload_bytes(&hs.client, &mime::IMAGE_PNG, vec![0; 64], Default::default())
                .await
                .expect("upload despite a failed /media/config");
            assert_eq!(hs.requests_to(UPLOAD).await, 1);
        }

        #[tokio::test]
        async fn encrypted_upload_works_without_m_upload_size() {
            let hs = TestHomeserver::new().await;
            mount_media_config(&hs, json!({})).await;
            mount_upload(&hs, uploaded()).await;

            let plaintext = b"attack at dawn".to_vec();
            let file = upload_encrypted_bytes(&hs.client, plaintext.clone(), Default::default())
                .await
                .expect("encrypted upload without m.upload.size");
            assert_eq!(file.url.as_str(), "mxc://example.org/up");

            // What went over the wire is ciphertext, typed as opaque bytes.
            let requests = hs.server.received_requests().await.unwrap_or_default();
            let upload = requests.iter().find(|r| r.url.path() == UPLOAD).expect("upload request");
            assert_ne!(upload.body, plaintext);
            assert_eq!(upload.body.len(), plaintext.len());
            assert_eq!(
                upload.headers.get("content-type").and_then(|v| v.to_str().ok()),
                Some("application/octet-stream"),
            );
        }

        /// The ciphertext that went over the wire decrypts, with the keys in
        /// the returned `EncryptedFile`, back to the plaintext, and its SHA-256
        /// is the hash the file advertises.
        #[tokio::test]
        async fn encrypted_upload_round_trips_with_the_returned_keys() {
            use matrix_sdk::ruma::events::room::{EncryptedFileHash, EncryptedFileHashAlgorithm};
            use matrix_sdk_base::crypto::{AttachmentDecryptor, MediaEncryptionInfo};
            use sha2::{Digest, Sha256};
            use std::io::Read;

            let hs = TestHomeserver::new().await;
            mount_media_config(&hs, json!({})).await;
            mount_upload(&hs, uploaded()).await;

            let plaintext: Vec<u8> = (0..4096u32).map(|n| (n % 251) as u8).collect();
            let file = upload_encrypted_bytes(&hs.client, plaintext.clone(), Default::default())
                .await
                .expect("encrypted upload");
            let requests = hs.server.received_requests().await.unwrap_or_default();
            let body = requests.iter().find(|r| r.url.path() == UPLOAD).expect("upload request").body.clone();

            let Some(EncryptedFileHash::Sha256(advertised)) = file.hashes.get(&EncryptedFileHashAlgorithm::Sha256)
            else {
                panic!("no sha256 hash on the EncryptedFile");
            };
            let digest: [u8; 32] = Sha256::digest(&body).into();
            assert_eq!(advertised.as_bytes(), &digest[..]);

            let mut cursor = std::io::Cursor::new(body);
            let mut decryptor = AttachmentDecryptor::new(&mut cursor, MediaEncryptionInfo::from(file))
                .expect("decryptor");
            let mut decrypted = Vec::new();
            decryptor.read_to_end(&mut decrypted).expect("decrypt (verifies the hash too)");
            assert_eq!(decrypted, plaintext);
        }

        /// Without the SDK's pre-check, the server's own 413 still reaches the
        /// user as the friendly message.
        #[tokio::test]
        async fn server_413_decides_when_the_limit_is_unknown() {
            let hs = TestHomeserver::new().await;
            mount_media_config(&hs, json!({})).await;
            mount_upload(
                &hs,
                ResponseTemplate::new(413).set_body_json(json!({ "errcode": "M_TOO_LARGE", "error": "big" })),
            )
            .await;

            let e = upload_bytes(&hs.client, &mime::IMAGE_PNG, vec![0; 64], Default::default())
                .await
                .expect_err("server refuses the upload");
            let msg = map_upload_sdk_error("Failed to upload media", &e, 64);
            assert!(msg.contains("too large for your homeserver's upload limit"), "{msg}");
        }

        /// An advertised limit keeps the SDK's pre-check: the file is refused
        /// locally, before any upload request, with the friendly message.
        #[tokio::test]
        async fn advertised_limit_still_refuses_locally() {
            let hs = TestHomeserver::new().await;
            mount_media_config(&hs, json!({ "m.upload.size": 16 })).await;
            mount_upload(&hs, uploaded()).await;

            let e = upload_bytes(&hs.client, &mime::IMAGE_PNG, vec![0; 64], Default::default())
                .await
                .expect_err("over the advertised limit");
            let msg = map_upload_sdk_error("Failed to upload media", &e, 64);
            assert!(msg.contains("too large for your homeserver's upload limit"), "{msg}");
            assert_eq!(hs.requests_to(UPLOAD).await, 0);
        }
    }

    use super::encrypt_for_room_state;

    /// The fail-safe direction is the whole point, so it is pinned rather than
    /// left to a bare `unwrap_or` someone could later "simplify" the other way.
    ///
    /// The two ways to be wrong are not symmetric: encrypting in a plaintext
    /// room costs nothing a reader would notice, while uploading in the clear
    /// to an encrypted room publishes the file to anyone who can reach the
    /// media endpoint (#81).
    #[test]
    fn test_unreadable_room_state_is_treated_as_encrypted() {
        assert!(
            encrypt_for_room_state(None),
            "a room whose encryption state cannot be read must be encrypted"
        );
    }

    #[test]
    fn test_encrypted_room_encrypts_and_plaintext_room_does_not() {
        assert!(encrypt_for_room_state(Some(true)));
        assert!(!encrypt_for_room_state(Some(false)));
    }
}
