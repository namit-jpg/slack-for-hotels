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
const MEDIA_TTL_SECONDS = Number(process.env.MEDIA_TTL_SECONDS || 1200); // 20 minutes
const MEDIA_SWEEP_INTERVAL_MS = Number(
  process.env.MEDIA_SWEEP_INTERVAL_MS || 60_000
);
const MEDIA_URL_SIGNING_SECRET =
  process.env.MEDIA_URL_SIGNING_SECRET || process.env.SLACK_BOT_TOKEN;

const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL; // REQUIRED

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

function signMediaToken(id, expiresAt) {
  const payload = `${id}:${expiresAt}`;
  return crypto
    .createHmac("sha256", MEDIA_URL_SIGNING_SECRET)
    .update(payload)
    .digest("hex");
}

function buildSignedMediaUrl(id) {
  const expiresAt = Date.now() + MEDIA_TTL_SECONDS * 1000;
  const sig = signMediaToken(id, expiresAt);
  return `${BASE_URL}/media/${id}?exp=${expiresAt}&sig=${sig}`;
}

function isDownloadableSlackFile(file) {
  if (!file) {
    return { ok: false, reason: "missing_file_object" };
  }

  if (!file.url_private_download) {
    return { ok: false, reason: "missing_url_private_download" };
  }

  if (file.mode && ["external", "post"].includes(file.mode)) {
    return { ok: false, reason: `unsupported_mode:${file.mode}` };
  }

  return { ok: true };
}

async function resolveSlackEventFiles(event) {
  if (Array.isArray(event.files) && event.files.length > 0) {
    return event.files;
  }

  if (event.type === "file_shared" && event.file_id) {
    const info = await slack.files.info({ file: event.file_id });
    return info.file ? [info.file] : [];
  }

  return [];
}

function logStructured(kind, payload) {
  console.log(JSON.stringify({ kind, ...payload }));
}

setInterval(() => {
  const now = Date.now();
  let deleted = 0;
  for (const [id, item] of mediaStore.entries()) {
    if (item.expiresAt <= now) {
      mediaStore.delete(id);
      deleted++;
    }
  }
  if (deleted > 0) {
    logStructured("media_store_sweep", { deleted });
  }
}, MEDIA_SWEEP_INTERVAL_MS).unref();

/* ============================
   MEDIA HOSTING ENDPOINT
============================ */
app.get("/media/:id", (req, res) => {
  const item = mediaStore.get(req.params.id);
  if (!item) return res.sendStatus(404);

  const exp = Number(req.query.exp);
  const sig = req.query.sig;
  const isValidExp = Number.isFinite(exp) && exp > Date.now();
  const expectedSig = signMediaToken(req.params.id, exp);
  if (!isValidExp || !sig || sig !== expectedSig) {
    return res.sendStatus(403);
  }

  res.set("Content-Type", item.contentType);
  res.send(item.buffer);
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
    const eventId = req.body.event_id || null;
    if (eventId) {
      const dedupeKey = `slack:event:${eventId}`;
      const firstSeen = await redis.set(dedupeKey, "1", "EX", 30, "NX");
      if (!firstSeen) return res.status(200).end();
    }

    const files = await resolveSlackEventFiles(event);
    const channelId =
      event.channel ||
      event.channel_id ||
      files[0]?.channels?.[0] ||
      files[0]?.ims?.[0] ||
      files[0]?.groups?.[0] ||
      null;
    const phone = await redis.get(`channel:${channelId}`);
    if (!phone) return res.status(200).end();

    if (event.text) {
      await sendWhatsAppText(phone, event.text);
    }

    // Handle common file event shapes:
    // 1) message.file_share with event.files
    // 2) file_shared with file_id only (resolve via files.info)
    for (const file of files) {
      const fileId = file.id || event.file_id || null;
      const validation = isDownloadableSlackFile(file);
      if (!validation.ok) {
        logStructured("slack_file_skipped", {
          event_id: eventId,
          channel_id: channelId,
          file_id: fileId,
          file_name: file.name || null,
          reason: validation.reason
        });
        continue;
      }

      const download = await axios.get(file.url_private_download, {
        responseType: "arraybuffer",
        headers: {
          Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}`
        }
      });

      const id = crypto.randomUUID();
      const contentType =
        download.headers["content-type"] || file.mimetype || "application/octet-stream";
      mediaStore.set(id, {
        buffer: Buffer.from(download.data),
        contentType,
        expiresAt: Date.now() + MEDIA_TTL_SECONDS * 1000
      });

      const mediaUrl = buildSignedMediaUrl(id);

      const twilioResp = await axios.post(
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

      logStructured("slack_file_forwarded", {
        event_id: eventId,
        channel_id: channelId,
        file_id: fileId,
        file_name: file.name || null,
        twilio_message_sid: twilioResp.data?.sid || null
      });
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
