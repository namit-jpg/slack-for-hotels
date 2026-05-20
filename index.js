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
  const slackListUrlRegex = /^https:\/\/[^\s]+\/lists\/[^\s]+$/i;

  function collectFromBlocks(blocks = []) {
    const blockParts = [];

    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;

      if (block.type === "rich_text") {
        const richLines = extractRichTextElements(block.elements || []);
        if (richLines.length) blockParts.push(richLines.join("\n"));
      }

      if (block.type === "section") {
        const sectionText =
          block.text?.text ||
          (Array.isArray(block.fields)
            ? block.fields.map((field) => field.text || "").join("\n")
            : "");

        if (sectionText.trim()) blockParts.push(slackMarkupToWhatsApp(sectionText));
      }

      if (block.type === "header" && block.text?.text) {
        blockParts.push(slackMarkupToWhatsApp(block.text.text));
      }

      if (block.type === "context" && Array.isArray(block.elements)) {
        const contextText = block.elements
          .map((element) => element?.text || "")
          .filter(Boolean)
          .join(" · ");
        if (contextText.trim()) blockParts.push(slackMarkupToWhatsApp(contextText));
      }
    }

    return blockParts;
  }

  if (Array.isArray(event.blocks)) {
    parts.push(...collectFromBlocks(event.blocks));
  }

  if (Array.isArray(event.attachments)) {
    for (const attachment of event.attachments) {
      if (!attachment || typeof attachment !== "object") continue;

      const attachmentParts = [
        attachment.pretext,
        attachment.title,
        attachment.text
      ]
        .filter((value) => typeof value === "string" && value.trim())
        .map((value) => slackMarkupToWhatsApp(value));

      if (attachmentParts.length) {
        parts.push(attachmentParts.join("\n"));
      }

      if (Array.isArray(attachment.fields) && attachment.fields.length > 0) {
        const fieldLines = attachment.fields
          .map((field) => {
            if (!field) return "";
            const title = field.title ? `${slackMarkupToWhatsApp(field.title)}: ` : "";
            const value = field.value ? slackMarkupToWhatsApp(field.value) : "";
            return `${title}${value}`.trim();
          })
          .filter(Boolean);
        if (fieldLines.length) parts.push(fieldLines.join("\n"));
      }

      if (Array.isArray(attachment.blocks)) {
        parts.push(...collectFromBlocks(attachment.blocks));
      }
    }
  }

  const cleanedParts = parts
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part, index, arr) => arr.indexOf(part) === index);

  const shouldDropSlackListUrl =
    cleanedParts.length > 1 && cleanedParts.some((part) => slackListUrlRegex.test(part));

  const finalParts = shouldDropSlackListUrl
    ? cleanedParts.filter((part) => !slackListUrlRegex.test(part))
    : cleanedParts;

  if (finalParts.length) {
    return finalParts.join("\n").trim();
  }

  const fallbackText = slackMarkupToWhatsApp(event.text || "");
  if (shouldDropSlackListUrl && slackListUrlRegex.test(fallbackText)) {
    return "";
  }

  if (fallbackText) {
    return fallbackText;
  }

  const attachmentFallbacks =
    Array.isArray(event.attachments) &&
    event.attachments
      .map((attachment) => slackMarkupToWhatsApp(attachment?.fallback || ""))
      .filter(Boolean);

  if (attachmentFallbacks && attachmentFallbacks.length) {
    const filteredFallbacks =
      attachmentFallbacks.length > 1
        ? attachmentFallbacks.filter((line) => !slackListUrlRegex.test(line))
        : attachmentFallbacks;

    if (filteredFallbacks.length) {
      return filteredFallbacks.join("\n").trim();
    }
  }

  if (parts.length) {
    return parts.filter(Boolean).join("\n").trim();
  }
  
  return "";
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
        text: `📩 *Vendor:* ${body}`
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

    if (hasIgnoredWorkflowId(event)) {
      console.log("Ignoring Slack message from blocked workflow");
      return res.status(200).end();
    }

    // prevent echo-loop by ignoring our own app bot messages
    if (event.user === SELF_BOT_USER_ID) return res.status(200).end();

    // Forward both human and bot/app-originated messages by design.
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
