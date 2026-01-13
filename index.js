import express from "express";
import axios from "axios";
import { WebClient } from "@slack/web-api";
import Redis from "ioredis";
import FormData from "form-data";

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
    : "guest";
  return `guest-${base}-${phone.slice(-4)}`;
}

function twilioAck(res) {
  return res
    .status(200)
    .set("Content-Type", "text/xml")
    .send("<Response></Response>");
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
   WHATSAPP → SLACK
============================ */
app.post("/webhook/whatsapp", async (req, res) => {
  try {
    console.log("📥 WhatsApp webhook received");
    console.log("🧾 Payload:", JSON.stringify(req.body, null, 2));

    const from = req.body.From;
    if (!from) return twilioAck(res);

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

    /* ===== MESSAGE COUNT ===== */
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

    /* ===== TEXT ===== */
    if (body) {
      await slack.chat.postMessage({
        channel: channelId,
        text: `📩 *Guest:* ${body}`
      });
    }

    /* ===== MEDIA (WhatsApp → Slack) ===== */
    if (mediaCount > 0) {
      for (let i = 0; i < mediaCount; i++) {
        const mediaUrl = req.body[`MediaUrl${i}`];
        const contentType = req.body[`MediaContentType${i}`];

        const media = await axios.get(mediaUrl, {
          responseType: "arraybuffer",
          auth: {
            username: process.env.TWILIO_ACCOUNT_SID,
            password: process.env.TWILIO_AUTH_TOKEN
          }
        });

        const extension = contentType.split("/")[1] || "dat";

        await slack.files.uploadV2({
          channel_id: channelId,
          filename: `whatsapp-media-${Date.now()}.${extension}`,
          file: Buffer.from(media.data),
          initial_comment: "📎 File from Guest"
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
   SLACK → WHATSAPP
============================ */
app.post("/webhook/slack", async (req, res) => {
  try {
    if (req.body.type === "url_verification") {
      return res.json({ challenge: req.body.challenge });
    }

    const event = req.body.event;
    if (!event || event.bot_id) return res.status(200).end();

    const phone = await redis.get(`channel:${event.channel}`);
    if (!phone) return res.status(200).end();

    /* ===== TEXT ===== */
    if (event.text) {
      await sendWhatsAppText(phone, event.text);
    }

    /* ===== FILES (Slack → WhatsApp) ===== */
    if (event.files) {
      for (const file of event.files) {
        console.log(`📎 Slack → WhatsApp file: ${file.name}`);

        const fileDownload = await axios.get(file.url_private_download, {
          responseType: "arraybuffer",
          headers: {
            Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}`
          }
        });

        const form = new FormData();
        form.append("From", process.env.TWILIO_WHATSAPP_NUMBER);
        form.append("To", `whatsapp:${phone}`);
        form.append("Media", Buffer.from(fileDownload.data), {
          filename: file.name,
          contentType: file.mimetype
        });

        await axios.post(
          `https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`,
          form,
          {
            headers: form.getHeaders(),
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
