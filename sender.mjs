import fs from "node:fs/promises";

const token = process.env.BOT_TOKEN;
const chatId = process.env.CHAT_ID;
const ghToken = process.env.GH_QUEUE_TOKEN;
const repo = process.env.GH_REPO;
const branch = process.env.GH_BRANCH || "main";

if (!token || !chatId) {
  console.error("BOT_TOKEN ya CHAT_ID missing hai");
  process.exit(1);
}

const queuePath = "queue.json";
const queue = JSON.parse(await fs.readFile(queuePath, "utf8"));

if (!Array.isArray(queue) || queue.length === 0) {
  console.log("Queue khali hai.");
  process.exit(0);
}

const item = queue[0];
const caption =
  [item.comment, item.link].filter(Boolean).join("\n\n") ||
  `Hourly update: ${new Date().toISOString()}`;

const endpoint = item.image ? "sendPhoto" : "sendMessage";
const payload = item.image
  ? { chat_id: chatId, photo: item.image, caption }
  : { chat_id: chatId, text: caption };

const tgRes = await fetch(`https://api.telegram.org/bot${token}/${endpoint}`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(payload),
});

const tgData = await tgRes.json();
if (!tgRes.ok || !tgData.ok) {
  console.error("Telegram API error:", tgData);
  process.exit(1);
}

console.log("Posted:", tgData.result.message_id);

const remaining = queue.slice(1);
if (!ghToken || !repo) {
  console.log("GH_QUEUE_TOKEN/GH_REPO missing; queue update skip.");
  process.exit(0);
}

const apiBase = `https://api.github.com/repos/${repo}/contents/${queuePath}`;
const getRes = await fetch(`${apiBase}?ref=${encodeURIComponent(branch)}`, {
  headers: {
    Authorization: `Bearer ${ghToken}`,
    Accept: "application/vnd.github+json",
  },
});

if (!getRes.ok) {
  console.error("GitHub GET failed:", await getRes.text());
  process.exit(1);
}

const fileMeta = await getRes.json();
const content = Buffer.from(
  JSON.stringify(remaining, null, 2) + "\n"
).toString("base64");

const putRes = await fetch(apiBase, {
  method: "PUT",
  headers: {
    Authorization: `Bearer ${ghToken}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    message: "chore: pop posted item from queue [skip ci]",
    content,
    sha: fileMeta.sha,
    branch,
  }),
});

if (!putRes.ok) {
  console.error("GitHub PUT failed:", await putRes.text());
  process.exit(1);
}

console.log("Queue updated. Remaining:", remaining.length);
