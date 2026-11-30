import { AttachmentBuilder, Client, EmbedBuilder, Events, GatewayIntentBits, Partials, PermissionFlagsBits } from "discord.js";
import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import config from "../config.js";
import { flushLogs, write } from "./log.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env"), quiet: true });

const recentWelcomes = new Set();
const statePath = path.join(root, "role-message.json");
const memberTails = new Map();
const roleWaiters = [];
let roleMessageId = "";
let roleActive = 0;
const roleConcurrency = 3;

function fail(message) {
  write("ผิดพลาด", message);
  process.exit(1);
}

function person(user, member) {
  const name = member?.displayName || user.globalName || user.username || "ไม่ทราบชื่อ";
  const account = user.username ? `@${user.username}` : "ไม่มีชื่อบัญชี";
  return `${name} (${account}, ${user.id})`;
}

function emojiLabel(emoji) {
  if (emoji?.id) return `${emoji.name ?? "custom"} [${emoji.id}]`;
  return emoji?.name ?? "ไม่ทราบอิโมจิ";
}

function limitRoleTask(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      roleActive += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          roleActive -= 1;
          const wake = roleWaiters.shift();
          if (wake) wake();
        });
    };
    if (roleActive < roleConcurrency) run();
    else roleWaiters.push(run);
  });
}

function enqueueMember(userId, task) {
  const previous = memberTails.get(userId) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => limitRoleTask(task));
  memberTails.set(userId, next);
  return next.finally(() => {
    if (memberTails.get(userId) === next) memberTails.delete(userId);
  });
}

function avatarUrl(user) {
  try {
    const url = user?.displayAvatarURL?.({ size: 256, extension: "png", forceStatic: true });
    return typeof url === "string" && url.startsWith("https://") ? url : "";
  } catch {
    return "";
  }
}

function visualOf(user, member) {
  const avatar = avatarUrl(member?.user || user);
  const name = member?.displayName || user?.globalName || user?.username || "สมาชิก";
  return {
    thumbnail: avatar,
    author: { name, icon_url: avatar },
  };
}

function emojiImage(configEmoji) {
  const raw = String(configEmoji ?? "").trim();
  const custom = raw.match(/^<(a?):(\w+):(\d+)>$/);
  if (!custom) return "";
  const extension = custom[1] === "a" ? "gif" : "png";
  return `https://cdn.discordapp.com/emojis/${custom[3]}.${extension}?size=128&quality=lossless`;
}

function heldRoleNames(member) {
  const names = [];
  const seen = new Set();
  for (const role of config.roles) {
    if (!member.roles.cache.has(role.roleId) || seen.has(role.roleId)) continue;
    seen.add(role.roleId);
    names.push(role.name);
  }
  return names;
}

function sharedRoleEntries(picked) {
  const emoji = String(picked.emoji).trim();
  return config.roles.filter((role) => role.roleId === picked.roleId && String(role.emoji).trim() !== emoji);
}

async function userHasReaction(reaction, userId) {
  if (reaction.users.cache.has(userId)) return true;
  let after = undefined;
  for (let page = 0; page < 10; page += 1) {
    const users = await reaction.users.fetch({ limit: 100, after }).catch(() => null);
    if (!users?.size) return false;
    if (users.has(userId)) return true;
    if (users.size < 100) return false;
    after = users.last()?.id;
    if (!after) return false;
  }
  return false;
}

function checkSetup() {
  if (Number(process.versions.node.split(".")[0]) < 18) {
    fail("ต้องใช้ Node.js เวอร์ชัน 18 ขึ้นไป");
  }

  const token = process.env.DISCORD_TOKEN?.trim();
  if (!token || token === "ใส่โทเคนบอทตรงนี้") {
    fail("ยังไม่ได้ใส่โทเคน เปิดไฟล์ .env แล้ววางโทเคนหลัง DISCORD_TOKEN=");
  }

  if (!/^\d{17,20}$/.test(config.welcomeChannelId)) {
    fail("ยังไม่ได้ใส่ไอดีห้องต้อนรับ เปิด config.js แล้วใส่ welcomeChannelId");
  }

  if (!/^\d{17,20}$/.test(config.roleChannelId)) {
    fail("ยังไม่ได้ใส่ไอดีห้องเลือกยศ เปิด config.js แล้วใส่ roleChannelId");
  }



  if (!Array.isArray(config.roles) || config.roles.length === 0) {
    fail("ยังไม่ได้ใส่รายการยศใน config.js");
  }

  const seenEmoji = new Set();
  for (const role of config.roles) {
    if (!role.emoji || !role.name) {
      fail("แต่ละยศต้องมี emoji และ name ใน config.js");
    }
    if (!/^\d{17,20}$/.test(role.roleId)) {
      fail(`ยังไม่ได้ใส่ roleId ของยศ "${role.name}" ใน config.js`);
    }
    const emoji = String(role.emoji).trim();
    if (seenEmoji.has(emoji)) {
      fail(`อิโมจิของยศ "${role.name}" ซ้ำกับยศอื่น ใส่อิโมจิคนละตัว`);
    }
    seenEmoji.add(emoji);
  }
}

function sameEmoji(reactionEmoji, configEmoji) {
  const raw = String(configEmoji).trim();
  const custom = raw.match(/^<a?:(\w+):(\d+)>$/) || raw.match(/^(?:a:)?(\w+):(\d+)$/);
  if (custom) return reactionEmoji.id === custom[2];
  if (/^\d{17,20}$/.test(raw)) return reactionEmoji.id === raw;
  return reactionEmoji.name === raw;
}

function author(guild) {
  const name = config.serverName || guild?.name || "ชุมชน";
  const iconURL = guild?.iconURL?.({ size: 128 });
  return iconURL ? { name, iconURL } : { name };
}

function bannerAttachment() {
  if (config.bannerUrl) return null;
  if (!config.bannerFile) return null;

  const filePath = path.resolve(root, config.bannerFile);
  if (!fs.existsSync(filePath)) return null;

  const name = path.basename(filePath);
  return { file: new AttachmentBuilder(filePath, { name }), name };
}

function roleLines() {
  return config.roles
    .map((role) => `${role.emoji}  **${role.name}**\n${role.description ?? ""}`.trim())
    .join("\n\n");
}

function permissionHint(error, hint) {
  const missing = error?.code === 50013 || /missing permissions/i.test(String(error?.message ?? ""));
  if (!missing) return error?.message ?? String(error);
  return `Missing Permissions: ${hint}`;
}

function missingChannelPermissions(channel, member, needed) {
  const perms = channel.permissionsFor(member);
  return needed.filter(([flag]) => !perms?.has(flag)).map(([, name]) => name);
}

function welcomeEmbed(member) {
  const rules = (config.rules ?? []).map((rule, index) => `${index + 1}. ${rule}`).join("\n");
  const roleChannel = `<#${config.roleChannelId}>`;

  const embed = new EmbedBuilder()
    .setColor(config.embedColor || "#00E5FF")
    .setAuthor(author(member.guild))
    .setTitle("ยินดีต้อนรับเข้าสู่ชุมชน")
    .setDescription(
      [
        `เรียน ${member}`,
        "",
        "ขอต้อนรับท่านเข้าสู่ชุมชน โปรดอ่านกติกาให้ครบถ้วน แล้วดำเนินการรับยศในห้องที่กำหนด เพื่อเข้าใช้งานห้องที่เกี่ยวข้อง",
      ].join("\n"),
    )
    .addFields(
      { name: "กติกาของชุมชน", value: rules || "ยังไม่ได้กำหนดกติกา" },
      {
        name: "การรับยศ",
        value: [`โปรดไปที่ ${roleChannel}`, "กดรับได้ทุกยศ คนหนึ่งถือได้ครบทุกยศ และกดอิโมจิเดิมอีกครั้งเพื่อถอด", "", roleLines()].join("\n"),
      },
    )
    .setThumbnail(member.user.displayAvatarURL({ size: 256 }))
    .setFooter({ text: `${config.serverName || member.guild.name} · โปรดปฏิบัติตามกติกา` })
    .setTimestamp();

  const banner = bannerAttachment();
  if (config.bannerUrl) embed.setImage(config.bannerUrl);
  else if (banner) embed.setImage(`attachment://${banner.name}`);

  return { embed, banner };
}

async function sendWelcome(member) {
  const who = person(member.user, member);
  if (member.user.bot) {
    write("สมาชิก", `${who} เป็นบอท จึงไม่ส่งการ์ดต้อนรับ`);
    return;
  }
  if (member.pending) {
    write("สมาชิก", `${who} ยังไม่ผ่านการคัดกรอง จะส่งการ์ดหลังยอมรับกติกา`);
    return;
  }
  if (recentWelcomes.has(member.id)) {
    write("ต้อนรับ", `${who} ได้รับการ์ดไปแล้วในช่วงไม่กี่วินาทีนี้ จึงไม่ส่งซ้ำ`);
    return;
  }
  recentWelcomes.add(member.id);
  setTimeout(() => recentWelcomes.delete(member.id), 60_000);

  const channel = await member.guild.channels.fetch(config.welcomeChannelId).catch(() => null);
  if (!channel?.isTextBased()) {
    write("ผิดพลาด", `หาห้อง welcome ไม่เจอ จึงส่งการ์ดให้ ${who} ไม่ได้`);
    return;
  }

  const me = member.guild.members.me ?? (await member.guild.members.fetchMe());
  const missing = missingChannelPermissions(channel, me, [
    [PermissionFlagsBits.ViewChannel, "View Channel"],
    [PermissionFlagsBits.SendMessages, "Send Messages"],
    [PermissionFlagsBits.EmbedLinks, "Embed Links"],
  ]);
  if (missing.length) {
    write("ผิดพลาด", `ส่งการ์ดให้ ${who} ไม่ได้ เพราะใน #${channel.name} ขาดสิทธิ์ ${missing.join(", ")}`);
    return;
  }

  const { embed, banner } = welcomeEmbed(member);
  const sent = await channel.send({
    content: `${member} ขอต้อนรับเข้าสู่ **${config.serverName || member.guild.name}** โปรดอ่านประกาศด้านล่าง แล้วไปรับยศที่ <#${config.roleChannelId}>`,
    embeds: [embed],
    files: banner ? [banner.file] : [],
  });

  write("ต้อนรับ", `ส่งการ์ดให้ ${who} ใน #${channel.name} ข้อความ ${sent.id}`, {
    title: "ส่งการ์ดต้อนรับ",
    ...visualOf(member.user, member),
    fields: [
      { name: "สมาชิก", value: who, inline: false },
      { name: "ห้อง", value: `#${channel.name}`, inline: true },
      { name: "ข้อความ", value: sent.id, inline: true },
    ],
  });
}

function rolePickEmbed(guild) {
  return new EmbedBuilder()
    .setColor(config.embedColor || "#00E5FF")
    .setAuthor(author(guild))
    .setTitle("ประกาศเลือกยศ")
    .setDescription(
      [
        "โปรดกดอิโมจิใต้ประกาศนี้เพื่อรับยศ",
        "รับได้ทุกยศพร้อมกัน กดซ้ำได้ และคนหนึ่งถือได้ครบทุกยศ",
        "หากต้องการถอดยศ ให้กดอิโมจิรายการนั้นอีกครั้ง",
      ].join("\n"),
    )
    .addFields(
      config.roles.map((role) => ({
        name: `${role.emoji}  ${role.name}`,
        value: role.description || "—",
        inline: true,
      })),
    )
    .setFooter({ text: `${config.serverName || guild?.name || "ชุมชน"} · รับได้ครบทุกยศ · กดซ้ำเพื่อถอด` });
}

function readRoleMessageId() {
  try {
    const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return typeof saved.messageId === "string" ? saved.messageId : "";
  } catch {
    return "";
  }
}

function saveRoleMessageId(messageId) {
  fs.writeFileSync(statePath, JSON.stringify({ messageId }, null, 2));
  roleMessageId = messageId;
}

async function ensureRolePanel(client) {
  const channel = await client.channels.fetch(config.roleChannelId).catch(() => null);
  if (!channel?.isTextBased()) {
    write("ผิดพลาด", "หาห้องเลือกยศไม่เจอ ตรวจ roleChannelId ใน config.js");
    return;
  }

  const me = channel.guild.members.me ?? (await channel.guild.members.fetchMe());
  const missing = missingChannelPermissions(channel, me, [
    [PermissionFlagsBits.ViewChannel, "View Channel"],
    [PermissionFlagsBits.SendMessages, "Send Messages"],
    [PermissionFlagsBits.EmbedLinks, "Embed Links"],
    [PermissionFlagsBits.AddReactions, "Add Reactions"],
    [PermissionFlagsBits.ReadMessageHistory, "Read Message History"],
  ]);
  if (missing.length) {
    write("ผิดพลาด", `เตรียมห้องเลือกยศไม่สำเร็จ เพราะใน #${channel.name} ขาดสิทธิ์ ${missing.join(", ")}`);
    return;
  }

  if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    write("เตือน", "บอทไม่มีสิทธิ์ Manage Roles ทั้งเซิร์ฟเวอร์ จึงแจกยศไม่ได้");
  }

  for (const item of config.roles) {
    const role = await channel.guild.roles.fetch(item.roleId).catch(() => null);
    if (!role) {
      write("ผิดพลาด", `ไม่พบยศ ${item.name} ตรวจ roleId ใน config.js`);
      continue;
    }
    if (role.position >= me.roles.highest.position) {
      write("เตือน", `ยศ "${role.name}" สูงกว่าหรือเท่ากับยศบอท กดอิโมจิแล้วจะขึ้น Missing Permissions`);
    }
  }

  roleMessageId = readRoleMessageId();
  const savedId = roleMessageId;
  let message = savedId ? await channel.messages.fetch(savedId).catch(() => null) : null;
  const embed = rolePickEmbed(channel.guild);

  if (message) {
    await message.edit({ embeds: [embed] });
    write("ระบบ", `อัปเดตประกาศเลือกยศเดิมใน #${channel.name} ข้อความ ${message.id}`);
  } else {
    message = await channel.send({ embeds: [embed] });
    write("ระบบ", `ส่งประกาศเลือกยศใหม่ใน #${channel.name} ข้อความ ${message.id}`);
  }

  saveRoleMessageId(message.id);

  for (const item of config.roles) {
    const already = message.reactions.cache.some((reaction) => sameEmoji(reaction.emoji, item.emoji));
    if (already) continue;
    await message.react(String(item.emoji).trim()).catch((error) => {
      write("ผิดพลาด", `ใส่อิโมจิของยศ ${item.name} ไม่สำเร็จ: ${error.message} ต้องอยู่ในเซิร์ฟเวอร์นี้และใส่เป็น <:ชื่อ:ไอดี>`);
    });
  }
}

async function resolveReaction(reaction) {
  if (reaction.partial) await reaction.fetch();
  if (reaction.message.partial) await reaction.message.fetch();
  return reaction;
}

function roleLog(category, title, message, user, member, picked, fields) {
  const face = visualOf(user, member);
  const icon = emojiImage(picked?.emoji);
  write(category, message, {
    title,
    author: face.author,
    thumbnail: face.thumbnail || icon,
    image: icon && face.thumbnail ? icon : "",
    fields,
  });
}

async function applyRoleReaction(message, user, picked, added) {
  const channelName = message.channel?.name ?? config.roleChannelId;
  const member = await message.guild.members.fetch(user.id).catch(() => null);
  const who = person(user, member);
  const account = user.username ? `@${user.username}` : "ไม่มีชื่อบัญชี";

  if (!member) {
    write("ผิดพลาด", `หาสมาชิก ${who} ในเซิร์ฟเวอร์ไม่เจอ จึงเปลี่ยนยศไม่ได้`, {
      title: "เปลี่ยนยศไม่ได้",
      ...visualOf(user, null),
      fields: [
        { name: "สมาชิก", value: who, inline: false },
        { name: "ยศ", value: `${picked.emoji} ${picked.name}`, inline: true },
        { name: "ห้อง", value: `#${channelName}`, inline: true },
      ],
    });
    return;
  }

  const discordRole = message.guild.roles.cache.get(picked.roleId) ?? (await message.guild.roles.fetch(picked.roleId).catch(() => null));
  if (!discordRole?.editable) {
    const roleName = discordRole?.name || picked.name;
    write("ผิดพลาด", `เปลี่ยนยศให้ ${who} ไม่ได้ เพราะยศ "${roleName}" สูงกว่ายศบอท หรือบอทไม่มีสิทธิ์ Manage Roles`, {
      title: "เปลี่ยนยศไม่ได้",
      ...visualOf(user, member),
    });
    return;
  }

  const baseFields = [
    { name: "บัญชี", value: account, inline: true },
    { name: "รหัส", value: user.id, inline: true },
    { name: "ห้อง", value: `#${channelName}`, inline: true },
    { name: "ยศที่กด", value: `${picked.emoji} ${picked.name}`, inline: false },
  ];

  if (added) {
    const already = member.roles.cache.has(picked.roleId);
    if (!already) await member.roles.add(picked.roleId);
    const held = heldRoleNames(member);
    const status = already ? "กดซ้ำ ยศนี้มีอยู่แล้ว" : "ได้รับยศนี้แล้ว";
    roleLog(
      "ยศ",
      already ? "กดรับยศซ้ำ" : "รับยศ",
      `${who} ${already ? `กด ${picked.name} ซ้ำ ยศนี้มีอยู่แล้ว` : `ได้รับ ${picked.name}`} ใน #${channelName} ตอนนี้มี ${held.join(", ") || "ไม่มียศจากแผงนี้"}`,
      user,
      member,
      picked,
      [...baseFields, { name: "สถานะ", value: status, inline: true }, { name: "ยศที่ถืออยู่", value: held.join("\n") || "—", inline: false }],
    );
    return;
  }

  const shares = sharedRoleEntries(picked);
  for (const sibling of shares) {
    const siblingReaction = message.reactions.cache.find((item) => sameEmoji(item.emoji, sibling.emoji));
    if (siblingReaction && (await userHasReaction(siblingReaction, user.id))) {
      const held = heldRoleNames(member);
      roleLog(
        "ยศ",
        "ถอดอิโมจิ แต่ยังมียศ",
        `${who} ยกเลิกอิโมจิ ${picked.name} ใน #${channelName} แต่ยังมียศนี้อยู่จากอิโมจิอื่น`,
        user,
        member,
        picked,
        [...baseFields, { name: "สถานะ", value: `ยังถือยศนี้อยู่ เพราะยังกด ${sibling.name}`, inline: false }, { name: "ยศที่ถืออยู่", value: held.join("\n") || "—", inline: false }],
      );
      return;
    }
  }

  if (member.roles.cache.has(picked.roleId)) {
    await member.roles.remove(picked.roleId);
    const held = heldRoleNames(member);
    roleLog(
      "ยศ",
      "ถอดยศ",
      `${who} ถูกถอด ${picked.name} ใน #${channelName} เหลือ ${held.join(", ") || "ไม่มียศจากแผงนี้"}`,
      user,
      member,
      picked,
      [...baseFields, { name: "สถานะ", value: "ถอดยศนี้แล้ว", inline: true }, { name: "ยศที่เหลือ", value: held.join("\n") || "—", inline: false }],
    );
    return;
  }

  roleLog(
    "ยศ",
    "ยกเลิกอิโมจิ",
    `${who} ยกเลิกอิโมจิ ${picked.name} ใน #${channelName} แต่มียศนั้นไม่ได้อยู่แล้ว`,
    user,
    member,
    picked,
    [...baseFields, { name: "สถานะ", value: "ไม่ได้มียศนี้อยู่แล้ว", inline: true }, { name: "ยศที่ถืออยู่", value: heldRoleNames(member).join("\n") || "—", inline: false }],
  );
}

async function onReaction(reaction, user, added) {
  if (user.bot) return;

  try {
    reaction = await resolveReaction(reaction);
  } catch (error) {
    write("ผิดพลาด", `อ่านปฏิกิริยาไม่สำเร็จ: ${error.message}`);
    return;
  }

  const message = reaction.message;
  if (message.channelId !== config.roleChannelId || message.id !== roleMessageId) return;

  const picked = config.roles.find((role) => sameEmoji(reaction.emoji, role.emoji));
  const channelName = message.channel?.name ?? config.roleChannelId;
  if (!picked) {
    const member = await message.guild.members.fetch(user.id).catch(() => null);
    const who = person(user, member);
    write("อิโมจิ", `${who} ${added ? "กด" : "ยกเลิก"} ${emojiLabel(reaction.emoji)} ใน #${channelName} แต่อิโมจิไม่ได้ผูกกับยศ`, {
      title: "อิโมจิไม่ผูกกับยศ",
      ...visualOf(user, member),
      fields: [
        { name: "สมาชิก", value: who, inline: false },
        { name: "อิโมจิ", value: emojiLabel(reaction.emoji), inline: true },
        { name: "ห้อง", value: `#${channelName}`, inline: true },
      ],
    });
    return;
  }

  await enqueueMember(user.id, () => applyRoleReaction(message, user, picked, added));
}

checkSetup();

if (!process.env.LOG_WEBHOOK_URL?.trim()) {
  write("เตือน", "ยังไม่ได้ใส่ LOG_WEBHOOK_URL ในไฟล์ .env บันทึกจะอยู่แค่ในโฟลเดอร์ logs", { webhook: false });
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessageReactions],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User, Partials.GuildMember],
});

client.once(Events.ClientReady, (readyClient) => {
  const banner = config.bannerUrl || (bannerAttachment() ? config.bannerFile : "ไม่มีรูป");
  const servers = readyClient.guilds.cache.map((guild) => guild.name).join(", ") || "ไม่พบเซิร์ฟเวอร์";
  write("ออนไลน์", `${readyClient.user.tag} พร้อมทำงานใน ${servers} ห้องต้อนรับ ${config.welcomeChannelId} ห้องเลือกยศ ${config.roleChannelId} รูป ${banner}`);
  ensureRolePanel(readyClient).catch((error) => {
    write("ผิดพลาด", `ส่งประกาศเลือกยศไม่สำเร็จ: ${permissionHint(error, "ตรวจสิทธิ์ Send Messages, Embed Links และ Add Reactions ในห้องเลือกยศ")}`);
  });
});

client.on(Events.ShardDisconnect, (event) => {
  write("ออฟไลน์", `การเชื่อมต่อขาด รหัส ${event.code}${event.reason ? ` สาเหตุ ${event.reason}` : ""}`);
});

client.on(Events.ShardReconnecting, () => {
  write("ออนไลน์", "กำลังเชื่อมต่อใหม่");
});

client.on(Events.ShardResume, () => {
  write("ออนไลน์", "เชื่อมต่อกลับแล้ว");
});

client.on(Events.Error, (error) => {
  write("ผิดพลาด", `ข้อผิดพลาดของบอท: ${error.message}`);
});

client.on(Events.GuildMemberAdd, (member) => {
  const who = person(member.user, member);
  write("สมาชิก", `${who} เข้าเซิร์ฟเวอร์ ${member.guild.name}`, {
    title: "สมาชิกเข้าเซิร์ฟเวอร์",
    ...visualOf(member.user, member),
    fields: [
      { name: "สมาชิก", value: who, inline: false },
      { name: "เซิร์ฟเวอร์", value: member.guild.name, inline: true },
      { name: "รหัส", value: member.id, inline: true },
    ],
  });
  sendWelcome(member).catch((error) => {
    write("ผิดพลาด", `ส่งการ์ดต้อนรับไม่สำเร็จ: ${permissionHint(error, "ตรวจสิทธิ์ View Channel, Send Messages และ Embed Links ในห้อง welcome")}`);
  });
});

client.on(Events.GuildMemberRemove, (member) => {
  const user = member.user;
  const who = user ? person(user, member) : `รหัส ${member.id}`;
  write("สมาชิก", `${who} ออกจากเซิร์ฟเวอร์ ${member.guild.name}`, {
    title: "สมาชิกออกจากเซิร์ฟเวอร์",
    ...(user ? visualOf(user, member) : {}),
    fields: [
      { name: "สมาชิก", value: who, inline: false },
      { name: "เซิร์ฟเวอร์", value: member.guild.name, inline: true },
      { name: "รหัส", value: member.id, inline: true },
    ],
  });
});

client.on(Events.GuildMemberUpdate, (oldMember, newMember) => {
  if (oldMember.pending && !newMember.pending) {
    const passed = person(newMember.user, newMember);
    write("สมาชิก", `${passed} ผ่านการคัดกรองแล้ว`, {
      title: "ผ่านการคัดกรอง",
      ...visualOf(newMember.user, newMember),
      fields: [
        { name: "สมาชิก", value: passed, inline: false },
        { name: "เซิร์ฟเวอร์", value: newMember.guild.name, inline: true },
      ],
    });
    sendWelcome(newMember).catch((error) => {
      write("ผิดพลาด", `ส่งการ์ดต้อนรับไม่สำเร็จ: ${permissionHint(error, "ตรวจสิทธิ์ View Channel, Send Messages และ Embed Links ในห้อง welcome")}`);
    });
  }
});

client.on(Events.MessageReactionAdd, (reaction, user) => {
  onReaction(reaction, user, true).catch((error) => {
    write("ผิดพลาด", `ให้ยศไม่สำเร็จ: ${permissionHint(error, "ลากยศบอทให้สูงกว่ายศที่จะแจก และให้บอทมีสิทธิ์ Manage Roles")}`);
  });
});

client.on(Events.MessageReactionRemove, (reaction, user) => {
  onReaction(reaction, user, false).catch((error) => {
    write("ผิดพลาด", `ถอดยศไม่สำเร็จ: ${error.message}`);
  });
});

let stopped = false;
function markOffline(reason) {
  if (stopped) return;
  stopped = true;
  write("ออฟไลน์", reason);
}

async function stopBot(reason) {
  markOffline(reason);
  await flushLogs();
  client.destroy();
  process.exit(0);
}

process.on("SIGINT", () => {
  stopBot("ปิดบอทตามคำสั่ง");
});

process.on("SIGTERM", () => {
  stopBot("ระบบสั่งปิดบอท");
});

client.login(process.env.DISCORD_TOKEN.trim()).catch(async (error) => {
  write("ออฟไลน์", `เข้าสู่ระบบไม่สำเร็จ: ${error.message}`);
  await flushLogs();
  process.exit(1);
});
