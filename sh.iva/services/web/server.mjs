// Radar viewer: serves the dashboard as a Telegram Mini App.
// Zero dependencies. Node 20+.
//
// Env (Iva service contract): IVA_SERVICE_PORT, IVA_DATA_DIR, PLUGIN_ROOT, PLUGIN_DATA.
// Optional: RADAR_NO_TUNNEL=1 (local test), IVA_ENV_FILE (path to Iva's .env).
//
// What it does:
//  1. Listens on 127.0.0.1 only.
//  2. GET /            -> index.html
//     GET /api/radar   -> PLUGIN_DATA/radar.json, only with valid Telegram initData of an allowed user
//     GET /api/radar?demo=1 -> demo.json (no personal data, no auth)
//     GET /health      -> ok
//  3. Starts a Cloudflare quick tunnel (no account), gets https://<random>.trycloudflare.com
//     and keeps a pinned message with an "Открыть Радар" button for every allowed user
//     (Iva's own «Menu» button stays as it is).

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.IVA_SERVICE_PORT || 8741);
const DATA_DIR = process.env.IVA_DATA_DIR || path.join(os.homedir(), "iva", "data");
const PLUGIN_DATA = process.env.PLUGIN_DATA || path.join(DATA_DIR, "plugin-data", "radar");
const RADAR_FILE = path.join(PLUGIN_DATA, "radar.json");
const URL_FILE = path.join(PLUGIN_DATA, "url.txt");
const PIN_FILE = path.join(PLUGIN_DATA, "pinned.json");
const BIN_DIR = path.join(PLUGIN_DATA, "bin");

const log = (...a) => console.log("[radar]", ...a);

// ---------- config ----------
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
const config = Object.assign(
  // menuButton:false keeps Iva's own «Menu» button; the Radar lives in a pinned message instead.
  { tunnel: true, menuButton: false, pinMessage: true, menuText: "📊 Радар", maxAuthAgeHours: 24 },
  readJson(path.join(DATA_DIR, "custom", "plugins", "radar.config.json"), {}),
);
if (process.env.RADAR_NO_TUNNEL === "1") config.tunnel = false;

function parseEnvFile(file) {
  const out = {};
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return null; }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function loadIvaEnv() {
  const candidates = [
    process.env.IVA_ENV_FILE,
    path.join(path.dirname(DATA_DIR), ".env"),
    path.join(os.homedir(), "iva", ".env"),
  ].filter(Boolean);
  for (const f of candidates) {
    const env = parseEnvFile(f);
    if (env && env.TELEGRAM_BOT_TOKEN) return { env, file: f };
  }
  return { env: {}, file: null };
}

const { env: IVA_ENV, file: ENV_FILE } = loadIvaEnv();
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || IVA_ENV.TELEGRAM_BOT_TOKEN || "";
const ALLOWED = String(process.env.TELEGRAM_ALLOWED_USER_IDS || IVA_ENV.TELEGRAM_ALLOWED_USER_IDS || "")
  .split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
log(ENV_FILE ? `bot settings read from ${ENV_FILE}` : "WARNING: Iva .env with TELEGRAM_BOT_TOKEN not found; /api/radar will refuse everyone");
log(`allowed users: ${ALLOWED.length}`);

// ---------- Telegram initData ----------
export function verifyInitData(initData, botToken, allowedIds, maxAgeSec) {
  if (!initData || !botToken) return { ok: false, reason: "missing" };
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return { ok: false, reason: "no-hash" };
  params.delete("hash");
  const dataCheck = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const calc = crypto.createHmac("sha256", secret).update(dataCheck).digest("hex");
  const a = Buffer.from(calc, "hex"), b = Buffer.from(hash, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: "bad-hash" };
  const authDate = Number(params.get("auth_date") || 0);
  if (maxAgeSec && (!authDate || Date.now() / 1000 - authDate > maxAgeSec)) return { ok: false, reason: "expired" };
  let user = null;
  try { user = JSON.parse(params.get("user") || "null"); } catch {}
  if (!user || !allowedIds.includes(String(user.id))) return { ok: false, reason: "not-allowed" };
  return { ok: true, user };
}

// ---------- HTTP ----------
function send(res, code, body, type = "application/json; charset=utf-8", extra = {}) {
  res.writeHead(code, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...extra,
  });
  res.end(body);
}

async function readRadar() {
  try { return await fsp.readFile(RADAR_FILE, "utf8"); } catch { return null; }
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://localhost");
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, '{"error":"method"}');
    if (u.pathname === "/health") return send(res, 200, "ok", "text/plain; charset=utf-8");
    if (u.pathname === "/" || u.pathname === "/index.html") {
      const html = await fsp.readFile(path.join(HERE, "index.html"));
      return send(res, 200, html, "text/html; charset=utf-8");
    }
    if (u.pathname === "/api/radar") {
      if (u.searchParams.get("demo") === "1") {
        return send(res, 200, await fsp.readFile(path.join(HERE, "demo.json")));
      }
      const v = verifyInitData(req.headers["x-telegram-init-data"], BOT_TOKEN, ALLOWED, config.maxAuthAgeHours * 3600);
      if (!v.ok) { log(`denied: ${v.reason}`); return send(res, 401, '{"error":"unauthorized"}'); }
      const body = await readRadar();
      if (!body) return send(res, 404, '{"error":"empty"}');
      return send(res, 200, body);
    }
    return send(res, 404, '{"error":"not found"}');
  } catch (e) {
    log("error:", e.message);
    return send(res, 500, '{"error":"internal"}');
  }
});

// ---------- Telegram Bot API ----------
const TG_API = process.env.RADAR_TG_API || "https://api.telegram.org"; // override only for tests
async function tgCall(method, payload) {
  if (!BOT_TOKEN) return null;
  try {
    const r = await fetch(`${TG_API}/bot${BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const j = await r.json();
    if (!j.ok) log(`telegram ${method} failed: ${j.description}`);
    return j;
  } catch (e) {
    log(`telegram ${method} error: ${e.message}`);
    return null;
  }
}

const PIN_TEXT = "📊 Радар — твой утренний дашборд. Открывается кнопкой ниже.";

// One pinned message per owner with a web_app button. A new tunnel address edits the button
// in place; if the message is gone, a new one is sent and pinned silently.
async function updatePinned(url) {
  const pins = readJson(PIN_FILE, {});
  const markup = { inline_keyboard: [[{ text: "Открыть Радар", web_app: { url } }]] };
  for (const id of ALLOWED) {
    const known = pins[id];
    if (known) {
      const e = await tgCall("editMessageReplyMarkup", { chat_id: Number(id), message_id: known, reply_markup: markup });
      if (e && (e.ok || /not modified/i.test(e.description || ""))) continue;
    }
    const s = await tgCall("sendMessage", { chat_id: Number(id), text: PIN_TEXT, reply_markup: markup });
    if (s && s.ok) {
      pins[id] = s.result.message_id;
      await tgCall("pinChatMessage", { chat_id: Number(id), message_id: s.result.message_id, disable_notification: true });
    }
  }
  await fsp.writeFile(PIN_FILE, JSON.stringify(pins));
}

export async function publishUrl(url) {
  await fsp.mkdir(PLUGIN_DATA, { recursive: true });
  await fsp.writeFile(URL_FILE, url + "\n");
  log(`dashboard url: ${url}`);
  for (const id of ALLOWED) {
    // menuButton:false puts Iva's own «Menu» (the command list) back, undoing radar 0.1.0.
    await tgCall("setChatMenuButton", {
      chat_id: Number(id),
      menu_button: config.menuButton
        ? { type: "web_app", text: config.menuText, web_app: { url } }
        : { type: "default" },
    });
  }
  if (config.pinMessage) await updatePinned(url);
}

// ---------- Cloudflare quick tunnel ----------
function which(cmd) {
  for (const dir of (process.env.PATH || "").split(":")) {
    const p = path.join(dir, cmd);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}

async function ensureCloudflared() {
  const system = which("cloudflared");
  if (system) return system;
  const local = path.join(BIN_DIR, "cloudflared");
  try { fs.accessSync(local, fs.constants.X_OK); return local; } catch {}
  const arch = { x64: "amd64", arm64: "arm64", arm: "arm" }[process.arch];
  if (!arch) throw new Error(`unsupported arch ${process.arch}`);
  const src = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`;
  log(`downloading cloudflared (${arch})…`);
  const r = await fetch(src, { redirect: "follow" });
  if (!r.ok) throw new Error(`download failed: HTTP ${r.status}`);
  await fsp.mkdir(BIN_DIR, { recursive: true });
  const tmp = local + ".part";
  await fsp.writeFile(tmp, Buffer.from(await r.arrayBuffer()), { mode: 0o755 });
  await fsp.rename(tmp, local);
  log("cloudflared ready");
  return local;
}

let child = null;
let stopping = false;
let backoff = 5000;

async function startTunnel() {
  if (stopping) return;
  let bin;
  try { bin = await ensureCloudflared(); }
  catch (e) { log(`tunnel unavailable: ${e.message}; retry in 5 min`); setTimeout(startTunnel, 300000); return; }
  child = spawn(bin, ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${PORT}`], { stdio: ["ignore", "pipe", "pipe"] });
  let published = false;
  const onData = (buf) => {
    const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !published) { published = true; backoff = 5000; publishUrl(m[0]); }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("exit", (code) => {
    child = null;
    if (stopping) return;
    log(`tunnel exited (${code}); restart in ${Math.round(backoff / 1000)}s`);
    setTimeout(startTunnel, backoff);
    backoff = Math.min(backoff * 2, 120000);
  });
}

function shutdown() {
  stopping = true;
  if (child) child.kill("SIGTERM");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  server.listen(PORT, "127.0.0.1", () => {
    log(`listening on 127.0.0.1:${PORT}`);
    if (config.tunnel) startTunnel();
    else log("tunnel disabled");
  });
}
