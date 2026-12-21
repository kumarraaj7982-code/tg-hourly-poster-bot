import fs from "node:fs/promises";

const token = process.env.BOT_TOKEN;
const chatId = process.env.CHAT_ID;
const ghToken = process.env.GH_QUEUE_TOKEN;
const repo = process.env.GH_REPO;
const branch = process.env.GH_BRANCH || "main";

const BATCH_SIZE = 20;
const SLEEP_MS = 1500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readJson(file, fallback) {
  try {
    const data = JSON.parse(await fs.readFile(file, "utf8"));
    return Array.isArray(data) || (typeof data === "object" && data !== null) ? data : fallback;
  } catch {
    return fallback;
  }
}

async function sendItem(item) {
  const caption = [item.comment, item.link].filter(Boolean).join("\n\n");
  const isVideo = /\.(mp4|mov|webm)(\?|$)/i.test(item.link || "");

  let endpoint = "sendMessage";
  let payload = { chat_id: chatId, text: caption || "Update" };

  if (item.image) {
    endpoint = "sendPhoto";
    payload = { chat_id: chatId, photo: item.image, caption };
  } else if (isVideo) {
    endpoint = "sendVideo";
    payload = { chat_id: chatId, video: item.link, caption: item.comment || "" };
  }

  const res = await fetch(`https://api.telegram.org/bot${token}/${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const json = await res.json();
  if (!res.ok || !json.ok) {
    throw new Error(`TG ${endpoint} failed: ${JSON.stringify(json)}`);
  }
}

async function putGhFile(path, data, message) {
  const apiUrl = `https://api.github.com/repos/${repo}/contents/${path}`;
  const headers = {
    Authorization: `Bearer ${ghToken}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
  };

  let sha;
  const getRes = await fetch(`${apiUrl}?ref=${encodeURIComponent(branch)}`, { headers });
  if (getRes.ok) {
    const meta = await getRes.json();
    sha = meta.sha;
  }

  const content = Buffer.from(JSON.stringify(data, null, 2) + "\n").toString("base64");
  const body = { message, content, branch };
  if (sha) body.sha = sha;

  const putRes = await fetch(apiUrl, { method: "PUT", headers, body: JSON.stringify(body) });
  if (!putRes.ok) {
    throw new Error(`GH PUT ${path} failed: ${await putRes.text()}`);
  }
}

if (!token || !chatId) {
  console.error("BOT_TOKEN ya CHAT_ID missing");
  process.exit(1);
}

let queue = await readJson("queue.json", []);
let archive = await readJson("archive.json", []);
let state = await readJson("loop_state.json", { cursor: 0 });
let cursor = Number.isInteger(state.cursor) ? state.cursor : 0;

let batch = [];
let usedNewQueue = false;

if (Array.isArray(queue) && queue.length > 0) {
  usedNewQueue = true;
  batch = queue.slice(0, BATCH_SIZE);
  queue = queue.slice(BATCH_SIZE);
  archive = archive.concat(batch);
} else if (Array.isArray(archive) && archive.length > 0) {
  const count = Math.min(BATCH_SIZE, archive.length);
  for (let i = 0; i < count; i++) {
    batch.push(archive[(cursor + i) % archive.length]);
  }
  cursor = (cursor + count) % archive.length;
} else {
  console.log("Queue aur archive dono khali hain.");
  process.exit(0);
}

for (const item of batch) {
  await sendItem(item);
  await sleep(SLEEP_MS);
}

console.log(`Sent ${batch.length} posts (newQueue=${usedNewQueue}).`);

if (ghToken && repo) {
  if (usedNewQueue) {
    await putGhFile("queue.json", queue, "chore: pop batch from queue [skip ci]");
    await putGhFile("archive.json", archive, "chore: append sent batch to archive [skip ci]");
  } else {
    await putGhFile("loop_state.json", { cursor }, "chore: update loop cursor [skip ci]");
  }
}
