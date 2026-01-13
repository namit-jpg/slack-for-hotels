import express from "express";
import axios from "axios";
import { WebClient } from "@slack/web-api";
import Redis from "ioredis";
import FormData from "form-data";

/* ============================
   ENV CHECK
============================ */
const REQUIRED_ENVS = [
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_WHATSAPP_NUMBER",
  "SLACK_BOT_TOKEN",
  "SLACK_DEFAULT_AGENT_USER_ID",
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

async function sendWhatsAppText(to, text) {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`;

  await axios.post(
    url,
    new URLSearchParams({
      From: process.env.TWILIO_WHATSAPP_NUMBER,
      To: `whatsapp:${to}`,
      Body: text
    }),
    {
      auth: {
        username: process.env.TWILIO_ACCOUNT_SID,
        password: process.env.TWILIO_AUTH_TOKEN
      }
    }
  );
}

/* ============================
   WHATSAPP (TWILIO) → SLACK
============================ */
app.post("/webhook/whatsapp", async (req, res) => {
  try {
    console.log("📥 WhatsApp webhook received");
    console.log("🧾 Payload:", JSON.stringify(req.body, null, 2));

    const from = req.body.From; // whatsapp:+91xxxx
    if (!from) return res.status(200).end();

    const phone = from.replace("whatsapp:", "");
    const name = req.body.ProfileName || "Guest";
    const body = req.body.Body;
    const mediaCount = Number(req.body.NumMedia || 0);

    let channelId = await redis.get(`phone:${phone}`);
    let msgCount = Number((await redis.get(`msgcount:${phone}`)) || 0);

    /* ===== CREATE CHANNEL IF NEW ===== */
    if (!channelId) {
      const channelName = sanitizeChannelName(name, phone);
      const channel = await slack.conversations.create({ name: channelName });
      channelId = channel.channel.id;

      await slack.conversations.invite({
        channel: channelId,
        users: process.env.SLACK_DEFAULT_AGENT_USER_ID
      });

      await slack.chat.postMessage({
        channel: channelId,
        text: `👋 *New Guest Conversation*\n• Name: ${name}\n• Phone: ${phone}`
      });

      await redis.set(`phone:${phone}`, channelId);
      await redis.set(`channel:${channelId}`, phone);
    }

    /* ===== MESSAGE COUNT LOGIC ===== */
    msgCount += 1;
    await redis.set(`msgcount:${phone}`, msgCount);

    if (msgCount === 1) {
      await sendWhatsAppText(
        phone,
        "Hey Guest, how can we help you? ☺️"
      );
    }

    if (msgCount === 2) {
      await sendWhatsAppText(
        phone,
        "Please Select the Department for the Complaint by using the Number:\n\n1.) Room Service\n2.) Housekeeping\n3.) Reception"
      );
    }

    /* ===== TEXT MESSAGE ===== */
    if (body) {
      await slack.chat.postMessage({
        channel: channelId,
        text: `📩 *Guest:* ${body}`
      });
    }

    /* ===== MEDIA HANDLING (WhatsApp → Slack) ===== */
    if (mediaCount > 0) {
      for (let i = 0; i < mediaCount; i++) {
        const mediaUrl = req.body[`MediaUrl${i}`];
        const contentType = req.body[`MediaContentType${i}`];

        const file = await axios.get(mediaUrl, {
          responseType: "arraybuffer",
          auth: {
            username: process.env.TWILIO_ACCOUNT_SID,
            password: process.env.TWILIO_AUTH_TOKEN
          }
        });

        await slack.files.uploadV2({
          channel_id: channelId,
          filename: `whatsapp-media-${Date.now()}`,
          file: Buffer.from(file.data),
          initial_comment: "📎 File from Guest"
        });
      }
    }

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
    if (req.body.type === "url_verification") {
      return res.json({ challenge: req.body.challenge });
    }

    const event = req.body.event;
    if (!event || event.bot_id) return res.sendStatus(200);

    const phone = await redis.get(`channel:${event.channel}`);
    if (!phone) return res.sendStatus(200);

    /* ===== TEXT ===== */
    if (event.text) {
      await sendWhatsAppText(phone, event.text);
    }

    /* ===== FILES ===== */
    if (event.files) {
      for (const file of event.files) {
        const mediaForm = new FormData();
        mediaForm.append("From", process.env.TWILIO_WHATSAPP_NUMBER);
        mediaForm.append("To", `whatsapp:${phone}`);
        mediaForm.append("MediaUrl", file.url_private_download);

        await axios.post(
          `https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`,
          mediaForm,
          {
            headers: mediaForm.getHeaders(),
            auth: {
              username: process.env.TWILIO_ACCOUNT_SID,
              password: process.env.TWILIO_AUTH_TOKEN
            }
          }
        );
      }
    }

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

