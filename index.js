import express from "express";
import axios from "axios";
import { WebClient } from "@slack/web-api";
import Redis from "ioredis";

const app = express();
app.use(express.json({ limit: "20mb" }));

/* ================== ENV ================== */
const {
  PORT = 3000,
  SLACK_BOT_TOKEN,
  WHATSAPP_TOKEN,
  WHATSAPP_PHONE_NUMBER_ID,
  REDIS_URL
} = process.env;

/* ================== CLIENTS ================== */
const slack = new WebClient(SLACK_BOT_TOKEN);
const redis = new Redis(REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false
});

/* ================== CONSTANTS ================== */
const META_VERIFY_TOKEN = "12345";

const ISSUE_TYPES = {
  "1": { label: "Maintenance", group: "maintenance.team", emoji: "🛠️" },
  "2": { label: "Housekeeping", group: "housekeeping.team", emoji: "🧹" },
  "3": { label: "Kitchen / Food", group: "kitchen.team", emoji: "🍽️" }
};

const ISSUE_PROMPT = `Welcome! Please choose an issue type:
1️⃣ Maintenance
2️⃣ Housekeeping
3️⃣ Kitchen / Food`;

/* ================== HELPERS ================== */
const normalizePhone = p => p.replace(/\D/g, "");

async function sendWhatsApp(to, body) {
  await axios.post(
    `https://graph.facebook.com/v22.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body }
    },
    {
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        "Content-Type": "application/json"
      }
    }
  );
}

/* ======================================================
   META WHATSAPP WEBHOOK VERIFICATION (GET)
====================================================== */
app.get("/webhook/whatsapp", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === META_VERIFY_TOKEN) {
    console.log("✅ Meta webhook verified successfully");
    return res.status(200).send(challenge);
  }

  console.log("❌ Meta webhook verification failed");
  return res.sendStatus(403);
});

/* ======================================================
   WHATSAPP MESSAGE HANDLER (POST)
====================================================== */
app.post("/webhook/whatsapp", async (req, res) => {
  try {
    const value = req.body.entry?.[0]?.changes?.[0]?.value;
    const msg = value?.messages?.[0];
    if (!msg) return res.sendStatus(200);

    const from = normalizePhone(msg.from);
    const text = msg.text?.body?.trim();
    const name = value.contacts?.[0]?.profile?.name || "guest";

    let channelId = await redis.get(`guest:${from}:channel`);

    /* ---- First message → create channel ---- */
    if (!channelId) {
      const channelName = `guest-${name.toLowerCase().replace(/\s+/g, "-")}-${from.slice(-4)}`;

      const channel = await slack.conversations.create({ name: channelName });
      channelId = channel.channel.id;

      await redis.set(`guest:${from}:channel`, channelId);
      await redis.set(`guest:${from}:state`, "AWAITING_ISSUE");

      await slack.chat.postMessage({
        channel: channelId,
        text: `👋 New Guest Conversation\n🧑 Name: ${name}\n📱 Phone: ${from}`
      });

      await sendWhatsApp(from, ISSUE_PROMPT);
      return res.sendStatus(200);
    }

    /* ---- Issue selection ---- */
    const state = await redis.get(`guest:${from}:state`);

    if (state === "AWAITING_ISSUE" && ISSUE_TYPES[text]) {
      const issue = ISSUE_TYPES[text];
      await redis.del(`guest:${from}:state`);

      const groups = await slack.usergroups.list();
      const group = groups.usergroups.find(g => g.handle === issue.group);

      if (group) {
        const users = await slack.usergroups.users.list({ usergroup: group.id });
        if (users.users.length) {
          await slack.conversations.invite({
            channel: channelId,
            users: users.users.join(",")
          });
        }
      }

      await slack.chat.postMessage({
        channel: channelId,
        text: `${issue.emoji} ISSUE SELECTED: ${issue.label}`
      });

      await sendWhatsApp(from, `${issue.label} team has been notified.`);
      return res.sendStatus(200);
    }

    /* ---- Normal guest message ---- */
    await slack.chat.postMessage({
      channel: channelId,
      text: `📩 Guest: ${text}`
    });

    res.sendStatus(200);
  } catch (err) {
    console.error("❌ WhatsApp webhook error:", err.message);
    res.sendStatus(500);
  }
});

/* ======================================================
   SLACK WEBHOOK (URL VERIFICATION + EVENTS)
====================================================== */
app.post("/webhook/slack", async (req, res) => {
  try {
    /* ---- Slack URL verification ---- */
    if (req.body.type === "url_verification") {
      console.log("✅ Slack URL verification successful");
      return res.status(200).json({ challenge: req.body.challenge });
    }

    const { event_id, event } = req.body;
    if (!event || event.bot_id || !event.text) return res.sendStatus(200);

    /* ---- Dedup Slack events ---- */
    const seen = await redis.get(`slack:event:${event_id}`);
    if (seen) return res.sendStatus(200);
    await redis.setex(`slack:event:${event_id}`, 60, "1");

    /* ---- Find guest by channel ---- */
    const keys = await redis.keys("guest:*:channel");
    let guestPhone = null;

    for (const key of keys) {
      if ((await redis.get(key)) === event.channel) {
        guestPhone = key.split(":")[1];
        break;
      }
    }

    if (!guestPhone) return res.sendStatus(200);

    await sendWhatsApp(guestPhone, event.text);
    res.sendStatus(200);
  } catch (err) {
    console.error("❌ Slack webhook error:", err.message);
    res.sendStatus(500);
  }
});

/* ================== START SERVER ================== */
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
