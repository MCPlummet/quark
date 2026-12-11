#!/usr/bin/env node
// Minimal WebDriver client for tauri-driver, one command per invocation so a
// shell (or an agent) can drive the app step by step. Runs inside the
// container; `quark-e2e.sh wd …` is the way in from the host. No dependencies.
//
//   start [app]          new session: launches the app (default /opt/e2e/quark-app)
//   stop                 end the session; the app quits
//   status               driver status and the current session id
//   js <code>            run code in the page; `await` works. Code that parses
//                        as an expression prints its value; anything else runs
//                        as a function body (end it with `return …`). Prints JSON.
//   shot                 PNG of the window, raw bytes on stdout
//   click <css>          click the first match
//   type <css> <text>    send text to the first match
//   keys <seq>           keys to the focused element: plain text plus {Enter},
//                        {Esc}, {Tab}, {Up}, {Ctrl+k}, {Shift+Tab}, … (see KEYS)
//   text [css]           innerText of the first match (default: body)
//   wait <css> [time]    until the selector matches; time in ms, or with an
//                        `s` suffix (default 15s)

import { readFileSync, writeFileSync, rmSync } from "node:fs";

const BASE = process.env.WD_URL ?? "http://127.0.0.1:4444";
const SESSION_FILE = "/run/e2e/wd-session";
const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";

// WebDriver's key codepoints (W3C WebDriver §17.4.2).
const KEYS = {
  enter: "", return: "", esc: "", escape: "",
  tab: "", backspace: "", delete: "", space: " ",
  up: "", down: "", left: "", right: "",
  home: "", end: "", pageup: "", pagedown: "",
  shift: "", ctrl: "", control: "", alt: "",
  meta: "", cmd: "", super: "",
};

// A WebDriver error response; `code` is its W3C error code ("no such
// element", "javascript error", …), or undefined if the driver sent none.
class WdError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function call(method, path, body, timeoutMs = 60_000) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.value?.error) {
    const v = json.value ?? {};
    throw new WdError(
      v.error,
      `${method} ${path}: ${v.error ?? res.status} ${v.message ?? ""}`.trim(),
    );
  }
  return json.value;
}

function session() {
  try {
    return readFileSync(SESSION_FILE, "utf8").trim();
  } catch {
    throw new Error("no session: run `wd start` first");
  }
}

const s = (path) => `/session/${session()}${path}`;

async function find(css) {
  const el = await call("POST", s("/element"), { using: "css selector", value: css });
  return el[ELEMENT];
}

// "{Ctrl+k}dd{Esc}" → one key input source's actions, chords pressed in order
// and released in reverse.
function keyActions(seq) {
  const actions = [];
  const press = (keys) => {
    for (const k of keys) actions.push({ type: "keyDown", value: k });
    for (const k of [...keys].reverse()) actions.push({ type: "keyUp", value: k });
  };
  for (const [, chord, ch] of seq.matchAll(/\{([^}]+)\}|([\s\S])/gu)) {
    if (ch !== undefined) {
      press([ch]);
      continue;
    }
    press(
      chord.split("+").map((part) => {
        const named = KEYS[part.toLowerCase()];
        if (named) return named;
        if ([...part].length === 1) return part;
        throw new Error(`unknown key {${part}}`);
      }),
    );
  }
  return actions;
}

const commands = {
  async start(app = "/opt/e2e/quark-app") {
    const value = await call(
      "POST",
      "/session",
      {
        capabilities: {
          alwaysMatch: { browserName: "wry", "tauri:options": { application: app } },
        },
      },
      180_000,
    );
    writeFileSync(SESSION_FILE, value.sessionId);
    return value.sessionId;
  },

  async stop() {
    await call("DELETE", s(""));
    rmSync(SESSION_FILE, { force: true });
  },

  async status() {
    const status = await call("GET", "/status");
    let id = null;
    try {
      id = session();
    } catch {}
    return JSON.stringify({ ...status, session: id });
  },

  // The code runs as an expression if it parses as one, else as a function
  // body. Which, a probe decides first: WebKitWebDriver answers a script that
  // doesn't compile with "javascript error" and only the parser's message (no
  // SyntaxError type), exactly as it answers one that throws. So the probe
  // only compiles the expression form, inside a function it never calls: a
  // "javascript error" from it can only mean a syntax error, and the code
  // itself runs once, in the form that parsed. Newlines around the code keep
  // a trailing `//` comment from swallowing the wrapper.
  async js(code) {
    let body = `return (\n${code.replace(/[\s;]+$/, "")}\n);`;
    try {
      await call("POST", s("/execute/sync"), {
        script: `(async () => {\n${body}\n}); return true;`,
        args: [],
      });
    } catch (err) {
      if (err.code !== "javascript error") throw err;
      body = code;
    }
    const script = `
      const done = arguments[arguments.length - 1];
      (async () => {\n${body}\n})().then(
        (value) => done({ ok: value === undefined ? null : value }),
        // JavaScriptCore's stack is frames only: the message goes first.
        (err) => done({ err: String(err) + (err && err.stack ? "\\n" + err.stack : "") }),
      );`;
    const out = await call("POST", s("/execute/async"), { script, args: [] });
    if (out && "err" in out) throw new Error(out.err);
    return JSON.stringify(out?.ok, null, 2);
  },

  async shot() {
    const b64 = await call("GET", s("/screenshot"));
    process.stdout.write(Buffer.from(b64, "base64"));
  },

  async click(css) {
    await call("POST", s(`/element/${await find(css)}/click`), {});
  },

  async type(css, text) {
    await call("POST", s(`/element/${await find(css)}/value`), { text });
  },

  async keys(seq) {
    await call("POST", s("/actions"), {
      actions: [{ type: "key", id: "keyboard", actions: keyActions(seq) }],
    });
    await call("DELETE", s("/actions"));
  },

  async text(css = "body") {
    return call("GET", s(`/element/${await find(css)}/text`));
  },

  async wait(css, time = "15s") {
    const m = /^(\d+)(ms|s)?$/.exec(time);
    if (!m) throw new Error(`wait: time must be ms, or seconds with an s suffix: not "${time}"`);
    const deadline = Date.now() + Number(m[1]) * (m[2] === "s" ? 1000 : 1);
    for (;;) {
      try {
        await find(css);
        return;
      } catch (err) {
        // Only a missing element is worth waiting out: a bad selector or a
        // dead session fails the same way every time.
        if (err.code !== "no such element") throw err;
        if (Date.now() > deadline) throw new Error(`wait: nothing matched ${css} within ${time}`);
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  },
};

const [cmd, ...args] = process.argv.slice(2);
if (!commands[cmd]) {
  console.error(`usage: wd.mjs <${Object.keys(commands).join("|")}> …`);
  process.exit(2);
}
try {
  const out = await commands[cmd](...args);
  if (typeof out === "string") console.log(out);
} catch (err) {
  console.error(String(err.message ?? err));
  process.exit(1);
}
