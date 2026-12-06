import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import pino from "pino";
import QRCode from "qrcode";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion
} from "@whiskeysockets/baileys";

const PORT = Number(process.env.PORT || 3005);
const BASE_DIR = path.resolve(import.meta.dirname || ".");
const AUTH_DIR = path.join(BASE_DIR, "auth_info");

let sock = null;
let connectionStatus = "starting";
let connectedUser = "";
let latestQrDataUrl = "";
let consecutive405 = 0;

async function startWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    browser: ["Swaminarayan Quiz", "Chrome", "120.0.0"],
    keepAliveIntervalMs: 30000,
    connectTimeoutMs: 60000
  });

  sock.ev.on("creds.update", saveCreds);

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
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === 405) {
        consecutive405 += 1;
        if (consecutive405 >= 3) {
          console.log("Repeated 405; clearing stale auth_info for fresh QR...");
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          consecutive405 = 0;
        }
      } else {
        consecutive405 = 0;
      }

      const shouldReconnect = code !== DisconnectReason.loggedOut;
      connectionStatus = shouldReconnect ? "reconnecting" : "logged_out";
      console.log("Connection closed, reconnect:", shouldReconnect, "code:", code);
      if (shouldReconnect) {
        setTimeout(startWhatsApp, 4000);
      }
    }
  });
}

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
