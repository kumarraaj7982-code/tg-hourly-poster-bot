import { readFile, writeFile } from 'node:fs/promises';

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID;
const QUEUE_PATH = process.env.QUEUE_PATH || 'queue.json';
const LOOP_PATH = process.env.LOOP_PATH || 'loop_state.json';
const RESULT_FILE = process.env.RESULT_FILE || '/tmp/tg-result.json';

const POSTS_PER_RUN = 20;
const DELAY_MS = 3000;
const CAPTION_LIMIT = 1024;
const TEXT_LIMIT = 4096;

const isApplyMode = process.argv.includes('--apply');

if (!isApplyMode && (!BOT_TOKEN || !CHAT_ID)) {
  console.error('Missing BOT_TOKEN or CHAT_ID secret.');
  process.exit(1);
}

const API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s = '') =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const stripTags = (s = '') =>
  String(s)
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');

export function buildCaption(p, limit = CAPTION_LIMIT) {
  const image = String(p.image || '').trim();
  const links = String(p.links || p.link || p.video || '').trim();
  const comment = String(p.comment || p.caption || '').trim();
  const rawFormat = String(p.format || p.rawText || '').trim();

  if (rawFormat) {
    let out = rawFormat
      .replaceAll('{title}', String(p.title || '').trim())
      .replaceAll('{image}', image)
      .replaceAll('{links}', links)
      .replaceAll('{comment}', comment);

    const extra = [];
    if (!rawFormat.includes('{links}') && links) extra.push(links);
    if (!rawFormat.includes('{comment}') && comment) extra.push(comment);
    if (extra.length) out = [out, ...extra].filter(Boolean).join('\n\n');

    return out.slice(0, limit);
  }

  const parts = [];
  if (links) {
    parts.push(`📥 𝙁𝙐𝙇𝙇 𝙑𝙄𝘿𝙀𝙊 𝙇𝙄𝙉𝙆 🔽\n\n${esc(links)}`);
  }
  if (comment) {
    parts.push(esc(comment));
  }

  const out = parts.join('\n\n');
  if (stripTags(out).length > limit) {
    return out.slice(0, limit);
  }
  return out;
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
          caption: stripTags(caption).slice(0, CAPTION_LIMIT),
        });
      }
      return await sendPhotoBuffer(img, stripTags(caption).slice(0, CAPTION_LIMIT));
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

async function loadLoopState(totalPosts) {
  const raw = await readFile(LOOP_PATH, 'utf8').catch(() => '{"cursor":0}');
  const state = JSON.parse(raw);
  let cursor = Number(state?.cursor || 0);
  if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;
  if (totalPosts > 0) cursor = cursor % totalPosts;
  return { cursor };
}

async function saveLoopState(cursor) {
  await writeFile(
    LOOP_PATH,
    JSON.stringify({ cursor, updatedAt: new Date().toISOString() }, null, 2) + '\n',
  );
}

function isPriorityNew(p) {
  return (
    p.priority === true ||
    (p.status === 'pending' && Number(p.sentCount || 0) === 0 && p.isNew === true)
  );
}

if (isApplyMode) {
  const payload = JSON.parse(
    await readFile(RESULT_FILE, 'utf8').catch(() => '{"updates":[],"cursor":0}'),
  );
  const updates = Array.isArray(payload) ? payload : payload.updates || [];
  const { queue, posts } = await loadQueue();

  for (const u of updates) {
    const item = posts.find((x) => x.id === u.id);
    if (item) Object.assign(item, u.patch);
  }
  await saveQueue(queue, posts);

  if (!Array.isArray(payload) && typeof payload.cursor === 'number') {
    await saveLoopState(payload.cursor);
  }
  console.log(`Applied ${updates.length} update(s).`);
  process.exit(0);
}

const { queue, posts } = await loadQueue();
const updates = [];

if (!posts.length) {
  console.log('Queue empty.');
  await writeFile(RESULT_FILE, JSON.stringify({ updates: [], cursor: 0 }));
  process.exit(0);
}

for (let i = 0; i < posts.length; i++) {
  if (!posts[i].id) posts[i].id = `p_${Date.now().toString(36)}_${i}`;
}

const { cursor: startCursor } = await loadLoopState(posts.length);
let cursor = startCursor;

const priorityItems = posts.filter((p) => isPriorityNew(p));

const loopOrder = [];
for (let offset = 0; offset < posts.length; offset++) {
  const idx = (startCursor + offset) % posts.length;
  const p = posts[idx];
  if (!isPriorityNew(p)) {
    loopOrder.push({ index: idx, post: p });
  }
}

const batch = [];
for (const p of priorityItems) {
  if (batch.length >= POSTS_PER_RUN) break;
  batch.push({ isPriority: true, index: -1, post: p });
}
for (const entry of loopOrder) {
  if (batch.length >= POSTS_PER_RUN) break;
  batch.push({ isPriority: false, index: entry.index, post: entry.post });
}

let sent = 0;
let lastLoopIndex = null;

for (let i = 0; i < batch.length; i++) {
  const { isPriority, index, post: p } = batch[i];
  try {
    const msg = await sendPost(p);
    const patch = {
      status: 'sent',
      priority: false,
      isNew: false,
      sentCount: Number(p.sentCount || 0) + 1,
      sentAt: new Date().toISOString(),
      messageId: msg?.message_id ?? null,
      error: null,
    };
    Object.assign(p, patch);
    updates.push({ id: p.id, patch });
    sent++;
    if (!isPriority && index >= 0) lastLoopIndex = index;
    console.log(`[${i + 1}/${batch.length}] Sent ${p.id} (${isPriority ? 'NEW' : 'LOOP'})`);
  } catch (e) {
    const patch = {
      status: 'failed',
      failedAt: new Date().toISOString(),
      error: String(e.message || e).slice(0, 300),
    };
    Object.assign(p, patch);
    updates.push({ id: p.id, patch });
    console.error(`[${i + 1}/${batch.length}] Failed ${p.id}: ${patch.error}`);
  }

  if (i < batch.length - 1) await sleep(DELAY_MS);
}

if (lastLoopIndex !== null) {
  cursor = (lastLoopIndex + 1) % posts.length;
} else {
  cursor = startCursor % posts.length;
}

await writeFile(RESULT_FILE, JSON.stringify({ updates, cursor }));
await saveQueue(queue, posts);
await saveLoopState(cursor);

console.log(`Done: ${sent}/${batch.length} sent. Next loop cursor: ${cursor}`);
if (batch.length > 0 && sent === 0) process.exitCode = 1;
