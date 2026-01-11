import express from "express";
import axios from "axios";
import { WebClient } from "@slack/web-api";
import Redis from "ioredis";

const app = express();
app.use(express.json());

/* =========================
   ENV VALIDATION (STARTUP)
========================= */
console.log("🔧 Booting service with env check…");

const REQUIRED_ENVS = [
  "META_VERIFY_TOKEN",
  "META_ACCESS_TOKEN",
  "WHATSAPP_PHONE_ID",
  "SLACK_BOT_TOKEN",
  "SLACK_SIGNING_SECRET",
  "REDIS_URL"
];

for (const env of REQUIRED_ENVS) {
  if (!process.env[env]) {
    console.error(`❌ Missing ENV: ${env}`);
    process.exit(1);
  }
}

console.log("✅ All required env vars present");

/* =========================
   CLIENTS
========================= */
const slack = new WebClient(process.env.SLACK_BOT_TOKEN);
const redis = new Redis(process.env.REDIS_URL);

redis.on("connect", () => console.log("🔗 Redis connected"));
redis.on("error", err => console.error("❌ Redis error:", err));

/* =========================
   HEALTH
========================= */
app.get("/health", (_, res) => {
  res.status(200).send("OK");
});

/* =========================
   META WEBHOOK VERIFY
========================= */
app.get("/webhook/whatsapp", (req, res) => {
  console.log("🔎 Meta verification hit", req.query);

  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === process.env.META_VERIFY_TOKEN) {
    console.log("✅ Meta webhook verified");
    return res.status(200).send(challenge);
  }

  console.warn("❌ Meta verification failed");
  return res.sendStatus(403);
});

/* =========================
   WHATSAPP INBOUND
========================= */
app.post("/webhook/whatsapp", async (req, res) => {
  console.log("📥 WhatsApp webhook received");
  try {
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;

    console.log("🧾 Raw value:", JSON.stringify(value, null, 2));

    if (!value?.messages) {
      console.log("ℹ️ No messages array — ignoring");
      return res.sendStatus(200);
    }

    const msg = value.messages[0];

    if (msg.type !== "text") {
      console.log(`ℹ️ Non-text message (${msg.type}) ignored`);
      return res.sendStatus(200);
    }

    const from = msg.from;
    const text = msg.text?.body?.trim();

    const contact = value.contacts?.[0];
    const name = contact?.profile?.name || "guest";

    console.log("📩 Parsed message", { from, name, text });

    /* =========================
       REDIS CHECK
    ========================= */
    let channelId = await redis.get(`guest:${from}`);

    if (channelId) {
      console.log(`🔁 Existing channel found: ${channelId}`);
    } else {
      console.log("🆕 Creating new Slack channel");

      const channelName =
        `guest-${name.replace(/\s+/g, "-").toLowerCase()}-${from.slice(-4)}`;

      const createRes = await slack.conversations.create({
        name: channelName
      });

      channelId = createRes.channel.id;

      console.log(`✅ Slack channel created: ${channelId}`);

      await redis.set(`guest:${from}`, channelId);

      await slack.chat.postMessage({
        channel: channelId,
        text:
          `👋 *New Guest Conversation*\n` +
          `• Name: ${name}\n` +
          `• Phone: ${from}`
      });
    }

    /* =========================
       POST MESSAGE TO SLACK
    ========================= */
    await slack.chat.postMessage({
      channel: channelId,
      text: `📩 *Guest:* ${text}`
    });

    console.log("➡️ Message forwarded to Slack");

    return res.sendStatus(200);
  } catch (err) {
    console.error("❌ WhatsApp handler failure", err?.response?.data || err);
    return res.sendStatus(200); // NEVER return 500 to Meta
  }
});

/* =========================
   SLACK EVENTS
========================= */
app.post("/webhook/slack", async (req, res) => {
  console.log("📥 Slack webhook received");

  if (req.body?.type === "url_verification") {
    console.log("✅ Slack URL verification");
    return res.status(200).send(req.body.challenge);
  }

  const event = req.body?.event;
  if (!event) {
    console.log("ℹ️ No event payload");
    return res.sendStatus(200);
  }

  console.log("🧾 Slack event:", event);

  if (event.type !== "message" || event.bot_id) {
    console.log("ℹ️ Ignoring non-user message");
    return res.sendStatus(200);
  }

  const channelId = event.channel;
  const text = event.text;

  const keys = await redis.keys("guest:*");
  let phone = null;

  for (const key of keys) {
    const val = await redis.get(key);
    if (val === channelId) {
      phone = key.replace("guest:", "");
      break;
    }
  }

  if (!phone) {
    console.warn("⚠️ No phone mapping for channel", channelId);
    return res.sendStatus(200);
  }

  console.log(`➡️ Slack → WhatsApp (${phone})`);

  try {
    await axios.post(
      `https://graph.facebook.com/v22.0/${process.env.WHATSAPP_PHONE_ID}/messages`,
      {
        messaging_product: "whatsapp",
        to: phone,
        text: { body: text }
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}`,
          "Content-Type": "application/json"
        }
      }
    );

    console.log("📤 Message sent to WhatsApp");
  } catch (err) {
    console.error("❌ WhatsApp send failed", err.response?.data || err);
  }

  return res.sendStatus(200);
});

/* =========================
   START
========================= */
const PORT = process.env.PORT || 3000;
app.listen(PORT, () =>
  console.log(`🚀 Server running on port ${PORT}`)
);
