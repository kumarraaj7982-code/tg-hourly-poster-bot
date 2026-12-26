import { readFile, writeFile } from 'node:fs/promises';

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID;
const QUEUE_PATH = process.env.QUEUE_PATH || 'queue.json';
const RESULT_FILE = process.env.RESULT_FILE || '/tmp/tg-result.json';

const POSTS_PER_RUN = 20;
const DELAY_MS = 3000;
const CAPTION_LIMIT = 1024;
const TEXT_LIMIT = 4096;
const REPEAT_LOOP = false;

const isApplyMode = process.argv.includes('--apply');

if (!isApplyMode && (!BOT_TOKEN || !CHAT_ID)) {
  console.error('Missing BOT_TOKEN or CHAT_ID secret.');
  process.exit(1);
}

const API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s = '') =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function buildCaption(p, limit) {
  const title = p.title ? `<b>${esc(String(p.title).trim())}</b>` : '';
  const links = String(p.links || p.link || '').trim();
  const comment = String(p.comment || p.caption || '').trim();

  const out = [
    title,
    links ? esc(links) : '',
    comment ? esc(comment) : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  return out.slice(0, limit);
}

async function tgRaw(method, payload) {
  const res = await fetch(`${API}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    const err = new Error(`${method}: ${data.description || res.status}`);
    err.retryAfter = Number(data?.parameters?.retry_after || 0);
    throw err;
  }
  return data.result;
}

async function tg(method, payload) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await tgRaw(method, payload);
    } catch (e) {
      if (e.retryAfter > 0 && attempt < 3) {
        await sleep((e.retryAfter + 1) * 1000);
        continue;
      }
      throw e;
    }
  }
}

async function sendPhotoBuffer(imgUrl, caption) {
  const imgRes = await fetch(imgUrl, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!imgRes.ok) throw new Error(`Image fetch failed: ${imgRes.status}`);
  const buf = await imgRes.arrayBuffer();
  const type = imgRes.headers.get('content-type') || 'image/jpeg';

  const form = new FormData();
  form.append('chat_id', CHAT_ID);
  form.append('caption', caption);
  form.append('parse_mode', 'HTML');
  form.append('photo', new Blob([buf], { type }), 'post.jpg');

  const res = await fetch(`${API}/sendPhoto`, { method: 'POST', body: form });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`sendPhoto(upload): ${data.description || res.status}`);
  return data.result;
}

async function sendPost(p) {
  const img = String(p.image || '').trim();
  const caption = buildCaption(p, CAPTION_LIMIT);

  if (img) {
    try {
      return await tg('sendPhoto', {
        chat_id: CHAT_ID,
        photo: img,
        caption,
        parse_mode: 'HTML',
      });
    } catch (e) {
      if (/parse entities|can't parse/i.test(e.message)) {
        return await tg('sendPhoto', {
          chat_id: CHAT_ID,
          photo: img,
          caption: caption.replace(/<[^>]+>/g, ''),
        });
      }
      return await sendPhotoBuffer(img, caption);
    }
  }

  return await tg('sendMessage', {
    chat_id: CHAT_ID,
    text: buildCaption(p, TEXT_LIMIT),
    parse_mode: 'HTML',
  });
}

async function loadQueue() {
  const raw = await readFile(QUEUE_PATH, 'utf8').catch(() => '{"version":2,"posts":[]}');
  const parsed = JSON.parse(raw);
  return {
    queue: parsed,
    posts: Array.isArray(parsed) ? parsed : parsed.posts || [],
  };
}

async function saveQueue(queue, posts) {
  const out = Array.isArray(queue)
    ? posts
    : { ...queue, version: 2, posts, updatedAt: new Date().toISOString() };
  await writeFile(QUEUE_PATH, JSON.stringify(out, null, 2) + '\n');
}

if (isApplyMode) {
  const updates = JSON.parse(await readFile(RESULT_FILE, 'utf8').catch(() => '[]'));
  const { queue, posts } = await loadQueue();
  for (const u of updates) {
    const item = posts.find((x) => x.id === u.id);
    if (item) Object.assign(item, u.patch);
  }
  await saveQueue(queue, posts);
  console.log(`Applied ${updates.length} update(s) to ${QUEUE_PATH}`);
  process.exit(0);
}

const { queue, posts } = await loadQueue();
const updates = [];

if (!posts.length) {
  console.log('Queue empty.');
  await writeFile(RESULT_FILE, '[]');
  process.exit(0);
}

const hasPending = posts.some((p) => (p.status || 'pending') === 'pending');
if (!hasPending && REPEAT_LOOP) {
  for (const p of posts) {
    const patch = { status: 'pending', error: null };
    Object.assign(p, patch);
    updates.push({ id: p.id, patch });
  }
}

let sent = 0;
let tried = 0;

for (const p of posts) {
  if ((p.status || 'pending') !== 'pending') continue;
  if (tried >= POSTS_PER_RUN) break;
  tried++;
  if (!p.id) p.id = `p_${Date.now().toString(36)}_${tried}`;

  try {
    const msg = await sendPost(p);
    const patch = {
      status: 'sent',
      sentAt: new Date().toISOString(),
      messageId: msg?.message_id ?? null,
      error: null,
    };
    Object.assign(p, patch);
    updates.push({ id: p.id, patch });
    sent++;
    console.log(`[${tried}/${POSTS_PER_RUN}] Sent ${p.id}`);
  } catch (e) {
    const patch = {
      status: 'failed',
      failedAt: new Date().toISOString(),
      error: String(e.message || e).slice(0, 300),
    };
    Object.assign(p, patch);
    updates.push({ id: p.id, patch });
    console.error(`[${tried}/${POSTS_PER_RUN}] Failed ${p.id}: ${patch.error}`);
  }

  if (tried < POSTS_PER_RUN) await sleep(DELAY_MS);
}

await writeFile(RESULT_FILE, JSON.stringify(updates));
await saveQueue(queue, posts);
console.log(`Done: ${sent}/${tried} sent.`);
if (tried > 0 && sent === 0) process.exitCode = 1;
