// TG Bulk Poster — sender.mjs (TG Studio + Legacy Comment + 20 posts/hr + Auto-repeat)
// Runs on GitHub Actions (Node 20+, no dependencies).
// Env: BOT_TOKEN, CHAT_ID (GitHub Secrets), QUEUE_PATH (default queue.json)

import { readFile, writeFile } from 'node:fs/promises';

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID;
const QUEUE_PATH = process.env.QUEUE_PATH || 'queue.json';
const POSTS_PER_RUN = 20; // Ek run (ghante) mein max kitni posts bhejni hain
const DELAY_MS = 2500; // Har post ke beech 2.5 second ka gap
const DEFAULT_FOOTER = '<b>Watch All 18+Videos 🍑👇</b>\n\nhttps://www.desivideo.cc.cd';

if (!BOT_TOKEN || !CHAT_ID) {
  console.error('Missing BOT_TOKEN or CHAT_ID secret.');
  process.exit(1);
}

const API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const CAPTION_LIMIT = 1024; // photo / video caption
const TEXT_LIMIT = 4096; // plain message

const VIDEO_RE = /\.(mp4|mov|m4v|webm|mkv)(\?.*)?$/i;
const URL_RE = /https?:\/\/[^\s<>"']+/gi;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- helpers ----------
const esc = (s = '') =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const stripTags = (s = '') =>
  String(s)
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');

export function normUrl(u = '') {
  try {
    const url = new URL(String(u).trim());
    url.hash = '';
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
    [...url.searchParams.keys()].forEach((k) => {
      if (/^(utm_|fbclid|gclid|si$|igshid)/i.test(k)) url.searchParams.delete(k);
    });
    return url.toString().replace(/\/$/, '');
  } catch {
    return String(u).trim().toLowerCase().replace(/\/$/, '');
  }
}

const isDirectVideo = (u) => !!u && VIDEO_RE.test(u);

function primaryLink(p) {
  if (p.link) return p.link.trim();
  if (p.video && !isDirectVideo(p.video)) return p.video.trim();
  if (p.video) return p.video.trim();
  return '';
}

export function buildCaption(p, limit) {
  const link = primaryLink(p);
  const key = link && normUrl(link);
  const seen = new Set([p.video, p.image].filter(Boolean).map(normUrl));

  // TG Studio ka `caption` ya purani posts ka `comment` — dono padhega
  const rawBody = String(p.caption || p.comment || '');
  const hasFooterAlready = /desivideo\.cc\.cd|Watch All 18\+Videos/i.test(rawBody);
  const hasLinkHeader = /FULL VIDEO LINK/i.test(rawBody);

  let body = rawBody
    .replace(/<a\s+href="([^"]+)"[^>]*>(.*?)<\/a>/gi, (m, href, txt) => {
      const k = normUrl(href);
      if (k === key || seen.has(k)) return txt === href ? '' : txt;
      seen.add(k);
      return m;
    })
    .replace(URL_RE, (u) => {
      const k = normUrl(u);
      if (k === key || seen.has(k)) return '';
      seen.add(k);
      return u;
    })
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const title = p.title ? `<b>${esc(p.title.trim())}</b>` : '';
  const linkLine = link && !hasLinkHeader ? `📥 <b>FULL VIDEO LINK 🔽</b>\n\n${esc(link)}` : (link && hasLinkHeader ? esc(link) : '');
  const footer = hasFooterAlready ? '' : DEFAULT_FOOTER;

  const join = (b) => [title, b, linkLine, footer].filter(Boolean).join('\n\n');

  let out = join(body);
  if (stripTags(out).length > limit) {
    const room = limit - stripTags(join('')).length - 4;
    body = esc(stripTags(body).slice(0, Math.max(0, room)).trimEnd()) + '…';
    out = join(body);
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

async function sendPost(p) {
  const base = { chat_id: CHAT_ID };
  const img = p.image?.trim();
  const vid = p.video?.trim();

  if (isDirectVideo(vid)) {
    try {
      return await sendWithFallback(
        'sendVideo',
        { ...base, video: vid, caption: buildCaption(p, CAPTION_LIMIT), supports_streaming: true },
        'caption',
      );
    } catch (e) {
      console.warn('sendVideo failed, falling back:', e.message);
      p = { ...p, link: p.link || vid };
    }
  }

  if (img) {
    try {
      return await sendWithFallback(
        'sendPhoto',
        { ...base, photo: img, caption: buildCaption(p, CAPTION_LIMIT) },
        'caption',
      );
    } catch (e) {
      console.warn('sendPhoto failed, falling back to text:', e.message);
    }
  }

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

if (process.argv.includes('--apply')) {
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

// Auto-repeat (loop): agar koi pending post nahi bachi, to sabko wapas pending kar do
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
