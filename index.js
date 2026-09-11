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
const SELF_BOT_USER_ID = "U0AHJ1VABLJ";
const IGNORED_SLACK_BOT_USER_IDS = new Set(
  (process.env.IGNORED_SLACK_BOT_USER_IDS || "U0AHJ1VABLJ,U0C0U1GBDNJ")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);
const IGNORED_SLACK_WORKFLOW_IDS = new Set(
  (process.env.IGNORED_SLACK_WORKFLOW_IDS || "Wf0B2F0K61B7")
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

function hasIgnoredWorkflowId(value) {
  if (typeof value === "string") {
    return IGNORED_SLACK_WORKFLOW_IDS.has(value);
  }

  if (!value || typeof value !== "object") {
    return false;
  }

  if (Array.isArray(value)) {
    return value.some(hasIgnoredWorkflowId);
  }

  return Object.values(value).some(hasIgnoredWorkflowId);
}

const HUMAN_MESSAGE_SUBTYPES = new Set(["file_share", "thread_broadcast"]);

function isChannelJoinSlackEvent(event) {
  const text = `${event.text || ""}`.toLowerCase();
  return (
    event.type === "member_joined_channel" ||
    event.subtype === "channel_join" ||
    event.subtype === "group_join" ||
    text.includes("has joined the channel") ||
    text.includes("has joined the group")
  );
}

function isBotSlackEvent(event) {
  if (!event) return false;
  if (event.bot_id || event.bot_profile || event.app_id) return true;
  if (event.subtype === "bot_message") return true;
  if (event.user && IGNORED_SLACK_BOT_USER_IDS.has(event.user)) return true;
  if (event.user === SELF_BOT_USER_ID) return true;
  return false;
}

function looksLikeAutomationReply(event) {
  const text = `${event.text || ""}`;
  return (
    text.includes("Created Service Cloud Case") ||
    text.includes("Housekeeping resolution") ||
    text.includes(":ticket:")
  );
}

function shouldIgnoreSlackToWhatsApp(event) {
  if (!event) return true;
  if (hasIgnoredWorkflowId(event)) return true;
  if (isBotSlackEvent(event)) return true;
  if (isChannelJoinSlackEvent(event)) return true;
  if (looksLikeAutomationReply(event)) return true;
  if (event.subtype && !HUMAN_MESSAGE_SUBTYPES.has(event.subtype)) return true;
  return false;
}

async function isSlackBotUser(userId) {
  if (!userId) return false;
  if (IGNORED_SLACK_BOT_USER_IDS.has(userId)) return true;

  const cacheKey = `slack:botuser:${userId}`;
  const cached = await redis.get(cacheKey);
  if (cached === "1") return true;
  if (cached === "0") return false;

  try {
    const info = await slack.users.info({ user: userId });
    const isBot = Boolean(info.user?.is_bot || info.user?.is_app_user);
    await redis.set(cacheKey, isBot ? "1" : "0", "EX", 86400);
    if (isBot) IGNORED_SLACK_BOT_USER_IDS.add(userId);
    return isBot;
  } catch (err) {
    console.error("users.info failed", userId, err.data || err.message);
    return false;
  }
}


function slackMarkupToWhatsApp(text = "") {
  return text
    .replace(/<mailto:([^|>]+)\|([^>]+)>/g, "$2 <$1>")
    .replace(/<tel:([^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<([^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<([^>]+)>/g, "$1")
    .replace(/\*(.*?)\*/g, "*$1*")
    .replace(/_(.*?)_/g, "_$1_")
    .replace(/~(.*?)~/g, "~$1~")
    .replace(/```([\s\S]*?)```/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

function extractRichTextElements(elements = []) {
  const lines = [];

  for (const element of elements) {
    if (!element || typeof element !== "object") continue;

    if (element.type === "rich_text_section") {
      const line = (element.elements || [])
        .map((piece) => {
          if (!piece || typeof piece !== "object") return "";
          if (piece.type === "text") return piece.text || "";
          if (piece.type === "link") return piece.text || piece.url || "";
          if (piece.type === "emoji") return piece.unicode || `:${piece.name || "emoji"}:`;
          if (piece.type === "user") return piece.user_id ? `@${piece.user_id}` : "";
          return piece.text || "";
        })
        .join("");

      if (line.trim()) lines.push(slackMarkupToWhatsApp(line));
    }

    if (element.type === "rich_text_list") {
      const style = element.style || "bullet";
      const items = element.elements || [];
      items.forEach((item, idx) => {
        const nested = extractRichTextElements(item.elements || []);
        if (!nested.length) return;
        const prefix = style === "ordered" ? `${idx + 1}.` : "•";
        lines.push(`${prefix} ${nested.join(" ")}`);
      });
    }

    if (element.type === "rich_text_quote" || element.type === "rich_text_preformatted") {
      const nested = extractRichTextElements(element.elements || []);
      if (nested.length) lines.push(nested.join("\n"));
    }
  }

  return lines;
}

function buildWhatsAppTextFromSlackEvent(event) {
  const parts = [];

  if (Array.isArray(event.blocks)) {
    for (const block of event.blocks) {
      if (!block || typeof block !== "object") continue;

      if (block.type === "rich_text") {
        const richLines = extractRichTextElements(block.elements || []);
        if (richLines.length) parts.push(richLines.join("\n"));
      }

      if (block.type === "section") {
        const sectionText =
          block.text?.text ||
          (Array.isArray(block.fields)
            ? block.fields.map((field) => field.text || "").join("\n")
            : "");

        if (sectionText.trim()) parts.push(slackMarkupToWhatsApp(sectionText));
      }

      if (block.type === "header" && block.text?.text) {
        parts.push(slackMarkupToWhatsApp(block.text.text));
      }
    }
  }

  if (parts.length) {
    return parts.filter(Boolean).join("\n").trim();
  }

  return slackMarkupToWhatsApp(event.text || "");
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
        text: `📩 *Guest:* ${body}`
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

    // Do not send bot posts, automation replies, or join messages to WhatsApp.
    if (shouldIgnoreSlackToWhatsApp(event) || await isSlackBotUser(event.user)) {
      console.log(
        "Ignoring Slack event",
        event.type,
        event.subtype || "",
        event.user || event.bot_id || ""
      );
      return res.status(200).end();
    }

    // Use Slack's event_id to prevent duplicate deliveries / echo loops.
    const eventId = req.body.event_id;
    if (eventId) {
      const dedupeKey = `slack:event:${eventId}`;
      const firstSeen = await redis.set(dedupeKey, "1", "EX", 30, "NX");
      if (!firstSeen) return res.status(200).end();
    }

    const phone = await redis.get(`channel:${event.channel}`);
    if (!phone) return res.status(200).end();

    const renderedText = buildWhatsAppTextFromSlackEvent(event);
    if (renderedText) {
      await sendWhatsAppText(phone, renderedText);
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
