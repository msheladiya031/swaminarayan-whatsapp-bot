import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import QRCode from "qrcode";
import pkg from "whatsapp-web.js";

const { Client, LocalAuth } = pkg;

const PORT = Number(process.env.PORT || 3005);
const BASE_DIR = path.resolve(import.meta.dirname || ".");
const STATE_FILE = path.join(BASE_DIR, "bot_state.json");
const QUESTIONS_PATH = path.resolve(BASE_DIR, "../questions.json");

const DAY_MS = 24 * 60 * 60 * 1000;
const COMMON_START_TS = Date.parse("2026-11-30T19:00:00+05:30");
const LIVE_URL = "https://swaminarayan-quiz.vercel.app";

// Currently in Test Mode: sending ONLY to group "111"
const TARGET_GROUPS = [
  "120363427098900368@g.us"  // 111 (Test Group)
];

let connectionStatus = "starting";
let connectedUser = "";
let latestQrDataUrl = "";
let questions = [];

if (fs.existsSync(QUESTIONS_PATH)) {
  questions = JSON.parse(fs.readFileSync(QUESTIONS_PATH, "utf-8"));
}

function loadBotState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
    }
  } catch {}
  // On first boot, anchor to current dayIndex so it waits for the next 7:00 PM IST rollover
  const currentDay = Math.max(0, Math.floor((Date.now() - COMMON_START_TS) / DAY_MS));
  const initial = { lastSentDay: currentDay, lastSentQuestionId: null };
  saveBotState(initial);
  return initial;
}

function saveBotState(st) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2), "utf-8");
}

function toGujaratiDigits(num) {
  const gu = ["૦", "૧", "૨", "૩", "૪", "૫", "૬", "૭", "૮", "૯"];
  return String(num).replace(/\d/g, (d) => gu[Number(d)]);
}

function buildDailyMessage(dayIndex) {
  if (!questions.length) return "";
  const q = questions[dayIndex % questions.length];
  const letters = ["A", "B", "C", "D"];
  const optsText = q.options
    .map((opt, idx) => `${letters[idx] || idx + 1}. ${opt}`)
    .join("\n");

  return [
    `🙏 *જય સ્વામિનારાયણ* 🙏`,
    `📖 *દૈનિક સત્સંગ ક્વિઝ — દિવસ ${toGujaratiDigits(dayIndex + 1)}*`,
    ``,
    `❓ *પ્રશ્ન:* ${q.question_gu}`,
    ``,
    optsText,
    ``,
    `👇 *તમારો જવાબ અહીં સબમિટ કરો:*`,
    LIVE_URL,
    ``,
    `🕖 _(સાચો ઉત્તર સાંજે ૭:૦૦ વાગ્યે નવા પ્રશ્ન સાથે જાહેર થશે)_`
  ].join("\n");
}

function findBrowserExecutable() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) {
    return process.env.PUPPETEER_EXECUTABLE_PATH;
  }
  const candidates = [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
  ];
  return candidates.find((p) => fs.existsSync(p));
}

const browserExe = findBrowserExecutable();

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: path.join(BASE_DIR, "auth_info") }),
  puppeteer: {
    headless: true,
    ...(browserExe ? { executablePath: browserExe } : {}),
    args: ["--no-sandbox", "--disable-setuid-sandbox"]
  }
});

client.on("qr", async (qr) => {
  connectionStatus = "waiting_qr";
  latestQrDataUrl = await QRCode.toDataURL(qr);
  console.log(`QR ready! Open http://127.0.0.1:${PORT} in your browser to scan.`);
});

client.on("ready", () => {
  connectionStatus = "connected";
  latestQrDataUrl = "";
  connectedUser = client.info?.wid?.user || "Connected";
  console.log(`WhatsApp Connected as +${connectedUser}!`);
});

client.on("disconnected", (reason) => {
  connectionStatus = "disconnected";
  console.log("WhatsApp disconnected:", reason);
});

async function checkAndSendDailyQuiz() {
  if (connectionStatus !== "connected" || !questions.length) return;

  const now = Date.now();
  const elapsed = now - COMMON_START_TS;
  if (elapsed < 0) return;

  const dayIndex = Math.floor(elapsed / DAY_MS);
  const q = questions[dayIndex % questions.length];
  const state = loadBotState();

  // Strict check: only send once per day and only for a new question ID
  if (dayIndex <= state.lastSentDay) return;
  if (state.lastSentQuestionId && q.id === state.lastSentQuestionId) return;

  const msg = buildDailyMessage(dayIndex);
  try {
    state.lastSentDay = dayIndex;
    state.lastSentQuestionId = q.id;
    saveBotState(state);

    for (const gid of TARGET_GROUPS) {
      await client.sendMessage(gid, msg);
      console.log(`[${new Date().toLocaleString()}] Sent Day ${dayIndex + 1} (Q#${q.id}) to ${gid}`);
    }
  } catch (err) {
    console.error("Failed to send daily quiz:", err);
  }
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
           <p>રોજ સાંજે ૭:૦૦ વાગ્યે આપોઆપ બંને ગ્રુપમાં નવો પ્રશ્ન જશે.</p>
           <p style="font-size:0.82rem; color:#666;">Groups: Swaminarayan_1876 &amp; Swaminarayan_1876 ~2</p>`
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
        if (connectionStatus !== "connected") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "WhatsApp not connected" }));
          return;
        }
        await client.sendMessage(data.to, data.body || data.message || "");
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
  console.log(`Self-hosted WhatsApp API running on port ${PORT}`);
});

client.initialize();
// Note: Daily 7:00 PM IST trigger is handled by Vercel Cron calling POST /messages/text
