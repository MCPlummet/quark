import { describe, it, expect, vi, afterEach } from "vitest";
import { applySetOptions } from "./set_options.js";
import { DEFAULT_APP_CONFIG, type AppConfig } from "../ipc/app_config.js";

// The `:set` / quarkrc option mapping is a wide switch where a typo or a
// dropped case silently no-ops a user's setting. These tests pin each section's
// wiring and the type-guard / unknown-option behaviour.

function baseConfig(): AppConfig {
  return structuredClone(DEFAULT_APP_CONFIG);
}

describe("applySetOptions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("carries [user_colors] through untouched, overrides included", () => {
    const cfg = baseConfig();
    cfg.user_colors = { name: false, avatar: true, border: true, overrides: { "@a:x.org": "#ff4466" } };
    const out = applySetOptions(cfg, [{ name: "theme", value: "gruvbox" }]);
    expect(out.user_colors).toEqual(cfg.user_colors);
    expect(out.user_colors).not.toBe(cfg.user_colors);
  });

  it("applies string, boolean and number options", () => {
    const out = applySetOptions(baseConfig(), [
      { name: "theme", value: "gruvbox" },
      { name: "notifications", value: false },
      { name: "timeline_limit", value: 200 },
    ]);
    expect(out.general.theme).toBe("gruvbox");
    expect(out.general.notifications).toBe(false);
    expect(out.sync.timeline_limit).toBe(200);
  });

  it("routes each option to the correct config section", () => {
    const out = applySetOptions(baseConfig(), [
      { name: "vim_mode", value: false }, // general
      { name: "timeline_limit", value: 42 }, // sync
      { name: "cache_size_mb", value: 123 }, // media
      { name: "gif_provider", value: "giphy" }, // gif
      { name: "shortcode_autocomplete", value: false }, // emoji
      { name: "home_dm_limit", value: 7 }, // home
    ]);
    expect(out.general.vim_mode).toBe(false);
    expect(out.sync.timeline_limit).toBe(42);
    expect(out.media.cache_size_mb).toBe(123);
    expect(out.gif.provider).toBe("giphy");
    expect(out.emoji.shortcode_autocomplete).toBe(false);
    expect(out.home.dm_limit).toBe(7);
  });

  it("applies send_key_behavior only for valid enum values", () => {
    const out = applySetOptions(baseConfig(), [{ name: "send_key_behavior", value: "newline" }]);
    expect(out.general.send_key_behavior).toBe("newline");

    const cfg = baseConfig();
    const unchanged = applySetOptions(cfg, [{ name: "send_key_behavior", value: "bogus" }]);
    expect(unchanged.general.send_key_behavior).toBe(cfg.general.send_key_behavior);
  });

  it("applies sync_mode only for valid modes", () => {
    const out = applySetOptions(baseConfig(), [{ name: "sync_mode", value: "classic" }]);
    expect(out.sync.mode).toBe("classic");

    const cfg = baseConfig();
    const unchanged = applySetOptions(cfg, [{ name: "sync_mode", value: "sideways" }]);
    expect(unchanged.sync.mode).toBe(cfg.sync.mode);
  });

  it("ignores a value of the wrong type (leaves the field untouched)", () => {
    const cfg = baseConfig();
    const out = applySetOptions(cfg, [
      { name: "theme", value: true }, // theme expects a string
      { name: "timeline_limit", value: "lots" }, // expects a number
    ]);
    expect(out.general.theme).toBe(cfg.general.theme);
    expect(out.sync.timeline_limit).toBe(cfg.sync.timeline_limit);
  });

  it("warns on an unknown option and leaves config unchanged", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cfg = baseConfig();
    const out = applySetOptions(cfg, [{ name: "no_such_option", value: 1 }]);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain("no_such_option");
    expect(out).toEqual(cfg);
  });

  it("skips the retired sliding_sync option", () => {
    // The Sliding Sync toggle was never wired to anything (issue #75) and was
    // removed; a quarkrc still carrying `set sliding_sync=false` must warn and
    // no-op rather than resurrect a dead field.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cfg = baseConfig();
    const out = applySetOptions(cfg, [{ name: "sliding_sync", value: false }]);
    expect(warn).toHaveBeenCalledOnce();
    expect(out).toEqual(cfg);
  });

  it("does not mutate the input config", () => {
    const cfg = baseConfig();
    const snapshot = structuredClone(cfg);
    applySetOptions(cfg, [{ name: "theme", value: "changed" }]);
    expect(cfg).toEqual(snapshot);
  });

  it("applies a batch in order (last write wins for the same option)", () => {
    const out = applySetOptions(baseConfig(), [
      { name: "theme", value: "first" },
      { name: "theme", value: "second" },
    ]);
    expect(out.general.theme).toBe("second");
  });

  it("returns an unchanged copy for an empty directive list", () => {
    const cfg = baseConfig();
    expect(applySetOptions(cfg, [])).toEqual(cfg);
  });
});

describe("applySetOptions — updater", () => {
  it("sets the update channel to beta", () => {
    const out = applySetOptions(DEFAULT_APP_CONFIG, [{ name: "update_channel", value: "beta" }]);
    expect(out.updater.channel).toBe("beta");
  });

  it("ignores an invalid channel value", () => {
    const out = applySetOptions(DEFAULT_APP_CONFIG, [{ name: "update_channel", value: "nightly" }]);
    expect(out.updater.channel).toBe("stable");
  });

  it("toggles auto_update", () => {
    const out = applySetOptions(DEFAULT_APP_CONFIG, [{ name: "auto_update", value: false }]);
    expect(out.updater.auto_check).toBe(false);
  });

  it("toggles devtools, leaving the input untouched", () => {
    const out = applySetOptions(DEFAULT_APP_CONFIG, [{ name: "devtools", value: true }]);
    expect(out.debug.devtools).toBe(true);
    expect(DEFAULT_APP_CONFIG.debug.devtools).toBe(false);
  });

  it("preserves the updater section when other options change", () => {
    const base = { ...DEFAULT_APP_CONFIG, updater: { channel: "beta" as const, auto_check: false } };
    const out = applySetOptions(base, [{ name: "theme", value: "amber" }]);
    expect(out.updater).toEqual({ channel: "beta", auto_check: false });
  });
});

describe("applySetOptions — links", () => {
  // The backend reads it from quarkrc itself and ignores one from the webview.
  it("leaves the browser command to the backend, without calling it unknown", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = applySetOptions(DEFAULT_APP_CONFIG, [{ name: "browser", value: "firefox" }]);
    expect(out.links.browser).toBe("");
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("keeps the browser through an unrelated set", () => {
    const cfg = { ...structuredClone(DEFAULT_APP_CONFIG), links: { browser: "firefox" } };
    expect(applySetOptions(cfg, [{ name: "vim_mode", value: false }]).links.browser).toBe("firefox");
  });
});
