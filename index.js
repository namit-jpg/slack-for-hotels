import express from "express";
import axios from "axios";
import { WebClient } from "@slack/web-api";
import Redis from "ioredis";
import crypto from "crypto";

/* ============================
   INIT
============================ */
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const slack = new WebClient(process.env.SLACK_BOT_TOKEN);
const redis = new Redis(process.env.REDIS_URL);

const mediaStore = new Map(); // in-memory media cache

const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL; // REQUIRED

const IGNORED_SLACK_USER_IDS = new Set(
  (process.env.IGNORED_SLACK_USER_IDS || "U0AHJ1VABLJ")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);
const IGNORED_SLACK_CHANNEL_IDS = new Set(
  (process.env.IGNORED_SLACK_CHANNEL_IDS || "D0AHG30BTHC")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);
const OWN_SLACK_BOT_IDS = new Set(
  (process.env.OWN_SLACK_BOT_IDS || process.env.SLACK_BOT_ID || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);

redis.on("connect", () => console.log("🔗 Redis connected"));

/* ============================
   HELPERS
============================ */
function twilioAck(res) {
  return res
    .status(200)
    .set("Content-Type", "text/xml")
    .send("<Response></Response>");
}

function sanitizeChannelName(name, phone) {
  const base = name.toLowerCase().replace(/[^a-z0-9]/g, "-");
  return `guest-${base}-${phone.slice(-4)}`;
}

async function sendWhatsAppText(to, text) {
  await axios.post(
    `https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`,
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
   MEDIA HOSTING ENDPOINT
============================ */
app.get("/media/:id", (req, res) => {
  const item = mediaStore.get(req.params.id);
  if (!item) return res.sendStatus(404);

  res.set("Content-Type", item.contentType);
  res.send(item.buffer);

  // cleanup after one fetch
  mediaStore.delete(req.params.id);
});

/* ============================
   WHATSAPP → SLACK
============================ */
app.post("/webhook/whatsapp", async (req, res) => {
  try {
    const from = req.body.From;
    if (!from) return twilioAck(res);

    const phone = from.replace("whatsapp:", "");
    const name = req.body.ProfileName || "Guest";
    const body = req.body.Body;
    const mediaCount = Number(req.body.NumMedia || 0);

    let channelId = await redis.get(`phone:${phone}`);

    if (!channelId) {
      const channel = await slack.conversations.create({
        name: sanitizeChannelName(name, phone)
      });
      channelId = channel.channel.id;

      await slack.conversations.invite({
        channel: channelId,
        users: process.env.SLACK_DEFAULT_AGENT_USER_ID
      });

      await redis.set(`phone:${phone}`, channelId);
      await redis.set(`channel:${channelId}`, phone);
    }

    if (body) {
      await slack.chat.postMessage({
        channel: channelId,
        text: `📩 *Customer:* ${body}`
      });
    }

    if (mediaCount > 0) {
      for (let i = 0; i < mediaCount; i++) {
        const mediaUrl = req.body[`MediaUrl${i}`];
        const type = req.body[`MediaContentType${i}`];

        const file = await axios.get(mediaUrl, {
          responseType: "arraybuffer",
          auth: {
            username: process.env.TWILIO_ACCOUNT_SID,
            password: process.env.TWILIO_AUTH_TOKEN
          }
        });

        await slack.files.uploadV2({
          channel_id: channelId,
          filename: `whatsapp-file.${type.split("/")[1]}`,
          file: Buffer.from(file.data)
        });
      }
    }

    return twilioAck(res);
  } catch (err) {
    console.error("❌ WhatsApp → Slack error", err);
    return twilioAck(res);
  }
});

/* ============================
   SLACK → WHATSAPP (FIXED)
============================ */
app.post("/webhook/slack", async (req, res) => {
  try {
    if (req.body.type === "url_verification") {
      return res.json({ challenge: req.body.challenge });
    }

    const event = req.body.event;
    if (!event) return res.status(200).end();

    // Forward both human and bot/app-originated messages by design.
    // Use Slack's event_id to prevent duplicate deliveries / echo loops.
    const eventId = req.body.event_id;
    if (eventId) {
      const dedupeKey = `slack:event:${eventId}`;
      const firstSeen = await redis.set(dedupeKey, "1", "EX", 30, "NX");
      if (!firstSeen) return res.status(200).end();
    }

    if (IGNORED_SLACK_USER_IDS.has(event.user)) {
      console.log("⏭️ Slack event ignored", {
        reason: "ignored_user",
        event_id: eventId,
        user: event.user
      });
      return res.status(200).end();
    }

    if (IGNORED_SLACK_CHANNEL_IDS.has(event.channel)) {
      console.log("⏭️ Slack event ignored", {
        reason: "ignored_channel",
        event_id: eventId,
        channel: event.channel
      });
      return res.status(200).end();
    }

    if (event.bot_id && OWN_SLACK_BOT_IDS.has(event.bot_id)) {
      console.log("⏭️ Slack event ignored", {
        reason: "ignored_bot",
        event_id: eventId,
        bot_id: event.bot_id
      });
      return res.status(200).end();
    }

    const phone = await redis.get(`channel:${event.channel}`);
    if (!phone) return res.status(200).end();

    if (event.text) {
      await sendWhatsAppText(phone, event.text);
    }

    // Handle bot/file payload variants where text may be empty but files exist.
    if (Array.isArray(event.files) && event.files.length > 0) {
      for (const file of event.files) {
        console.log(`📎 Slack → WhatsApp file: ${file.name}`);

        const download = await axios.get(file.url_private_download, {
          responseType: "arraybuffer",
          headers: {
            Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}`
          }
        });

        const id = crypto.randomUUID();
        mediaStore.set(id, {
          buffer: Buffer.from(download.data),
          contentType: file.mimetype
        });

        const mediaUrl = `${BASE_URL}/media/${id}`;

        await axios.post(
          `https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`,
          new URLSearchParams({
            From: process.env.TWILIO_WHATSAPP_NUMBER,
            To: `whatsapp:${phone}`,
            MediaUrl: mediaUrl
          }),
          {
            auth: {
              username: process.env.TWILIO_ACCOUNT_SID,
              password: process.env.TWILIO_AUTH_TOKEN
            }
          }
        );
      }
    }

    res.status(200).end();
  } catch (err) {
    console.error("❌ Slack → WhatsApp error", err.response?.data || err);
    res.status(200).end();
  }
});

/* ============================
   HEALTH
============================ */
app.get("/health", (_, res) => res.send("OK"));

app.listen(PORT, () =>
  console.log(`🚀 Server running on port ${PORT}`)
);
