import express from "express";
import axios from "axios";
import { WebClient } from "@slack/web-api";
import Redis from "ioredis";

/* ============================
   ENV CHECK
============================ */
const REQUIRED_ENVS = [
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_WHATSAPP_NUMBER",
  "SLACK_BOT_TOKEN",
  "REDIS_URL"
];

console.log("🔧 Booting service with env check…");
for (const env of REQUIRED_ENVS) {
  if (!process.env[env]) {
    console.error(`❌ Missing env var: ${env}`);
    process.exit(1);
  }
}
console.log("✅ All required env vars present");

/* ============================
   INIT
============================ */
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const slack = new WebClient(process.env.SLACK_BOT_TOKEN);
const redis = new Redis(process.env.REDIS_URL);

redis.on("connect", () => console.log("🔗 Redis connected"));
redis.on("error", err => console.error("❌ Redis error", err));

const PORT = process.env.PORT || 3000;

/* ============================
   HELPERS
============================ */
function sanitizeChannelName(name, phone) {
  const base = name
    ? name.toLowerCase().replace(/[^a-z0-9]/g, "-")
    : `guest-${phone.slice(-4)}`;
  return `guest-${base}-${phone.slice(-4)}`;
}

/* ============================
   WHATSAPP (TWILIO) → SLACK
============================ */
app.post("/webhook/whatsapp", async (req, res) => {
  try {
    console.log("📥 WhatsApp webhook received");
    console.log("🧾 Payload:", JSON.stringify(req.body, null, 2));

    const from = req.body.From; // whatsapp:+91xxxx
    const body = req.body.Body;

    if (!from || !body) {
      console.log("ℹ️ Ignoring non-message event");
      return res.sendStatus(200);
    }

    const phone = from.replace("whatsapp:", "");
    const name = req.body.ProfileName || "guest";

    let channelId = await redis.get(`phone:${phone}`);

    if (!channelId) {
      console.log(`🆕 Creating Slack channel for ${phone} (${name})`);
      const channelName = sanitizeChannelName(name, phone);

      const channel = await slack.conversations.create({
        name: channelName
      });

      channelId = channel.channel.id;

      await slack.chat.postMessage({
        channel: channelId,
        text: `👋 New Guest Conversation\n👤 Name: ${name}\n📱 Phone: ${phone}`
      });

      await redis.set(`phone:${phone}`, channelId);
      await redis.set(`channel:${channelId}`, phone);

      console.log(`🔗 Mapping saved ${phone} ↔ ${channelId}`);
    }

    await slack.chat.postMessage({
      channel: channelId,
      text: `📩 *Guest:* ${body}`
    });

    res.sendStatus(200);
  } catch (err) {
    console.error("❌ WhatsApp → Slack error", err);
    res.sendStatus(500);
  }
});

/* ============================
   SLACK → WHATSAPP (TWILIO)
============================ */
app.post("/webhook/slack", async (req, res) => {
  try {
    console.log("📥 Slack webhook received");
    console.log("🧾 Event:", JSON.stringify(req.body, null, 2));

    if (req.body.type === "url_verification") {
      return res.json({ challenge: req.body.challenge });
    }

    const event = req.body.event;
    if (!event || event.bot_id || !event.text) {
      return res.sendStatus(200);
    }

    const phone = await redis.get(`channel:${event.channel}`);
    if (!phone) {
      console.log("⚠️ No phone mapping for channel", event.channel);
      return res.sendStatus(200);
    }

    console.log(`➡️ Slack → WhatsApp (${phone})`);

    const url = `https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`;

    await axios.post(
      url,
      new URLSearchParams({
        From: process.env.TWILIO_WHATSAPP_NUMBER,
        To: `whatsapp:${phone}`,
        Body: event.text
      }),
      {
        auth: {
          username: process.env.TWILIO_ACCOUNT_SID,
          password: process.env.TWILIO_AUTH_TOKEN
        }
      }
    );

    console.log("📤 WhatsApp message sent");

    res.sendStatus(200);
  } catch (err) {
    console.error("❌ Slack → WhatsApp error", err.response?.data || err);
    res.sendStatus(500);
  }
});

/* ============================
   HEALTH
============================ */
app.get("/health", (_, res) => res.send("OK"));

app.listen(PORT, () =>
  console.log(`🚀 Server running on port ${PORT}`)
);
