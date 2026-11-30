import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import config from "../config.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const logsDir = path.join(root, "logs");
const colors = {
  ออนไลน์: 0x3ba55d,
  ออฟไลน์: 0x747f8d,
  อิโมจิ: 0x5865f2,
  ยศ: 0xf0b232,
  ต้อนรับ: 0x00e5ff,
  สมาชิก: 0x2480c5,
  ระบบ: 0x99aab5,
  เตือน: 0xfaa61a,
  ผิดพลาด: 0xed4245,
};

const queue = [];
let timer = null;
let sending = false;
let warnedInvalidWebhook = false;

function stamp() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Bangkok",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const get = (type) => parts.find((part) => part.type === type)?.value ?? "00";
  const day = `${get("year")}-${get("month")}-${get("day")}`;
  return { day, time: `${day} ${get("hour")}:${get("minute")}:${get("second")}` };
}

function webhookUrl() {
  const url = process.env.LOG_WEBHOOK_URL?.trim() ?? "";
  if (!url) return "";
  const valid = /^https:\/\/((canary|ptb)\.)?discord(app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;
  if (!valid.test(url)) {
    if (!warnedInvalidWebhook) {
      warnedInvalidWebhook = true;
      write("เตือน", "LOG_WEBHOOK_URL ในไฟล์ .env ไม่ใช่ลิงก์ webhook ของ Discord", { webhook: false });
    }
    return "";
  }
  return url;
}

function scheduleWebhook() {
  if (timer || sending) return;
  timer = setTimeout(() => {
    timer = null;
    flushLogs();
  }, 800);
}

function clip(value, max) {
  const text = String(value ?? "").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function httpsUrl(value) {
  const url = String(value ?? "").trim();
  return /^https:\/\/\S+$/i.test(url) ? url : "";
}

function cleanFields(fields) {
  if (!Array.isArray(fields)) return [];
  return fields
    .filter((field) => field?.name && field?.value)
    .slice(0, 24)
    .map((field) => ({
      name: clip(field.name, 256),
      value: clip(field.value, 1024),
      inline: Boolean(field.inline),
    }));
}

function cleanAuthor(author) {
  if (!author?.name) return null;
  const icon = httpsUrl(author.icon_url);
  return {
    name: clip(author.name, 256),
    ...(icon ? { icon_url: icon } : {}),
  };
}

export function write(category, message, options = {}) {
  const { day, time } = stamp();
  const text = String(message);
  const line = `[${time}] [${category}] ${text}`;
  if (category === "ผิดพลาด") console.error(line);
  else console.log(line);

  try {
    fs.mkdirSync(logsDir, { recursive: true });
    fs.appendFileSync(path.join(logsDir, `${day}.log`), `${line}\n`, "utf8");
  } catch (error) {
    console.error(`เขียนไฟล์ log ไม่สำเร็จ: ${error.message}`);
  }

  if (options.webhook === false || !webhookUrl()) return;
  queue.push({
    category,
    message: clip(text, 3500),
    time,
    iso: new Date().toISOString(),
    title: options.title ? clip(options.title, 256) : category,
    fields: cleanFields(options.fields),
    thumbnail: httpsUrl(options.thumbnail),
    image: httpsUrl(options.image),
    author: cleanAuthor(options.author),
  });
  scheduleWebhook();
}

function toEmbed(item) {
  const embed = {
    title: item.title,
    description: item.message,
    color: colors[item.category] ?? 0x99aab5,
    footer: { text: clip(`${config.serverName || "Bot"} · ${item.category} · ${item.time}`, 2048) },
    timestamp: item.iso,
  };
  if (item.author) embed.author = item.author;
  if (item.thumbnail) embed.thumbnail = { url: item.thumbnail };
  if (item.image) embed.image = { url: item.image };
  if (item.fields.length) embed.fields = item.fields;
  return embed;
}

function embedWeight(embed) {
  const fields = (embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0);
  const author = embed.author?.name?.length ?? 0;
  return (embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.footer?.text?.length ?? 0) + author + fields;
}

function takeBatch() {
  const batch = [];
  let weight = 0;
  while (queue.length && batch.length < 5) {
    const weightNext = embedWeight(toEmbed(queue[0])) + 20;
    if (batch.length && weight + weightNext > 5000) break;
    batch.push(queue.shift());
    weight += weightNext;
  }
  return batch;
}

export async function flushLogs() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  const url = webhookUrl();
  if (!url || sending || queue.length === 0) return;

  sending = true;
  try {
    let retries = 0;
    while (queue.length) {
      const batch = takeBatch();
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: `${config.serverName || "Bot"} Log`.slice(0, 80),
          allowed_mentions: { parse: [] },
          embeds: batch.map(toEmbed),
        }),
      });

      if (response.status === 429) {
        const body = await response.json().catch(() => ({}));
        const wait = Math.ceil((body.retry_after ?? 1) * 1000);
        retries += 1;
        queue.unshift(...batch);
        await new Promise((resolve) => setTimeout(resolve, wait));
        if (retries >= 4) break;
        continue;
      }

      if (!response.ok) {
        write("เตือน", `ส่ง log เข้า Discord ไม่สำเร็จ รหัส ${response.status}`, { webhook: false });
        break;
      }
    }
  } catch (error) {
    write("เตือน", `ส่ง log เข้า Discord ไม่สำเร็จ: ${error.message}`, { webhook: false });
  } finally {
    sending = false;
    if (queue.length) scheduleWebhook();
  }
}
