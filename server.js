import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import pino from "pino";
import QRCode from "qrcode";
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion
} from "@whiskeysockets/baileys";

const PORT = Number(process.env.PORT || 3005);
const BASE_DIR = path.resolve(import.meta.dirname || ".");
const AUTH_DIR = path.join(BASE_DIR, "auth_info");

const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
const REDIS_AUTH_KEY = "quiz:wa_auth_files";
const ADMIN_JID = "919081316787@s.whatsapp.net";

let sock = null;
let connectionStatus = "starting";
let connectedUser = "";
let latestQrDataUrl = "";
let consecutive405 = 0;

async function kvCmd(...args) {
  if (!KV_URL || !KV_TOKEN) return null;
  try {
    const res = await fetch(KV_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${KV_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(args)
    });
    const data = await res.json();
    return data ? data.result : null;
  } catch (err) {
    console.error("Redis error:", err.message);
    return null;
  }
}

async function restoreAuthFromRedis() {
  if (!KV_URL || !KV_TOKEN) return;
  const raw = await kvCmd("HGETALL", REDIS_AUTH_KEY);
  if (!Array.isArray(raw) || raw.length === 0) {
    console.log("No saved WhatsApp session in Redis.");
    return;
  }
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  let count = 0;
  for (let i = 0; i < raw.length; i += 2) {
    const filename = raw[i];
    const content = raw[i + 1];
    if (filename && content && !filename.includes("/") && !filename.includes("\\")) {
      const fullPath = path.join(AUTH_DIR, filename);
      fs.writeFileSync(fullPath, content, "utf-8");
      const stat = fs.statSync(fullPath);
      syncedFileState.set(filename, `${stat.size}:${Math.floor(stat.mtimeMs)}`);
      count += 1;
    }
  }
  console.log(`Restored ${count} auth files from Upstash Redis.`);
}

let syncTimer = null;
const syncedFileState = new Map();

function scheduleAuthSyncToRedis() {
  if (!KV_URL || !KV_TOKEN) return;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(syncAuthToRedisNow, 10000);
}

async function syncAuthToRedisNow() {
  if (!KV_URL || !KV_TOKEN || !fs.existsSync(AUTH_DIR)) return;
  try {
    const files = fs.readdirSync(AUTH_DIR).filter((f) => f.endsWith(".json"));
    if (!files.length) return;
    const args = ["HSET", REDIS_AUTH_KEY];
    const pending = [];
    for (const f of files) {
      const fullPath = path.join(AUTH_DIR, f);
      const stat = fs.statSync(fullPath);
      const sig = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
      if (syncedFileState.get(f) === sig) continue;
      const content = fs.readFileSync(fullPath, "utf-8");
      args.push(f, content);
      pending.push([f, sig]);
    }
    if (pending.length === 0) return;
    // Chunk HSET calls (max 200 fields per request) to stay lightweight
    for (let i = 0; i < pending.length; i += 100) {
      const chunkArgs = ["HSET", REDIS_AUTH_KEY];
      const base = 2 + i * 2;
      const end = Math.min(args.length, base + 200);
      for (let j = base; j < end; j++) chunkArgs.push(args[j]);
      await kvCmd(...chunkArgs);
    }
    for (const [f, sig] of pending) {
      syncedFileState.set(f, sig);
    }
  } catch (err) {
    console.error("Auth sync error:", err.message);
  }
}

async function clearAuthEverywhere() {
  syncedFileState.clear();
  fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  if (KV_URL && KV_TOKEN) {
    await kvCmd("DEL", REDIS_AUTH_KEY);
  }
}

async function startWhatsApp() {
  await restoreAuthFromRedis();
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    browser: ["Swaminarayan Quiz", "Chrome", "120.0.0"],
    syncFullHistory: false,
    markOnlineOnConnect: false,
    shouldIgnoreJid: (jid) => !jid || jid.endsWith("@g.us") || jid.endsWith("@broadcast") || jid === "status@broadcast",
    keepAliveIntervalMs: 30000,
    connectTimeoutMs: 60000
  });

  sock.ev.on("messages.upsert", async ({ messages }) => {
    for (const m of messages || []) {
      const rJid = m.key?.remoteJid || "";
      const altJid = m.key?.remoteJidAlt || "";
      const pJid = m.key?.participant || "";
      const pAlt = m.key?.participantAlt || "";
      if (rJid.endsWith("@g.us")) continue;
      const isAdmin =
        rJid === ADMIN_JID ||
        altJid === ADMIN_JID ||
        pJid === ADMIN_JID ||
        pAlt === ADMIN_JID;
      if (!isAdmin) continue;
      if (m.key?.fromMe) continue;

      const text = (
        m.message?.conversation ||
        m.message?.extendedTextMessage?.text ||
        ""
      ).trim().toLowerCase();
      if (text === "status") {
        try {
          await sock.sendMessage(rJid, {
            text: `🟢 Swaminarayan Quiz WhatsApp Bot Active છે! (+${connectedUser || "919601329787"})`
          });
        } catch {}
      }
    }
  });

  sock.ev.on("creds.update", async () => {
    await saveCreds();
    scheduleAuthSyncToRedis();
  });

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      consecutive405 = 0;
      connectionStatus = "waiting_qr";
      latestQrDataUrl = await QRCode.toDataURL(qr);
      console.log(`QR ready on port ${PORT}`);
    }

    if (connection === "open") {
      consecutive405 = 0;
      connectionStatus = "connected";
      latestQrDataUrl = "";
      connectedUser = sock.user?.id?.split(":")[0] || "Connected";
      console.log(`WhatsApp Connected as +${connectedUser}!`);
      await syncAuthToRedisNow();
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === 405) {
        consecutive405 += 1;
        if (consecutive405 >= 3) {
          console.log("Repeated 405; clearing stale auth_info for fresh QR...");
          await clearAuthEverywhere();
          consecutive405 = 0;
        }
      } else {
        consecutive405 = 0;
      }

      const shouldReconnect = code !== DisconnectReason.loggedOut;
      if (code === DisconnectReason.loggedOut) {
        await clearAuthEverywhere();
      }
      connectionStatus = shouldReconnect ? "reconnecting" : "logged_out";
      console.log("Connection closed, reconnect:", shouldReconnect, "code:", code);
      if (shouldReconnect) {
        setTimeout(startWhatsApp, 4000);
      }
    }
  });
}

// Periodically sync changed auth keys to Redis while connected (every 30 min; skips if unchanged)
setInterval(() => {
  if (connectionStatus === "connected") {
    syncAuthToRedisNow();
  }
}, 30 * 60 * 1000);

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/status") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        ok: true,
        connected: connectionStatus === "connected",
        status: connectionStatus,
        connectedUser
      })
    );
    return;
  }

  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!DOCTYPE html>
<html lang="gu">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>સ્વામિનારાયણ ક્વિઝ — પોતાનું WhatsApp API</title>
  <style>
    body { font-family: system-ui, sans-serif; background:#E9E2D2; color:#11171A; display:flex; justify-content:center; padding:32px 16px; }
    .card { background:#fff; border-radius:20px; padding:28px; max-width:440px; width:100%; text-align:center; box-shadow:0 16px 36px rgba(0,0,0,0.12); }
    .badge { display:inline-block; padding:6px 14px; border-radius:999px; font-weight:700; font-size:0.85rem; margin-bottom:14px; }
    .ok { background:#E7F6EC; color:#1B5E2B; }
    .wait { background:#FFF4E5; color:#8A5300; }
    img { max-width:260px; border-radius:12px; border:2px solid #eee; margin:12px 0; }
  </style>
  <meta http-equiv="refresh" content="5" />
</head>
<body>
  <div class="card">
    <h2>🙏 પોતાનું ફ્રી WhatsApp API</h2>
    ${
      connectionStatus === "connected"
        ? `<div class="badge ok">✓ કનેક્ટેડ (+${connectedUser})</div>
           <p>તમારું WhatsApp API સફળતાપૂર્વક કનેક્ટ થઈ ગયું છે!</p>`
        : latestQrDataUrl
        ? `<div class="badge wait">📱 QR કોડ સ્કેન કરો</div>
           <p>તમારા ફોનમાં WhatsApp → Linked Devices ખોલીને સ્કેન કરો:</p>
           <img src="${latestQrDataUrl}" alt="WhatsApp QR Code" />`
        : `<div class="badge wait">⏳ લોડ થઈ રહ્યું છે (${connectionStatus})...</div>`
    }
  </div>
</body>
</html>`);
    return;
  }

  if (req.method === "POST" && req.url === "/messages/text") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      try {
        const data = JSON.parse(body || "{}");
        if (!sock || connectionStatus !== "connected") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "WhatsApp not connected" }));
          return;
        }
        await sock.sendMessage(data.to, { text: data.body || data.message || "" });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Lightweight Baileys WhatsApp API running on port ${PORT}`);
});

startWhatsApp();
