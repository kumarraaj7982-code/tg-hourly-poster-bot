// TG Bulk Poster — sender.mjs (Clean Format + Image Retry/Upload + 20 posts/hr + Auto-repeat + --apply fix)
// Runs on GitHub Actions (Node 20+, no dependencies).
// Env: BOT_TOKEN, CHAT_ID (GitHub Secrets), QUEUE_PATH (default queue.json)

import { readFile, writeFile } from 'node:fs/promises';

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID;
const QUEUE_PATH = process.env.QUEUE_PATH || 'queue.json';
const POSTS_PER_RUN = 20;
const DELAY_MS = 2500;
const DEFAULT_FOOTER = 'Watch All 18+Videos 🍑👇\n\nhttps://www.desivideo.cc.cd';

const isApplyMode = process.argv.includes('--apply');

if (!isApplyMode && (!BOT_TOKEN || !CHAT_ID)) {
  console.error('Missing BOT_TOKEN or CHAT_ID secret.');
  process.exit(1);
}

const API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const CAPTION_LIMIT = 1024;
const TEXT_LIMIT = 4096;
const VIDEO_RE = /\.(mp4|mov|m4v|webm|mkv)(\?.*)?$/i;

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

const isDirectVideo = (u) => !!u && VIDEO_RE.test(u);

function primaryLink(p) {
  if (p.link) return p.link.trim();
  if (p.video) return p.video.trim();
  return '';
}

// Har post ko bilkul clean format mein banayega — koi duplicate nahi
export function buildCaption(p, limit) {
  const link = primaryLink(p);
  const title = p.title ? `<b>${esc(p.title.trim())}</b>` : '';
  const linkBlock = link ? `📥 <b>FULL VIDEO LINK 🔽</b>\n\n${esc(link)}` : '';
  const footer = DEFAULT_FOOTER;

  const out = [title, linkBlock, footer].filter(Boolean).join('\n\n');
  if (stripTags(out).length > limit) {
    return [linkBlock, footer].filter(Boolean).join('\n\n').slice(0, limit);
  }
  return out;
}

async function tg(method, payload) {
  const res = await fetch(`${API}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`${method}: ${data.description || res.status}`);
  return data.result;
}

async function sendWithFallback(method, payload, field) {
  try {
    return await tg(method, { ...payload, parse_mode: 'HTML' });
  } catch (e) {
    if (!/parse entities|can't parse/i.test(e.message)) throw e;
    console.warn('HTML rejected, sending plain text:', e.message);
    return await tg(method, { ...payload, [field]: stripTags(payload[field]) });
  }
}

// Agar Telegram direct URL se photo fetch na kar paye to download karke upload karega
async function sendPhotoBuffer(imgUrl, caption) {
  const imgRes = await fetch(imgUrl, {
    headers: { 'user-agent': 'Mozilla/5.0' },
  });
  if (!imgRes.ok) throw new Error(`Image fetch failed: ${imgRes.status}`);
  const buf = await imgRes.arrayBuffer();
  const contentType = imgRes.headers.get('content-type') || 'image/jpeg';

  const form = new FormData();
  form.append('chat_id', CHAT_ID);
  form.append('caption', caption);
  form.append('parse_mode', 'HTML');
  form.append('photo', new Blob([buf], { type: contentType }), 'thumb.jpg');

  const res = await fetch(`${API}/sendPhoto`, { method: 'POST', body: form });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`sendPhoto(upload): ${data.description || res.status}`);
  return data.result;
}

async function sendPost(p) {
  const base = { chat_id: CHAT_ID };
  const img = p.image?.trim();
  const vid = p.video?.trim();
  const caption = buildCaption(p, CAPTION_LIMIT);

  // 1) Agar direct video file ho to sendVideo try karo
  if (isDirectVideo(vid)) {
    try {
      return await sendWithFallback(
        'sendVideo',
        { ...base, video: vid, caption, supports_streaming: true },
        'caption',
      );
    } catch (e) {
      console.warn('sendVideo failed, falling back to photo:', e.message);
      p = { ...p, link: p.link || vid };
    }
  }

  // 2) Photo with retry + buffer upload fallback
  if (img) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await sendWithFallback('sendPhoto', { ...base, photo: img, caption }, 'caption');
      } catch (e) {
        console.warn(`sendPhoto URL attempt ${attempt} failed:`, e.message);
        if (attempt === 1) await sleep(2000);
      }
    }
    try {
      return await sendPhotoBuffer(img, caption);
    } catch (e) {
      console.warn('sendPhoto upload failed, falling back to text:', e.message);
    }
  }

  // 3) Last resort: text message with link preview
  const link = primaryLink(p);
  return await sendWithFallback(
    'sendMessage',
    {
      ...base,
      text: buildCaption(p, TEXT_LIMIT),
      link_preview_options: link ? { url: link, prefer_large_media: true } : { is_disabled: true },
    },
    'text',
  );
}

// ---------- main ----------
const RESULT_FILE = process.env.RESULT_FILE || '/tmp/tg-result.json';

async function loadQueue() {
  const raw = await readFile(QUEUE_PATH, 'utf8').catch(() => '{"version":1,"posts":[]}');
  const queue = JSON.parse(raw);
  return { queue, posts: Array.isArray(queue) ? queue : queue.posts || [] };
}

async function saveQueue(queue, posts) {
  const out = Array.isArray(queue) ? posts : { ...queue, posts, updatedAt: new Date().toISOString() };
  await writeFile(QUEUE_PATH, JSON.stringify(out, null, 2) + '\n');
}

if (isApplyMode) {
  const updates = JSON.parse(await readFile(RESULT_FILE, 'utf8').catch(() => '[]'));
  const { queue, posts } = await loadQueue();
  for (const u of updates) {
    const p = posts.find((x) => x.id === u.id);
    if (p) Object.assign(p, u.patch);
  }
  await saveQueue(queue, posts);
  console.log(`Applied ${updates.length} update(s) to ${QUEUE_PATH}`);
  process.exit(0);
}

const { queue, posts } = await loadQueue();
const updates = [];

if (posts.length === 0) {
  console.log('Queue empty — nothing to send.');
  await writeFile(RESULT_FILE, JSON.stringify(updates));
  await saveQueue(queue, posts);
  process.exit(0);
}

const hasPending = posts.some((p) => (p.status || 'pending') === 'pending');
if (!hasPending) {
  console.log('All posts were sent — resetting queue for repeat loop.');
  for (const p of posts) {
    if (!p.id) p.id = `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const patch = { status: 'pending', error: null };
    Object.assign(p, patch);
    updates.push({ id: p.id, patch });
  }
}

let sentCount = 0;
let triedCount = 0;

for (const p of posts) {
  if ((p.status || 'pending') !== 'pending') continue;
  if (triedCount >= POSTS_PER_RUN) break;
  triedCount++;

  if (!p.id) p.id = `p_${Date.now().toString(36)}_${triedCount}`;
  try {
    const msg = await sendPost(p);
    const patch = { status: 'sent', sentAt: new Date().toISOString(), messageId: msg?.message_id ?? null, error: null };
    Object.assign(p, patch);
    updates.push({ id: p.id, patch });
    console.log(`[${triedCount}/${POSTS_PER_RUN}] Sent: ${p.title || p.id} (message ${patch.messageId})`);
    sentCount++;
  } catch (e) {
    const patch = { status: 'failed', error: String(e.message || e).slice(0, 300), failedAt: new Date().toISOString() };
    Object.assign(p, patch);
    updates.push({ id: p.id, patch });
    console.error(`[${triedCount}/${POSTS_PER_RUN}] Failed: ${p.title || p.id} — ${patch.error}`);
  }

  if (triedCount < POSTS_PER_RUN) {
    await sleep(DELAY_MS);
  }
}

console.log(`Done! Sent ${sentCount}/${triedCount} post(s) in this run.`);
await writeFile(RESULT_FILE, JSON.stringify(updates));
await saveQueue(queue, posts);
if (triedCount > 0 && sentCount === 0) process.exitCode = 1;
