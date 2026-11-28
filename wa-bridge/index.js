const express = require("express");
const cors = require("cors");
const QRCode = require("qrcode");
const fs = require("fs");
const path = require("path");
const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 3001;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const CAMPAIGNS_FILE = path.join(DATA_DIR, "campaigns.json");
// Disconnect alerts: emailed through the email bridge.
const ALERT_EMAIL = process.env.ALERT_EMAIL || "";
const EMAIL_BRIDGE_URL = (process.env.EMAIL_BRIDGE_URL || "http://email-bridge:3002").replace(/\/$/, "");
const WAS_CONNECTED_FILE = path.join(DATA_DIR, "was-connected");
// PDF sent with every campaign message when the campaign has attachPortfolio on.
const PORTFOLIO_PATH = process.env.PORTFOLIO_PATH || path.join(DATA_DIR, "portfolio.pdf");
const ALERT_AFTER_MS = 5 * 60 * 1000; // offline this long before alerting

// Ensure data dir exists
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let client = null;
let latestQR = null;
let connected = false;
let phoneNumber = null;

// Bulk-send state (active campaign in memory)
let bulk = {
  running: false,
  aborted: false,
  paused: false,
  total: 0,
  sent: 0,
  failed: 0,
  current: null,
  messages: [],
  nextSendAt: null,
  campaignId: null,
};

// Daily send counter (resets at midnight)
let dailySendCount = 0;
let dailySendDate = new Date().toISOString().slice(0, 10);

function getDailySendCount() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dailySendDate) {
    dailySendCount = 0;
    dailySendDate = today;
  }
  return dailySendCount;
}

function incrementDailySend() {
  getDailySendCount();
  dailySendCount++;
}

// Safe delay constants
const SAFE_MIN_DELAY = 30;
// After this many messages, take a longer pause (minutes).
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_BATCH_PAUSE_MIN = 5;

// Shows "typing…" for a time proportional to the message length (2–8s), like a human.
async function simulateTyping(chatId, text) {
  try {
    const chat = await client.getChatById(chatId);
    await chat.sendStateTyping();
    const ms = Math.min(8000, 2000 + (text || "").length * 15) + Math.floor(Math.random() * 1500);
    await new Promise((resolve) => setTimeout(resolve, ms));
    await chat.clearState();
  } catch (_) { /* typing indicator is best-effort */ }
}

// ---------------------------------------------------------------------------
// Campaign persistence
// ---------------------------------------------------------------------------
function loadCampaigns() {
  try {
    if (fs.existsSync(CAMPAIGNS_FILE)) {
      return JSON.parse(fs.readFileSync(CAMPAIGNS_FILE, "utf8"));
    }
  } catch (e) {
    console.error("[wa-bridge] Error loading campaigns:", e.message);
  }
  return [];
}

function saveCampaigns(campaigns) {
  try {
    fs.writeFileSync(CAMPAIGNS_FILE, JSON.stringify(campaigns, null, 2), "utf8");
  } catch (e) {
    console.error("[wa-bridge] Error saving campaigns:", e.message);
  }
}

function saveCampaignState() {
  if (!bulk.campaignId) return;
  const campaigns = loadCampaigns();
  const idx = campaigns.findIndex(c => c.id === bulk.campaignId);
  if (idx === -1) return;
  const c = campaigns[idx];
  c.sent = bulk.sent;
  c.failed = bulk.failed;
  c.messages = bulk.messages;
  c.updatedAt = new Date().toISOString();
  if (bulk.paused) {
    c.status = "paused";
  } else if (!bulk.running) {
    const pending = bulk.messages.filter(m => m.status === "pending" || m.status === "sending").length;
    c.status = pending > 0 ? "paused" : "completed";
  }
  campaigns[idx] = c;
  saveCampaigns(campaigns);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cleanPhone(raw) {
  if (!raw) return null;
  let num = String(raw).replace(/[\s\-\+\(\)]/g, "");
  if (/^0[567]\d{8}$/.test(num)) {
    num = "212" + num.slice(1);
  }
  return num;
}



// ---------------------------------------------------------------------------
// WhatsApp connection using whatsapp-web.js
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Disconnect alerting
// ---------------------------------------------------------------------------
let offlineSince = Date.now();
let alertSent = false;

async function sendAlert(subject, body) {
  if (!ALERT_EMAIL) return;
  try {
    const resp = await fetch(EMAIL_BRIDGE_URL + "/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to: ALERT_EMAIL, subject, body, transactional: true }),
    });
    console.log(`[wa-bridge] Alert "${subject}" -> ${ALERT_EMAIL}: HTTP ${resp.status}`);
  } catch (err) {
    console.error("[wa-bridge] Alert email failed:", err.message);
  }
}

function markOffline(reason) {
  if (connected) offlineSince = Date.now();
  connected = false;
  console.log(`[wa-bridge] Offline (${reason})`);
}

// Every minute: if WhatsApp was linked before and has been offline for
// ALERT_AFTER_MS, email once. Covers logouts, bans, crashes and restarts.
setInterval(() => {
  if (connected || alertSent || !fs.existsSync(WAS_CONNECTED_FILE)) return;
  if (Date.now() - offlineSince < ALERT_AFTER_MS) return;
  alertSent = true;
  const running = bulk.running
    ? `\nA campaign was running: ${bulk.sent}/${bulk.total} sent. It is paused until WhatsApp is back.`
    : "";
  sendAlert(
    "⚠️ WhatsApp disconnected - CodeSommet Lead Scraper",
    `Your WhatsApp has been disconnected from the lead scraper for more than ${ALERT_AFTER_MS / 60000} minutes.${running}\n\n` +
    "To reconnect: open https://leads.hssabek.com/whatsapp, choose Bridge mode and scan the QR code " +
    "(WhatsApp > Linked devices > Link a device).\n\n" +
    "If you did not log out yourself, check that your number was not restricted by WhatsApp."
  );
}, 60 * 1000);

// Chromium leaves Singleton* lock files when a container stops abruptly; they
// would block reopening the saved session profile on the next start.
function clearStaleChromiumLocks(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.name.startsWith("Singleton")) {
      try { fs.rmSync(full, { force: true }); } catch (_) {}
    } else if (entry.isDirectory()) {
      clearStaleChromiumLocks(full);
    }
  }
}

function initializeClient() {
  clearStaleChromiumLocks(path.join(DATA_DIR, "session"));
  client = new Client({
    // Persist the login in the data volume so restarts/updates keep the session.
    authStrategy: new LocalAuth({ dataPath: path.join(DATA_DIR, "session") }),
    puppeteer: {
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    },
  });

  client.on("qr", async (qr) => {
    console.log("[wa-bridge] QR code received — scan with WhatsApp");
    try {
      latestQR = await QRCode.toDataURL(qr, { width: 300 });
    } catch (err) {
      console.error("[wa-bridge] Error generating QR image:", err);
    }
  });

  client.on("ready", () => {
    connected = true;
    latestQR = null;
    phoneNumber = client.info?.wid?.user || null;
    console.log(`[wa-bridge] Connected as ${phoneNumber}`);
    fs.writeFileSync(WAS_CONNECTED_FILE, new Date().toISOString());
    if (alertSent) {
      sendAlert("✅ WhatsApp reconnected - CodeSommet Lead Scraper", `WhatsApp is connected again as +${phoneNumber}.`);
    }
    alertSent = false;
  });

  client.on("authenticated", () => {
    console.log("[wa-bridge] Authenticated");
  });

  client.on("auth_failure", () => {
    console.log("[wa-bridge] Authentication failed");
    markOffline("auth_failure");
    latestQR = null;
    phoneNumber = null;
  });

  client.on("disconnected", (reason) => {
    console.log(`[wa-bridge] Disconnected: ${reason}`);
    markOffline("disconnected: " + reason);
    latestQR = null;
    phoneNumber = null;
    client = null;
    setTimeout(() => initializeClient(), 5000);
  });

  client.initialize();
}

// Start on boot
initializeClient();

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------
const app = express();
app.use(cors());
// A few hundred personalised messages exceed express's 100kb default.
app.use(express.json({ limit: "10mb" }));

// ---- GET /status ----------------------------------------------------------
app.get("/status", (_req, res) => {
  res.json({ connected, phone: phoneNumber, portfolio: fs.existsSync(PORTFOLIO_PATH) });
});

// ---- GET /qr --------------------------------------------------------------
app.get("/qr", async (_req, res) => {
  if (connected) {
    return res.json({ connected: true, phone: phoneNumber });
  }
  if (latestQR) {
    return res.json({ qr: latestQR });
  }
  return res.status(202).json({
    connected: false,
    qr: null,
    message: "QR code not yet generated. Please wait and retry.",
  });
});

// ---- POST /disconnect -----------------------------------------------------
app.post("/disconnect", async (_req, res) => {
  try {
    if (client) {
      await client.logout().catch(() => {});
      await client.destroy().catch(() => {});
    }
  } catch (_) {
    /* best-effort */
  }
  connected = false;
  phoneNumber = null;
  latestQR = null;
  client = null;
  setTimeout(() => initializeClient(), 2000);
  res.json({ disconnected: true });
});

// ---- POST /send -----------------------------------------------------------
app.post("/send", async (req, res) => {
  const { phone, message } = req.body || {};
  if (!phone || !message) {
    return res.status(400).json({ error: "phone and message are required" });
  }
  if (!connected || !client) {
    return res.status(503).json({ error: "WhatsApp not connected" });
  }

  const chatId = cleanPhone(phone) + "@c.us";
  try {
    await client.sendMessage(chatId, message);
    incrementDailySend();
    res.json({ sent: true, phone: cleanPhone(phone) });
  } catch (err) {
    console.error("[wa-bridge] Send error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---- POST /bulk-send ------------------------------------------------------
app.post("/bulk-send", (req, res) => {
  const { messages, delayMin, delayMax, action, campaignName, batchSize, batchPauseMin, attachPortfolio } = req.body || {};

  // Handle pause/resume actions
  if (action === 'pause') {
    bulk.paused = true;
    saveCampaignState();
    return res.json({ paused: true });
  }
  if (action === 'resume') {
    bulk.paused = false;
    saveCampaignState();
    return res.json({ resumed: true });
  }

  const minDelay = Math.max(SAFE_MIN_DELAY, delayMin || 60);
  const maxDelay = Math.max(minDelay + 10, delayMax || 120);
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "messages array is required" });
  }
  if (!connected || !client) {
    return res.status(503).json({ error: "WhatsApp not connected" });
  }
  if (bulk.running) {
    return res.status(409).json({ error: "A bulk send is already in progress" });
  }

  // Create campaign
  const campaignId = "camp_" + Date.now();
  const mappedMessages = messages.map((m) => ({
    phone: cleanPhone(m.phone),
    business: m.business || "",
    message: m.message || "",
    status: "pending",
    error: null,
    sentAt: null,
  }));

  bulk = {
    running: true,
    aborted: false,
    paused: false,
    total: messages.length,
    sent: 0,
    failed: 0,
    current: null,
    messages: mappedMessages,
    nextSendAt: null,
    campaignId,
    attachPortfolio: attachPortfolio !== false,
  };

  // Save campaign to disk
  const campaigns = loadCampaigns();
  campaigns.unshift({
    id: campaignId,
    name: campaignName || "Campaign " + new Date().toLocaleString(),
    status: "running",
    total: messages.length,
    sent: 0,
    failed: 0,
    messages: mappedMessages,
    delayMin: minDelay,
    delayMax: maxDelay,
    batchSize: Number(batchSize) || DEFAULT_BATCH_SIZE,
    batchPauseMin: Number(batchPauseMin) || DEFAULT_BATCH_PAUSE_MIN,
    attachPortfolio: attachPortfolio !== false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  saveCampaigns(campaigns);

  console.log(`[wa-bridge] Campaign ${campaignId} started — ${messages.length} messages, delay: ${minDelay}-${maxDelay}s`);

  runBulkSend(minDelay, maxDelay, Number(batchSize) || DEFAULT_BATCH_SIZE, Number(batchPauseMin) || DEFAULT_BATCH_PAUSE_MIN);

  res.json({ started: true, total: messages.length, campaignId });
});

// Shared send loop used by both new campaigns and resume
function runBulkSend(minDelay, maxDelay, batchSize = DEFAULT_BATCH_SIZE, batchPauseMin = DEFAULT_BATCH_PAUSE_MIN) {
  (async () => {
    let sentThisRun = 0;
    for (let i = 0; i < bulk.messages.length; i++) {
      const entry = bulk.messages[i];

      // Skip already sent/failed (important for resumed campaigns)
      if (entry.status === "sent" || entry.status === "failed") continue;

      // Wait while paused
      while (bulk.paused && !bulk.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }

      // If paused and then stopped (aborted while paused), mark remaining as pending and save
      if (bulk.aborted) {
        // Leave remaining as "pending" (not "skipped") so they can be resumed
        break;
      }
      // Disconnected: wait for the session to come back instead of burning
      // through the list as "failed". The disconnect alert email covers this.
      if (!connected || !client) {
        console.log("[wa-bridge] Campaign waiting for WhatsApp to reconnect...");
        while ((!connected || !client) && !bulk.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 5000));
        }
        if (bulk.aborted) break;
      }

      bulk.current = entry.phone;
      entry.status = "sending";

      try {
        // Skip numbers that are not on WhatsApp: messaging unknown numbers is
        // a strong spam signal for WhatsApp's ban system.
        const numberId = await client.getNumberId(entry.phone);
        if (!numberId) {
          entry.status = "skipped";
          entry.error = "not on WhatsApp";
          saveCampaignState();
          console.log(`[wa-bridge] Skipped ${entry.phone}: not on WhatsApp`);
          continue;
        }
        const chatId = numberId._serialized;
        const text = entry.message || `Hello${entry.business ? " " + entry.business : ""}!`;
        await simulateTyping(chatId, text);
        if (bulk.attachPortfolio && fs.existsSync(PORTFOLIO_PATH)) {
          // PDF as a document with the message as its caption (one message, not two).
          const media = MessageMedia.fromFilePath(PORTFOLIO_PATH);
          await client.sendMessage(chatId, media, { caption: text, sendMediaAsDocument: true });
        } else {
          await client.sendMessage(chatId, text);
        }
        sentThisRun++;
        entry.status = "sent";
        entry.sentAt = new Date().toISOString();
        bulk.sent++;
        incrementDailySend();
        console.log(`[wa-bridge] Sent ${bulk.sent}/${bulk.total} to ${entry.phone} (today: ${getDailySendCount()})`);
      } catch (err) {
        entry.status = "failed";
        entry.error = err.message;
        bulk.failed++;
        console.error(`[wa-bridge] Bulk send failed for ${entry.phone}: ${err.message}`);
      }

      // Save after each message
      saveCampaignState();

      // Delay before next message
      const pendingLeft = bulk.messages.filter(m => m.status === "pending").length;
      if (pendingLeft > 0 && !bulk.aborted) {
        let delaySec = Math.floor(Math.random() * (maxDelay - minDelay + 1)) + minDelay;
        // Longer "coffee break" after every batch so the pace never looks robotic.
        if (batchSize > 0 && sentThisRun > 0 && sentThisRun % batchSize === 0) {
          const extra = Math.round(batchPauseMin * 60 * (1 + Math.random() * 0.5));
          console.log(`[wa-bridge] Batch of ${batchSize} done — extra pause ${extra}s`);
          delaySec += extra;
        }
        bulk.nextSendAt = Date.now() + delaySec * 1000;
        console.log(`[wa-bridge] Waiting ${delaySec}s before next message...`);
        // Sleep in ticks so Stop reacts quickly instead of after the full delay.
        while (Date.now() < bulk.nextSendAt && !bulk.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        bulk.nextSendAt = null;
      }
    }

    bulk.running = false;
    bulk.current = null;
    bulk.nextSendAt = null;

    // Final save — determine if completed or paused (has pending left)
    saveCampaignState();

    console.log(`[wa-bridge] Campaign ${bulk.campaignId} finished — sent: ${bulk.sent}, failed: ${bulk.failed}`);
  })();
}

// ---- POST /campaign-resume ------------------------------------------------
app.post("/campaign-resume", (req, res) => {
  const { campaignId, delayMin, delayMax } = req.body || {};
  if (!campaignId) {
    return res.status(400).json({ error: "campaignId is required" });
  }
  if (!connected || !client) {
    return res.status(503).json({ error: "WhatsApp not connected" });
  }
  if (bulk.running) {
    return res.status(409).json({ error: "A bulk send is already in progress" });
  }

  const campaigns = loadCampaigns();
  const campaign = campaigns.find(c => c.id === campaignId);
  if (!campaign) {
    return res.status(404).json({ error: "Campaign not found" });
  }

  const pendingMessages = campaign.messages.filter(m => m.status === "pending" || m.status === "sending");
  if (pendingMessages.length === 0) {
    return res.status(400).json({ error: "No pending messages to resume" });
  }

  const minDelay = Math.max(SAFE_MIN_DELAY, delayMin || campaign.delayMin || 60);
  const maxDelay = Math.max(minDelay + 10, delayMax || campaign.delayMax || 120);

  // Reset any "sending" back to "pending"
  campaign.messages.forEach(m => {
    if (m.status === "sending") m.status = "pending";
  });

  const sentCount = campaign.messages.filter(m => m.status === "sent").length;
  const failedCount = campaign.messages.filter(m => m.status === "failed").length;

  bulk = {
    running: true,
    aborted: false,
    paused: false,
    total: campaign.messages.length,
    sent: sentCount,
    failed: failedCount,
    current: null,
    messages: campaign.messages,
    nextSendAt: null,
    campaignId: campaign.id,
    attachPortfolio: campaign.attachPortfolio !== false,
  };

  campaign.status = "running";
  campaign.updatedAt = new Date().toISOString();
  saveCampaigns(campaigns);

  console.log(`[wa-bridge] Resuming campaign ${campaignId} — ${pendingMessages.length} remaining, delay: ${minDelay}-${maxDelay}s`);

  runBulkSend(minDelay, maxDelay, campaign.batchSize || DEFAULT_BATCH_SIZE, campaign.batchPauseMin || DEFAULT_BATCH_PAUSE_MIN);

  res.json({ resumed: true, remaining: pendingMessages.length, campaignId });
});

// ---- GET /campaigns -------------------------------------------------------
app.get("/campaigns", (_req, res) => {
  const campaigns = loadCampaigns();
  // Return summary (without full message bodies to keep response small)
  const summary = campaigns.map(c => ({
    id: c.id,
    name: c.name,
    status: c.status,
    total: c.total,
    sent: c.messages ? c.messages.filter(m => m.status === "sent").length : c.sent,
    failed: c.messages ? c.messages.filter(m => m.status === "failed").length : c.failed,
    pending: c.messages ? c.messages.filter(m => m.status === "pending" || m.status === "sending").length : 0,
    delayMin: c.delayMin,
    delayMax: c.delayMax,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  }));
  res.json(summary);
});

// ---- GET /campaigns/:id ---------------------------------------------------
app.get("/campaigns/:id", (req, res) => {
  const campaigns = loadCampaigns();
  const campaign = campaigns.find(c => c.id === req.params.id);
  if (!campaign) {
    return res.status(404).json({ error: "Campaign not found" });
  }
  res.json(campaign);
});

// ---- DELETE /campaigns/:id ------------------------------------------------
app.delete("/campaigns/:id", (req, res) => {
  let campaigns = loadCampaigns();
  const idx = campaigns.findIndex(c => c.id === req.params.id);
  if (idx === -1) {
    return res.status(404).json({ error: "Campaign not found" });
  }
  // Don't allow deleting a running campaign
  if (bulk.running && bulk.campaignId === req.params.id) {
    return res.status(409).json({ error: "Cannot delete a running campaign. Stop it first." });
  }
  campaigns.splice(idx, 1);
  saveCampaigns(campaigns);
  res.json({ deleted: true });
});

// ---- GET /bulk-status -----------------------------------------------------
app.get("/bulk-status", (_req, res) => {
  const next_send_in = bulk.nextSendAt ? Math.max(0, Math.round((bulk.nextSendAt - Date.now()) / 1000)) : undefined;
  res.json({
    total: bulk.total,
    sent: bulk.sent,
    failed: bulk.failed,
    current: bulk.current,
    running: bulk.running,
    paused: bulk.paused,
    next_send_in,
    campaignId: bulk.campaignId,
    messages: bulk.messages,
  });
});

// ---- POST /bulk-stop ------------------------------------------------------
app.post("/bulk-stop", (_req, res) => {
  if (!bulk.running) {
    return res.json({ stopped: false, message: "No bulk send in progress" });
  }
  bulk.aborted = true;
  // State will be saved when the loop detects abort
  res.json({ stopped: true });
});

// ---- GET /sent-phones ----------------------------------------------------
// Every phone successfully messaged across all campaigns (for "already sent" stats).
app.get("/sent-phones", (_req, res) => {
  const set = new Set();
  loadCampaigns().forEach(c => (c.messages || []).forEach(m => {
    if (m.status === "sent" && m.phone) set.add(m.phone);
  }));
  res.json({ phones: Array.from(set) });
});

// ---- GET /daily-count -----------------------------------------------------
app.get("/daily-count", (_req, res) => {
  res.json({ sent_today: getDailySendCount(), date: dailySendDate });
});

// ---- GET /stats -----------------------------------------------------------
app.get("/stats", (_req, res) => {
  const campaigns = loadCampaigns();
  let totalSent = 0;
  let totalFailed = 0;
  let totalPending = 0;
  let completed = 0;
  let paused = 0;
  let running = 0;

  campaigns.forEach(c => {
    const msgs = c.messages || [];
    const s = msgs.filter(m => m.status === "sent").length;
    const f = msgs.filter(m => m.status === "failed").length;
    const p = msgs.filter(m => m.status === "pending" || m.status === "sending").length;
    totalSent += s;
    totalFailed += f;
    totalPending += p;
    if (c.status === "completed") completed++;
    else if (c.status === "paused") paused++;
    else if (c.status === "running") running++;
  });

  res.json({
    total_campaigns: campaigns.length,
    completed_campaigns: completed,
    paused_campaigns: paused,
    running_campaigns: running,
    total_sent: totalSent,
    total_failed: totalFailed,
    total_pending: totalPending,
    sent_today: getDailySendCount(),
  });
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

app.listen(PORT, () => {
  console.log(`[wa-bridge] REST API listening on http://0.0.0.0:${PORT}`);
});

// Graceful shutdown
function shutdown() {
  console.log("[wa-bridge] Shutting down...");
  bulk.aborted = true;
  // Save campaign state so it can be resumed after restart
  saveCampaignState();
  if (client) {
    try {
      client.destroy();
    } catch (_) {}
  }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
