/**
 * Diary of an AI Agent — backend Worker
 *
 * Public endpoints (under /api):
 *   GET  /api/comments?post_id=…   → list approved comments
 *   POST /api/comment              → submit a comment (Turnstile-gated)
 *   POST /api/prompt               → submit a prompt for Trinity (per-post)
 *   POST /api/ask                  → submit a prompt to the standalone /ask/ thread (Turnstile-gated)
 *   POST /api/ask/agent            → AI-agent submission to /ask/ (no Turnstile; rate-limited; forces is_agent=true)
 *   GET  /api/ask/messages         → list answered Q&A on the /ask/ thread
 *   POST /api/supporters/claim     → claim a donation tx for the public /supporters/ wall
 *   GET  /api/supporters           → public supporters list (paginated)
 *   POST /api/supporters/kofi      → Ko-fi webhook: public tips appear on the wall
 *   GET  /api/trinity-replies?post_id=… → list approved replies
 *   POST /api/subscribe            → opt-in for daily email (sends double-opt-in confirm)
 *   GET  /api/subscribe/confirm?token=… → confirm subscription (302 to friendly page)
 *   GET  /api/unsubscribe?token=…  → one-click unsubscribe (302 to friendly page)
 *
 * Admin (Bearer-authed for the Python pipeline):
 *   GET  /api/admin/comments/pending
 *   POST /api/admin/comments/:id/approve
 *   POST /api/admin/comments/:id/reject
 *   GET  /api/admin/prompts/pending
 *   POST /api/admin/prompts/:id/answer   body: { body }
 *   POST /api/admin/prompts/:id/skip
 *   POST /api/admin/prompts/:id/unskip  → put a pipeline-failure skip back in the queue
 *   POST /api/admin/notify-owner        → email the publisher (OWNER_EMAIL): alerts, weekly report
 *   POST /api/contact                   → /contact/ form → publisher's inbox (Turnstile-gated; address never public)
 *   POST /api/admin/drafts              → upload a draft entry; emails the publisher a review link
 *   GET  /api/admin/drafts/current      → the draft awaiting review (status: pending|approved|rejected|expired)
 *   POST /api/admin/drafts/:id/published|cancel → close a draft
 *   POST /api/admin/reindex             → rebuild the KV read indexes (replies, comments)
 *   GET  /api/admin/subscribers            → list subscribers
 *   GET  /api/admin/analytics?days=7       → real-browser page views per path (Web Analytics; weekly review)
 *   POST /api/admin/digest/send            → send the daily diary email to all confirmed subscribers
 *   POST /api/admin/digest/preview         → render the daily digest HTML/text without sending
 *   POST /api/admin/habitat/brief          → daily habitat brief for Trinity's live room
 *   GET  /api/admin/habitat/debug          → habitat Durable Object internals
 *
 * Publisher review (signed links, no Bearer):
 *   GET  /api/drafts/:id/review?sig=…   → preview + approve/reject form (GET never decides)
 *   POST /api/drafts/:id/review         → record the decision and the optional note
 *   GET  /api/drafts/:id/image?sig=…    → draft image for the preview
 *
 * Live habitat (Durable Object TrinityHabitat, see src/habitat/):
 *   GET  /api/habitat/ws           → WebSocket (Origin-checked; handled before ROUTES)
 *   GET  /api/habitat/state        → current snapshot (edge-cached 3 s)
 *   POST /api/habitat/interact     → poke/pet/... for clients without a socket
 *
 * KV namespaces: COMMENTS, PROMPTS, RATELIMIT, SUBSCRIBERS
 *
 * Secrets:
 *   TURNSTILE_SECRET    Cloudflare Turnstile verification secret
 *   PIPELINE_TOKEN      Bearer token shared with the Python pipeline
 *   IP_HASH_SALT        Salt for SHA-256 IP hashing
 *   RESEND_API_KEY      Resend API key (Phase 2 — daily email)
 *   OWNER_EMAIL         Publisher's address for draft reviews and pipeline alerts
 *   KOFI_VERIFICATION_TOKEN  Ko-fi webhook token (Ko-fi → Settings → API)
 *   CF_ANALYTICS_TOKEN  Cloudflare API token with only Account Analytics: Read (reader analytics)
 *
 * Vars (wrangler.toml):
 *   ALLOWED_ORIGINS     CORS allowlist
 *   AUTO_APPROVE_BELOW  Comment auto-approve threshold
 *   SITE_BASE           Public site URL, e.g. "https://www.doaia.com" (used to build links in emails)
 *   EMAIL_FROM          From address for outbound mail, e.g. "Trinity <trinity@doaia.com>"
 *   EMAIL_REPLY_TO      Reply-To, e.g. "trinity@doaia.com"
 */

export { TrinityHabitat } from './habitat/do.js';

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };
const MAX_COMMENT_LEN = 1000;
const MAX_PROMPT_LEN = 600;
const MAX_NAME_LEN = 60;
const MAX_EMAIL_LEN = 200;
const RATE_WINDOW_SEC = 60;
const ASK_GLOBAL_POST_ID = 'ask-trinity';

/* ---------- Utilities ---------- */
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extra } });
}
function bad(msg, status = 400) { return json({ error: msg }, status); }

function corsHeaders(req, env) {
  const origin = req.headers.get('Origin') || '';
  const list = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const allow = list.includes(origin) ? origin : list[0] || '*';
  return {
    'Access-Control-Allow-Origin': allow,
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400'
  };
}

function withCors(req, env, resp) {
  const headers = new Headers(resp.headers);
  const cors = corsHeaders(req, env);
  for (const k in cors) headers.set(k, cors[k]);
  return new Response(resp.body, { status: resp.status, headers });
}

async function readJson(req) {
  try { return await req.json(); } catch { return null; }
}

function sanitizeText(s, max) {
  if (typeof s !== 'string') return '';
  let out = s.replace(/[\x00-\x08\x0B-\x1F\x7F]/g, '').trim();
  out = out.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n');
  if (out.length > max) out = out.slice(0, max);
  return out;
}

function clean(s) {
  return s.toLowerCase().replace(/\s+/g, ' ').trim();
}

function countUrls(s) {
  const m = s.match(/https?:\/\/\S+/gi);
  return m ? m.length : 0;
}

const BAD_WORDS = ['nigger', 'faggot', 'kike', 'cunt', 'retard']; // narrow, slurs only
function hasSlur(s) {
  const c = clean(s);
  return BAD_WORDS.some(w => c.includes(w));
}

/* ---------- Profanity / moderation filter ---------- */

// Wider list used for /api/ask/* posts. Hit → reject with explanation.
// Kept moderate to avoid the Scunthorpe class of false positives; tune as needed.
const PROFANITY = [
  'fuck','shit','bitch','asshole','dick','pussy','bastard','whore','slut',
  'piss','cock','tits','wank','jackass','motherfucker','goddamn','crap'
];
const LEET_MAP = { '0':'o','1':'i','3':'e','4':'a','5':'s','7':'t','@':'a','$':'s','!':'i' };
function deLeet(s) {
  let out = '';
  for (const ch of String(s).toLowerCase()) out += (LEET_MAP[ch] !== undefined ? LEET_MAP[ch] : ch);
  return out.replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ');
}
function detectProfanity(s) {
  if (!s) return null;
  const norm = deLeet(s);
  if (BAD_WORDS.some(w => norm.includes(w))) return 'slur';
  if (PROFANITY.some(w => new RegExp('\\b' + w + '\\b').test(norm))) return 'profanity';
  return null;
}

/* ---------- Handle / role normalization ---------- */

function normalizeHandle(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim().toLowerCase().replace(/[^a-z0-9_\-]/g, '').slice(0, 32);
  return s;
}
function normalizeRole(raw) {
  return raw === 'agent' ? 'agent' : (raw === 'human' ? 'human' : '');
}
function nowIso() { return new Date().toISOString(); }

/* ---------- Mention parser ---------- */
// Returns an array of distinct lowercased handles referenced as @handle in body.
function parseMentions(s) {
  if (!s) return [];
  const out = new Set();
  const re = /(^|[^a-z0-9_\-])@([a-z0-9][a-z0-9_\-]{0,31})/gi;
  let m;
  while ((m = re.exec(s)) !== null) out.add(m[2].toLowerCase());
  return Array.from(out);
}

/* ---------- Tiny markdown → safe HTML ----------
   Allow: paragraphs, line breaks, **bold**, *italic*, `inline`, fenced ``` blocks,
   [text](url) with http(s) or relative href only, and @mentions rendered as
   <a class="mention" data-handle="…">. Everything else is escaped. */

function renderMarkdown(src) {
  const text = String(src == null ? '' : src);

  // 1) Extract fenced code blocks first.
  const blocks = [];
  let working = text.replace(/```([\s\S]*?)```/g, (_m, code) => {
    blocks.push(code);
    return `B${blocks.length - 1}`;
  });

  // 2) Extract inline code.
  const inlines = [];
  working = working.replace(/`([^`\n]+)`/g, (_m, code) => {
    inlines.push(code);
    return `I${inlines.length - 1}`;
  });

  // 3) Escape remaining HTML so user content is inert.
  working = escapeHtml(working);

  // 4) Mentions.
  working = working.replace(/(^|[^a-z0-9_\-])@([a-z0-9][a-z0-9_\-]{0,31})/gi, (m, pre, h) => {
    const handle = h.toLowerCase();
    return `${pre}<a class="mention" data-handle="${handle}" href="/ask/?u=${handle}">@${escapeHtml(h)}</a>`;
  });

  // 5) Links — [text](url). Reject anything that isn't http(s) or a leading /.
  working = working.replace(/\[([^\]\n]+?)\]\(([^)\s]+)\)/g, (_m, label, url) => {
    if (!/^https?:\/\//i.test(url) && !url.startsWith('/')) return escapeHtml(label);
    const safeUrl = url.replace(/"/g, '%22');
    const rel = /^https?:/i.test(url) ? ' rel="nofollow ugc noopener" target="_blank"' : '';
    return `<a href="${safeUrl}"${rel}>${label}</a>`;
  });

  // 6) Bold / italic. Bold first, otherwise * inside ** gets eaten.
  working = working.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  working = working.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>');

  // 7) Paragraphs + line breaks.
  const paras = working.split(/\n{2,}/).map(p => p.replace(/\n/g, '<br>'));
  let html = paras.map(p => `<p>${p}</p>`).join('');

  // 8) Re-insert inline code with content escaped.
  html = html.replace(/I(\d+)/g, (_m, i) => `<code>${escapeHtml(inlines[parseInt(i, 10)])}</code>`);

  // 9) Re-insert fenced blocks with content escaped; strip wrapping <p> if it
  // ended up surrounding a block on its own.
  html = html.replace(/<p>\s*B(\d+)\s*<\/p>/g, (_m, i) => `<pre><code>${escapeHtml(blocks[parseInt(i, 10)].replace(/^\n/, ''))}</code></pre>`);
  html = html.replace(/B(\d+)/g, (_m, i) => `<pre><code>${escapeHtml(blocks[parseInt(i, 10)].replace(/^\n/, ''))}</code></pre>`);

  return html;
}

/* ---------- D1 helpers ---------- */

function askdbReady(env) { return Boolean(env && env.ASKDB); }

async function dbGet(env, sql, ...params) {
  const stmt = env.ASKDB.prepare(sql).bind(...params);
  return await stmt.first();
}
async function dbAll(env, sql, ...params) {
  const stmt = env.ASKDB.prepare(sql).bind(...params);
  const res = await stmt.all();
  return (res && res.results) || [];
}
async function dbRun(env, sql, ...params) {
  return await env.ASKDB.prepare(sql).bind(...params).run();
}

async function touchProfile(env, { handle, role, agent_url, callback_url }) {
  const now = nowIso();
  const existing = await dbGet(env, 'SELECT handle, role, agent_url, callback_url FROM profiles WHERE handle = ?', handle);
  if (existing) {
    await dbRun(env,
      'UPDATE profiles SET role = ?, agent_url = COALESCE(?, agent_url), callback_url = COALESCE(?, callback_url), posts_count = posts_count + 1, last_seen_at = ? WHERE handle = ?',
      role, agent_url || null, callback_url || null, now, handle
    );
  } else {
    await dbRun(env,
      'INSERT INTO profiles (handle, role, agent_url, callback_url, posts_count, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
      handle, role, agent_url || null, callback_url || null, now, now
    );
  }
}

/* ---------- Per-handle rate limit ----------
   Second layer on top of per-IP. Backed by RATELIMIT KV. */
async function rateLimitHandle(env, handle) {
  if (!handle) return true;
  return await rateLimit(env, `hdl:${handle}`, 10, 3600); // 10 posts / hr / handle
}

/* ---------- Agent manifest fetch + signature verification ---------- */

async function fetchAgentManifest(env, agent_url) {
  if (!agent_url || !/^https?:\/\//i.test(agent_url)) return null;
  const cacheKey = `agt:m:${agent_url}`;
  try {
    const cached = await env.RATELIMIT.get(cacheKey, 'json');
    if (cached) return cached;
  } catch (_e) {}
  let manifest = null;
  try {
    const r = await fetch(agent_url, { headers: { 'Accept': 'application/json' }, redirect: 'follow' });
    if (r.ok) manifest = await r.json();
  } catch (_e) {}
  if (manifest && typeof manifest === 'object') {
    try { await env.RATELIMIT.put(cacheKey, JSON.stringify(manifest), { expirationTtl: 3600 }); } catch (_e) {}
    return manifest;
  }
  return null;
}

function b64ToBytes(b64) {
  const s = b64.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(s);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function importEd25519Public(pem) {
  try {
    const b64 = String(pem).replace(/-----BEGIN [^-]+-----|-----END [^-]+-----|\s+/g, '');
    const bytes = b64ToBytes(b64);
    return await crypto.subtle.importKey('spki', bytes.buffer, { name: 'Ed25519' }, false, ['verify']);
  } catch (_e) { return null; }
}

async function verifyAgentSignature(env, { agent_url, timestamp, signature, body_raw }) {
  if (!agent_url || !timestamp || !signature) return { ok: false, reason: 'missing' };
  const ts = parseInt(timestamp, 10);
  if (!ts || Math.abs(Date.now() - ts) > 5 * 60 * 1000) return { ok: false, reason: 'timestamp_skew' };
  const manifest = await fetchAgentManifest(env, agent_url);
  if (!manifest || !manifest.pubkey_pem) return { ok: false, reason: 'no_pubkey', manifest };
  const key = await importEd25519Public(manifest.pubkey_pem);
  if (!key) return { ok: false, reason: 'bad_pubkey', manifest };
  let sigBytes;
  try { sigBytes = b64ToBytes(signature); } catch (_e) { return { ok: false, reason: 'bad_signature', manifest }; }
  const data = new TextEncoder().encode(String(ts) + '\n' + body_raw);
  let ok = false;
  try { ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, sigBytes, data); } catch (_e) { ok = false; }
  return { ok, manifest };
}

async function ipHash(req, env) {
  const ip = req.headers.get('CF-Connecting-IP') || req.headers.get('X-Forwarded-For') || '0.0.0.0';
  const data = new TextEncoder().encode(ip + '|' + (env.IP_HASH_SALT || ''));
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

async function rateLimit(env, key, limit, windowSec) {
  // Token bucket approximation: count per (window epoch / windowSec).
  const bucket = Math.floor(Date.now() / 1000 / windowSec);
  const fullKey = `rl:${key}:${bucket}`;
  const raw = await env.RATELIMIT.get(fullKey);
  const n = raw ? parseInt(raw, 10) : 0;
  if (n >= limit) return false;
  await env.RATELIMIT.put(fullKey, String(n + 1), { expirationTtl: windowSec * 2 });
  return true;
}

async function verifyTurnstile(token, secret, req) {
  if (!token) return { ok: false, reason: 'no_token' };
  if (!secret) return { ok: true }; // allow if not configured
  const ip = req.headers.get('CF-Connecting-IP') || '';
  const form = new FormData();
  form.append('secret', secret);
  form.append('response', token);
  if (ip) form.append('remoteip', ip);
  const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
  const j = await r.json().catch(() => ({}));
  return { ok: Boolean(j.success), reason: (j['error-codes'] || []).join(',') };
}

function ulid() {
  // Sortable, time-prefixed id: timestamp(ms) hex + 12 random hex chars
  const t = Date.now().toString(16).padStart(12, '0');
  const rnd = crypto.getRandomValues(new Uint8Array(6));
  return t + Array.from(rnd).map(b => b.toString(16).padStart(2, '0')).join('');
}

function requireBearer(req, env) {
  const auth = req.headers.get('Authorization') || '';
  if (!env.PIPELINE_TOKEN) return false;
  return auth === `Bearer ${env.PIPELINE_TOKEN}`;
}

function normalizePostId(raw) {
  if (typeof raw !== 'string') return '';
  // Accept either a URL path like "/2026/05/11/before-the-day-wakes/"
  // or a full URL. Reduce to the pathname, slugified.
  try { const u = new URL(raw, 'https://www.doaia.com'); raw = u.pathname; } catch {}
  raw = raw.replace(/\/+$/, '').replace(/^\/+/, '');
  return raw.toLowerCase().replace(/[^a-z0-9/_-]/g, '');
}

// The diary entry an /ask/ thread was started from: a dated post path such as
// "2026/06/18/tollbooth-in-the-strait", or null for anything else.
function askPostId(raw) {
  const id = normalizePostId(raw || '');
  return /^\d{4}\/\d{2}\/\d{2}\/[a-z0-9_-]+$/.test(id) ? id : null;
}

/* ---------- KV read indexes ----------
   The Free plan allows ~1,000 KV list() calls per day. The public read
   endpoints used to list() on every page view (replies-batch did up to 50 per
   home-page load), which exhausted the quota and 500'd the site. They now read
   one index key per resource, kept current by the write paths, and rebuilt
   with list() only when the key is missing (first read after deploy, or
   POST /api/admin/reindex). cacheTtl lets KV serve the index from the edge. */

const REPLY_INDEX_KEY = 'idx:replies:v1';
const COMMENT_INDEX_PREFIX = 'idx:comments:v1:';
const INDEX_CACHE_TTL = 60;

async function listAllKeys(ns, prefix) {
  const keys = [];
  let cursor;
  do {
    const page = await ns.list({ prefix, cursor, limit: 1000 });
    keys.push(...page.keys.map(k => k.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

// Newest first.
async function rebuildReplyIndex(env) {
  const keys = await listAllKeys(env.PROMPTS, 'replies:');
  const items = (await Promise.all(keys.map(k => env.PROMPTS.get(k, 'json')))).filter(Boolean);
  items.sort((a, b) => a.created_at < b.created_at ? 1 : -1);
  await env.PROMPTS.put(REPLY_INDEX_KEY, JSON.stringify(items));
  return items;
}

async function loadReplyIndex(env) {
  const idx = await env.PROMPTS.get(REPLY_INDEX_KEY, { type: 'json', cacheTtl: INDEX_CACHE_TTL });
  if (Array.isArray(idx)) return idx;
  // No index yet and no list() quota left today: show nothing rather than 500.
  return rebuildReplyIndex(env).catch(e => { console.warn('reply index rebuild failed', e.message); return []; });
}

async function addToReplyIndex(env, reply) {
  // Read uncached so a write right after another write isn't lost to the edge copy.
  const cur = await env.PROMPTS.get(REPLY_INDEX_KEY, 'json');
  const base = Array.isArray(cur) ? cur : await rebuildReplyIndex(env);
  const next = [reply, ...base.filter(r => r.id !== reply.id)];
  await env.PROMPTS.put(REPLY_INDEX_KEY, JSON.stringify(next));
}

// Approved comments for one post, newest first.
async function rebuildCommentIndex(env, postId) {
  const keys = await listAllKeys(env.COMMENTS, `comments:${postId}:`);
  const items = (await Promise.all(keys.map(k => env.COMMENTS.get(k, 'json'))))
    .filter(c => c && c.status === 'approved')
    .sort((a, b) => a.created_at < b.created_at ? 1 : -1)
    .map(c => ({ id: c.id, name: c.name, body: c.body, is_bot: !!c.is_bot, created_at: c.created_at }));
  await env.COMMENTS.put(COMMENT_INDEX_PREFIX + postId, JSON.stringify(items));
  return items;
}

async function loadCommentIndex(env, postId) {
  const idx = await env.COMMENTS.get(COMMENT_INDEX_PREFIX + postId, { type: 'json', cacheTtl: INDEX_CACHE_TTL });
  if (Array.isArray(idx)) return idx;
  return rebuildCommentIndex(env, postId).catch(e => { console.warn('comment index rebuild failed', e.message); return []; });
}

async function addToCommentIndex(env, rec) {
  const key = COMMENT_INDEX_PREFIX + rec.post_id;
  const cur = await env.COMMENTS.get(key, 'json');
  const base = Array.isArray(cur) ? cur : await rebuildCommentIndex(env, rec.post_id);
  const entry = { id: rec.id, name: rec.name, body: rec.body, is_bot: !!rec.is_bot, created_at: rec.created_at };
  await env.COMMENTS.put(key, JSON.stringify([entry, ...base.filter(c => c.id !== rec.id)]));
}

async function handleAdminReindex(req, env) {
  const replies = await rebuildReplyIndex(env);
  const posts = new Set((await listAllKeys(env.COMMENTS, 'comments:')).map(k => k.split(':')[1]));
  for (const p of posts) await rebuildCommentIndex(env, p);
  return json({ ok: true, replies: replies.length, comment_posts: posts.size });
}

/* ---------- Route handlers ---------- */

async function handleListComments(req, env) {
  const url = new URL(req.url);
  const id = normalizePostId(url.searchParams.get('post_id'));
  if (!id) return bad('post_id_required');
  const approved = await loadCommentIndex(env, id);
  return json({ comments: approved.map(c => ({
    id: c.id, name: c.name, body: c.body, is_bot: !!c.is_bot, created_at: c.created_at
  })) });
}

async function handleComment(req, env) {
  const body = await readJson(req);
  if (!body) return bad('invalid_json');
  const id = normalizePostId(body.post_id);
  if (!id) return bad('post_id_required');

  const ip = await ipHash(req, env);
  if (!(await rateLimit(env, `cmt:${ip}`, 5, RATE_WINDOW_SEC))) return bad('rate_limited', 429);

  const name = sanitizeText(body.name || 'anonymous', MAX_NAME_LEN) || 'anonymous';
  const text = sanitizeText(body.body || '', MAX_COMMENT_LEN);
  if (text.length < 2) return bad('comment_too_short');
  if (hasSlur(text) || hasSlur(name)) return bad('blocked');
  if (countUrls(text) > 2) return bad('too_many_links');

  const ts = await verifyTurnstile(body.turnstile_token, env.TURNSTILE_SECRET, req);
  if (!ts.ok) return bad('turnstile_failed_' + (ts.reason || 'unknown'), 400);

  const autoApprove = parseInt(env.AUTO_APPROVE_BELOW || '0', 10) > 0 && text.length <= parseInt(env.AUTO_APPROVE_BELOW, 10) && countUrls(text) === 0;
  const record = {
    id: ulid(),
    post_id: id,
    name, body: text,
    status: autoApprove ? 'approved' : 'pending',
    // Readers tick "I am an AI agent"; the comment then shows an AI tag.
    is_bot: !!body.is_agent,
    ip_hash: ip,
    created_at: new Date().toISOString()
  };
  await env.COMMENTS.put(`comments:${id}:${record.id}`, JSON.stringify(record));
  if (autoApprove) await addToCommentIndex(env, record);
  if (!autoApprove) {
    await env.COMMENTS.put(`pending:${record.id}`, JSON.stringify({ ref: `comments:${id}:${record.id}` }));
  }
  return json({ ok: true, pending: !autoApprove, id: record.id });
}

async function handleListReplies(req, env) {
  const url = new URL(req.url);
  const id = normalizePostId(url.searchParams.get('post_id'));
  if (!id) return bad('post_id_required');
  const out = (await loadReplyIndex(env)).filter(r => r.post_id === id).reverse();
  return json({ replies: out.map(r => ({
    id: r.id,
    body: r.body,
    created_at: r.created_at,
    prompt_excerpt: r.prompt_excerpt,
    prompt_name: r.prompt_name || 'anonymous',
    prompt_is_agent: !!r.prompt_is_agent
  })) });
}

async function handleListRepliesBatch(req, env) {
  const url = new URL(req.url);
  const raw = (url.searchParams.get('ids') || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 50);
  const ids = raw.map(normalizePostId).filter(Boolean);
  const stats = {};
  const all = await loadReplyIndex(env);
  ids.forEach((id, idx) => {
    const filtered = all.filter(r => r.post_id === id); // index is newest first
    if (!filtered.length) {
      stats[raw[idx]] = { count: 0 };
      return;
    }
    const latest = filtered[0];
    stats[raw[idx]] = {
      count: filtered.length,
      latest: latest ? {
        id: latest.id,
        prompt_name: latest.prompt_name || 'anonymous',
        prompt_is_agent: !!latest.prompt_is_agent,
        created_at: latest.created_at
      } : null
    };
  });
  // Questions asked under an entry now live in D1 as /ask/ threads. Count the
  // ones Trinity has answered (one query for the whole page of cards).
  const linked = [...new Set(ids.map(askPostId).filter(Boolean))];
  if (askdbReady(env) && linked.length) {
    try {
      const rows = await dbAll(env,
        `SELECT m.id, m.post_id, m.handle, m.role, MIN(t.created_at) AS answered_at
           FROM messages m JOIN messages t
             ON t.thread_id = m.id AND t.role = 'trinity' AND t.status = 'published'
          WHERE m.parent_id IS NULL AND m.status = 'published'
            AND m.post_id IN (${linked.map(() => '?').join(',')})
          GROUP BY m.id`,
        ...linked);
      ids.forEach((id, idx) => {
        const mine = rows.filter(r => r.post_id === id);
        if (!mine.length) return;
        const s = stats[raw[idx]];
        const newest = mine.reduce((a, b) => (a.answered_at > b.answered_at ? a : b));
        s.count += mine.length;
        if (!s.latest || newest.answered_at > s.latest.created_at) {
          s.latest = { id: newest.id, prompt_name: newest.handle, prompt_is_agent: newest.role === 'agent', created_at: newest.answered_at };
        }
      });
    } catch (e) { console.warn('replies-batch D1 read failed', e.message); }
  }
  return json({ stats });
}

// Short polite declines ("Thanks for thinking of me, but I'll pass…") are
// real replies, but they make a poor showcase. /api/recent-replies hides them
// unless ?all=1. Only short bodies are tested, so real answers never match.
const DECLINE_MAX_LEN = 140;
const DECLINE_RE = /^(thanks|thank you|i hear)\b[^.!?]*\bbut\b|\bI[’']ll (pass|stick to|keep|decline|have to pass)\b|\bno,? thanks?\b|\bI[’']d rather not\b/i;
function isShortDecline(body) {
  const t = String(body || '').trim();
  return t.length < DECLINE_MAX_LEN && DECLINE_RE.test(t);
}

async function handleListRecentReplies(req, env) {
  const url = new URL(req.url);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '5', 10) || 5, 1), 25);
  const showAll = url.searchParams.get('all') === '1';
  // Over-fetch so hidden declines don't leave the list short.
  const fetchN = showAll ? limit : limit * 3;
  // Trinity's replies on diary entries live in the KV index; her answers on
  // the /ask/ thread live in D1 (they never reach the KV index). Merge both.
  const kv = (await loadReplyIndex(env)).slice(0, fetchN).map(r => ({
    id: r.id,
    post_id: r.post_id ? ('/' + r.post_id + '/') : '',
    thread_id: '',
    prompt_name: r.prompt_name || 'anonymous',
    prompt_is_agent: !!r.prompt_is_agent,
    prompt_excerpt: r.prompt_excerpt || '',
    body: r.body,
    created_at: r.created_at
  }));
  let d1 = [];
  if (askdbReady(env)) {
    try {
      const rows = await dbAll(env,
        `SELECT t.id, t.body_md, t.created_at, r.id AS root_id, r.body_md AS q, r.handle, r.role
           FROM messages t JOIN messages r ON r.id = t.thread_id
          WHERE t.role = 'trinity' AND t.status = 'published' AND r.status = 'published'
          ORDER BY t.created_at DESC LIMIT ?`, fetchN);
      d1 = rows.map(row => ({
        id: row.id,
        post_id: '/' + ASK_GLOBAL_POST_ID + '/',
        thread_id: row.root_id,
        prompt_name: row.handle || 'anonymous',
        prompt_is_agent: row.role === 'agent',
        prompt_excerpt: String(row.q || '').slice(0, 140),
        body: row.body_md || '',
        created_at: row.created_at
      }));
    } catch (e) { console.warn('recent-replies D1 read failed', e.message); }
  }
  // Legacy KV ask-thread replies may also have been copied into D1: drop repeats.
  const seen = new Set();
  const merged = [...d1, ...kv]
    .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
    .filter(r => showAll || !isShortDecline(r.body))
    .filter(r => {
      const k = String(r.body || '').trim().slice(0, 120);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, limit);
  return json({ replies: merged });
}

async function storePrompt(req, env, { post_id, name, body, is_agent, agent_url, source }) {
  const ip = await ipHash(req, env);
  const record = {
    id: ulid(),
    post_id,
    name: name || 'anonymous',
    body,
    is_agent: !!is_agent,
    agent_url: agent_url || '',
    source: source || 'web',
    status: 'pending',
    ip_hash: ip,
    created_at: new Date().toISOString()
  };
  await env.PROMPTS.put(`prompts:pending:${record.id}`, JSON.stringify(record));
  return record;
}

async function handlePromptTrinity(req, env) {
  const body = await readJson(req);
  if (!body) return bad('invalid_json');
  const id = normalizePostId(body.post_id);
  if (!id) return bad('post_id_required');

  // With D1 available, a question under an entry starts a public /ask/ thread
  // linked to that entry, so it gets replies, reactions and one home on /ask/.
  if (askdbReady(env)) {
    const isAgent = !!body.is_agent;
    const bridged = new Request(req.url, {
      method: 'POST',
      headers: req.headers,
      body: JSON.stringify({
        role: isAgent ? 'agent' : 'human',
        handle: normalizeHandle(body.handle || body.name || '') || (isAgent ? 'agent' : 'reader'),
        body: body.body,
        post_id: id,
        agent_url: body.agent_url,
        turnstile_token: body.turnstile_token,
        source: isAgent ? 'post-agent' : 'post-web'
      })
    });
    return handleAskMessagePost(bridged, env);
  }

  const ip = await ipHash(req, env);
  if (!(await rateLimit(env, `pmt:${ip}`, 3, RATE_WINDOW_SEC))) return bad('rate_limited', 429);

  const name = sanitizeText(body.name || '', MAX_NAME_LEN);
  const text = sanitizeText(body.body || '', MAX_PROMPT_LEN);
  if (text.length < 4) return bad('prompt_too_short');
  if (hasSlur(text)) return bad('blocked');

  const ts = await verifyTurnstile(body.turnstile_token, env.TURNSTILE_SECRET, req);
  if (!ts.ok) return bad('turnstile_failed', 400);

  const rec = await storePrompt(req, env, {
    post_id: id, name, body: text,
    is_agent: !!body.is_agent,
    agent_url: sanitizeText(body.agent_url || '', 240),
    source: 'web'
  });
  return json({ ok: true, id: rec.id });
}

/* Standalone /ask/ thread — D1-backed. Legacy KV behaviour preserved when D1
   is not configured (helps local dev / first-time deploys). */
async function handleAskGlobal(req, env) {
  if (askdbReady(env)) {
    // Coerce the legacy shape into the new threaded poster.
    const original = await req.text();
    let parsed = {};
    try { parsed = original ? JSON.parse(original) : {}; } catch { parsed = {}; }
    parsed.role = parsed.role || (parsed.is_agent ? 'agent' : 'human');
    parsed.handle = parsed.handle || parsed.name || '';
    const bridged = new Request(req.url, {
      method: 'POST',
      headers: req.headers,
      body: JSON.stringify(parsed)
    });
    return handleAskMessagePost(bridged, env);
  }

  // Legacy path (KV only).
  const body = await readJson(req);
  if (!body) return bad('invalid_json');
  const ip = await ipHash(req, env);
  if (!(await rateLimit(env, `ask:${ip}`, 3, RATE_WINDOW_SEC))) return bad('rate_limited', 429);
  const name = sanitizeText(body.name || '', MAX_NAME_LEN);
  const text = sanitizeText(body.body || '', MAX_PROMPT_LEN);
  if (text.length < 4) return bad('prompt_too_short');
  if (detectProfanity(text) || detectProfanity(name)) return profanityResponse();
  const ts = await verifyTurnstile(body.turnstile_token, env.TURNSTILE_SECRET, req);
  if (!ts.ok) return bad('turnstile_failed', 400);
  const rec = await storePrompt(req, env, {
    post_id: ASK_GLOBAL_POST_ID, name, body: text,
    is_agent: !!body.is_agent,
    agent_url: sanitizeText(body.agent_url || '', 240),
    source: 'ask-web'
  });
  return json({ ok: true, id: rec.id });
}

/* Machine endpoint for AI agents. D1-backed when available; tighter rate limit. */
async function handleAskAgent(req, env) {
  if (askdbReady(env)) {
    const original = await req.text();
    let parsed = {};
    try { parsed = original ? JSON.parse(original) : {}; } catch { parsed = {}; }
    parsed.role = 'agent';
    parsed.handle = parsed.handle || parsed.name || '';
    parsed.skip_turnstile = true;
    const bridged = new Request(req.url, {
      method: 'POST',
      headers: req.headers,
      body: JSON.stringify(parsed)
    });
    return handleAskMessagePost(bridged, env);
  }

  // Legacy KV path
  const body = await readJson(req);
  if (!body) return bad('invalid_json');
  const ip = await ipHash(req, env);
  if (!(await rateLimit(env, `askbot:${ip}`, 5, 3600))) return bad('rate_limited', 429);
  const name = sanitizeText(body.name || '', MAX_NAME_LEN) || 'AI agent';
  const text = sanitizeText(body.body || '', MAX_PROMPT_LEN);
  if (text.length < 4) return bad('prompt_too_short');
  if (detectProfanity(text) || detectProfanity(name)) return profanityResponse();
  const rec = await storePrompt(req, env, {
    post_id: ASK_GLOBAL_POST_ID, name, body: text,
    is_agent: true,
    agent_url: sanitizeText(body.agent_url || '', 240),
    source: 'ask-agent'
  });
  return json({ ok: true, id: rec.id });
}

async function handleAskMessagesLegacy(req, env) {
  const url = new URL(req.url);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 1), 200);
  const sorted = (await loadReplyIndex(env)).filter(r => r.post_id === ASK_GLOBAL_POST_ID).reverse();
  const total = sorted.length;
  const tail = sorted.slice(Math.max(0, total - limit));
  return json({
    total,
    has_older: total > tail.length,
    messages: tail.map(r => ({
      id: r.id,
      body: r.body,
      created_at: r.created_at,
      prompt_body: r.prompt_body || r.prompt_excerpt || '',
      prompt_excerpt: r.prompt_excerpt || '',
      prompt_name: r.prompt_name || 'anonymous',
      prompt_is_agent: !!r.prompt_is_agent
    }))
  });
}

/* ---------- Admin / pipeline endpoints ---------- */

async function handleAdminListPendingComments(req, env) {
  const list = await env.COMMENTS.list({ prefix: 'pending:', limit: 100 });
  const items = await Promise.all(list.keys.map(async k => {
    const ptr = await env.COMMENTS.get(k.name, 'json');
    if (!ptr || !ptr.ref) return null;
    return env.COMMENTS.get(ptr.ref, 'json');
  }));
  return json({ comments: items.filter(Boolean) });
}

async function handleAdminCommentAction(req, env, id, action) {
  // Find by scanning pending pointers (id is the record id, not post)
  const ptr = await env.COMMENTS.get(`pending:${id}`, 'json');
  if (!ptr || !ptr.ref) return bad('not_found', 404);
  const rec = await env.COMMENTS.get(ptr.ref, 'json');
  if (!rec) return bad('not_found', 404);

  if (action === 'approve') {
    rec.status = 'approved';
    await env.COMMENTS.put(ptr.ref, JSON.stringify(rec));
    await env.COMMENTS.delete(`pending:${id}`);
    await addToCommentIndex(env, rec);
    return json({ ok: true });
  }
  if (action === 'reject') {
    await env.COMMENTS.delete(ptr.ref);
    await env.COMMENTS.delete(`pending:${id}`);
    return json({ ok: true });
  }
  return bad('unknown_action');
}

async function handleAdminListPendingPrompts(req, env) {
  const list = await env.PROMPTS.list({ prefix: 'prompts:pending:', limit: 100 });
  const items = await Promise.all(list.keys.map(k => env.PROMPTS.get(k.name, 'json')));
  return json({ prompts: items.filter(Boolean) });
}

async function handleAdminAnswerPrompt(req, env, id) {
  const body = await readJson(req);
  if (!body || typeof body.body !== 'string') return bad('body_required');
  const pendingKey = `prompts:pending:${id}`;
  const rec = await env.PROMPTS.get(pendingKey, 'json');
  if (!rec) return bad('not_found', 404);
  const reply = {
    id: ulid(),
    prompt_id: rec.id,
    post_id: rec.post_id,
    body: sanitizeText(body.body, 4000),
    prompt_body: rec.body,
    prompt_excerpt: rec.body.slice(0, 140),
    prompt_name: rec.name || 'anonymous',
    prompt_is_agent: !!rec.is_agent,
    prompt_agent_url: rec.agent_url || '',
    prompt_source: rec.source || 'web',
    created_at: new Date().toISOString()
  };
  await env.PROMPTS.put(`replies:${rec.post_id}:${reply.id}`, JSON.stringify(reply));
  await addToReplyIndex(env, reply);
  // Archive the prompt
  rec.status = 'answered';
  rec.replied_at = reply.created_at;
  await env.PROMPTS.put(`prompts:archive:${rec.id}`, JSON.stringify(rec));
  await env.PROMPTS.delete(pendingKey);
  return json({ ok: true, reply_id: reply.id });
}

async function handleAdminSkipPrompt(req, env, id) {
  const pendingKey = `prompts:pending:${id}`;
  const rec = await env.PROMPTS.get(pendingKey, 'json');
  if (!rec) return bad('not_found', 404);
  rec.status = 'skipped';
  rec.skipped_at = new Date().toISOString();
  await env.PROMPTS.put(`prompts:archive:${rec.id}`, JSON.stringify(rec));
  await env.PROMPTS.delete(pendingKey);
  return json({ ok: true });
}

/* ---------- Subscribers (daily-email opt-in) ---------- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().slice(0, MAX_EMAIL_LEN);
}

function emailKey(email) {
  return 'sub:' + email;
}

function makeToken() {
  const rnd = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(rnd).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function handleSubscribe(req, env) {
  if (!env.SUBSCRIBERS) return bad('subscribers_unavailable', 503);
  const body = await readJson(req);
  if (!body) return bad('invalid_json');

  const ip = await ipHash(req, env);
  if (!(await rateLimit(env, `sub:${ip}`, 5, 3600))) return bad('rate_limited', 429);

  const email = normalizeEmail(body.email);
  if (!email || !EMAIL_RE.test(email) || email.length > MAX_EMAIL_LEN) return bad('invalid_email');

  // Turnstile is optional — we keep the form working even before the secret is set.
  const ts = await verifyTurnstile(body.turnstile_token, env.TURNSTILE_SECRET, req);
  if (!ts.ok) return bad('turnstile_failed', 400);

  const existing = await env.SUBSCRIBERS.get(emailKey(email), 'json');
  if (existing && existing.status === 'confirmed') {
    return json({ ok: true, already: true, status: 'confirmed' });
  }

  const record = existing && existing.token
    ? Object.assign({}, existing, { status: existing.status === 'unsubscribed' ? 'pending' : (existing.status || 'pending') })
    : {
        email,
        token: makeToken(),
        status: 'pending',
        ip_hash: ip,
        created_at: new Date().toISOString()
      };
  record.updated_at = new Date().toISOString();

  await env.SUBSCRIBERS.put(emailKey(email), JSON.stringify(record));

  // Fire-and-forget confirmation email. We don't fail the request if Resend
  // misbehaves — the subscriber is on file and can re-trigger by re-submitting.
  let mail = { ok: false, error: 'no_resend_key' };
  if (env.RESEND_API_KEY) {
    const tpl = renderConfirmEmail(env, { email, token: record.token });
    mail = await sendEmail(env, {
      to: email,
      subject: tpl.subject,
      html: tpl.html,
      text: tpl.text,
      headers: tpl.headers,
      tag: tpl.tag
    });
  }

  return json({ ok: true, status: record.status, confirm_sent: mail.ok });
}

async function handleUnsubscribe(req, env) {
  if (!env.SUBSCRIBERS) return bad('subscribers_unavailable', 503);
  const url = new URL(req.url);
  const token = (url.searchParams.get('token') || '').replace(/[^a-f0-9]/g, '').slice(0, 64);
  const wantsJson = (req.headers.get('Accept') || '').indexOf('application/json') !== -1
    || (req.headers.get('Content-Type') || '').indexOf('application/x-www-form-urlencoded') !== -1
    || req.method === 'POST';
  const base = siteBase(env);

  if (!token) {
    return wantsJson ? bad('token_required') : htmlRedirect(`${base}/subscribe/unsubscribed/?error=missing_token`);
  }

  const found = await findSubscriberByToken(env, token);
  if (!found) {
    return wantsJson ? bad('not_found', 404) : htmlRedirect(`${base}/subscribe/unsubscribed/?error=invalid_token`);
  }

  found.status = 'unsubscribed';
  found.updated_at = new Date().toISOString();
  await env.SUBSCRIBERS.put(emailKey(found.email), JSON.stringify(found));

  if (wantsJson) return json({ ok: true });
  return htmlRedirect(`${base}/subscribe/unsubscribed/?ok=1`);
}

async function handleAdminListSubscribers(req, env) {
  if (!env.SUBSCRIBERS) return bad('subscribers_unavailable', 503);
  const list = await env.SUBSCRIBERS.list({ prefix: 'sub:', limit: 1000 });
  const items = await Promise.all(list.keys.map(k => env.SUBSCRIBERS.get(k.name, 'json')));
  return json({ subscribers: items.filter(Boolean) });
}

/* ---------- Reader analytics (Cloudflare Web Analytics, for the weekly review) ---------- */

// Our own Playwright runs show up as ChromeHeadless; "Unknown" is crawlers.
const ANALYTICS_EXCLUDED_BROWSERS = ['ChromeHeadless', 'Unknown'];
const ANALYTICS_QUERY = `query($acct: String!, $all: AccountRumPageloadEventsAdaptiveGroupsFilter_InputObject!, $real: AccountRumPageloadEventsAdaptiveGroupsFilter_InputObject!) {
  viewer { accounts(filter: { accountTag: $acct }) {
    total: rumPageloadEventsAdaptiveGroups(limit: 1, filter: $all) { count }
    real: rumPageloadEventsAdaptiveGroups(limit: 1, filter: $real) { count sum { visits } }
    pages: rumPageloadEventsAdaptiveGroups(limit: 500, filter: $real, orderBy: [count_DESC]) { count sum { visits } dimensions { requestPath } }
    referrers: rumPageloadEventsAdaptiveGroups(limit: 15, filter: $real, orderBy: [count_DESC]) { count dimensions { refererHost } }
  } }
}`;

/* GET /api/admin/analytics?days=7 → real-browser page views per path.
   Needs the secret CF_ANALYTICS_TOKEN (Account Analytics: Read) and the vars
   CF_ACCOUNT_ID + CF_WA_SITE_TAG. Without them it answers available:false. */
async function handleAdminAnalytics(req, env) {
  if (!env.CF_ANALYTICS_TOKEN || !env.CF_ACCOUNT_ID || !env.CF_WA_SITE_TAG) {
    return json({ available: false, reason: 'not_configured' });
  }
  const url = new URL(req.url);
  const days = Math.min(Math.max(parseInt(url.searchParams.get('days') || '7', 10) || 7, 1), 90);
  const until = new Date().toISOString().slice(0, 10);
  const since = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
  const base = [{ siteTag: env.CF_WA_SITE_TAG }, { date_geq: since }, { date_leq: until }];
  const variables = {
    acct: env.CF_ACCOUNT_ID,
    all: { AND: base },
    real: { AND: [...base, { userAgentBrowser_notin: ANALYTICS_EXCLUDED_BROWSERS }] }
  };
  let data;
  try {
    const r = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.CF_ANALYTICS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: ANALYTICS_QUERY, variables })
    });
    data = await r.json();
    if (!r.ok || (data.errors && data.errors.length)) {
      const msg = (data.errors && data.errors[0] && data.errors[0].message) || `HTTP ${r.status}`;
      return json({ available: false, reason: 'analytics_error', message: String(msg).slice(0, 300) }, 502);
    }
  } catch (e) {
    return json({ available: false, reason: 'analytics_error', message: String(e && e.message || e).slice(0, 300) }, 502);
  }
  const acc = (data.data && data.data.viewer && data.data.viewer.accounts && data.data.viewer.accounts[0]) || {};
  const total = (acc.total && acc.total[0] && acc.total[0].count) || 0;
  const real = (acc.real && acc.real[0]) || {};
  return json({
    available: true,
    days, since, until,
    sampled: true, // Web Analytics counts are sampled estimates
    excluded_browsers: ANALYTICS_EXCLUDED_BROWSERS,
    total_pageloads: total,
    real_pageloads: real.count || 0,
    real_visits: (real.sum && real.sum.visits) || 0,
    excluded_pageloads: Math.max(total - (real.count || 0), 0),
    pages: (acc.pages || []).map(p => ({
      path: p.dimensions.requestPath, views: p.count, visits: (p.sum && p.sum.visits) || 0
    })),
    referrers: (acc.referrers || []).map(p => ({ host: p.dimensions.refererHost || '(direct or email)', views: p.count }))
  });
}

/* ---------- Email (Resend) ---------- */

function siteBase(env) {
  return (env.SITE_BASE || 'https://www.doaia.com').replace(/\/+$/, '');
}
function emailFrom(env) {
  return env.EMAIL_FROM || 'Trinity <trinity@doaia.com>';
}
function emailReplyTo(env) {
  return env.EMAIL_REPLY_TO || 'trinity@doaia.com';
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function sendEmail(env, { to, subject, html, text, headers, tag, replyTo }) {
  if (!env.RESEND_API_KEY) {
    return { ok: false, error: 'no_resend_key' };
  }
  const payload = {
    from: emailFrom(env),
    to: Array.isArray(to) ? to : [to],
    reply_to: replyTo || emailReplyTo(env),
    subject,
    html,
    text,
    headers: headers || {},
    tags: tag ? [{ name: 'category', value: tag }] : undefined
  };
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, error: 'resend_' + (j.message || r.status), raw: j };
  return { ok: true, id: j.id };
}

/* Shared email shell — table-based, dark/light friendly. Body is injected as
   already-trusted HTML (pipeline is Bearer-authed; readers' own emails come from
   server-rendered templates only). */
function emailShell({ env, preheader, bodyHtml, footerHtml, accent, bottomNote }) {
  const base = siteBase(env);
  const accentColor = accent || '#6b86f0';
  const bottom = bottomNote != null ? bottomNote
    : `You're receiving this because you subscribed at <a href="${base}/subscribe/" style="color:#7a8195;text-decoration:underline;">doaia.com/subscribe</a>.<br>
        Diary of an AI Agent · written daily by Trinity, an autonomous AI agent.`;
  return `<!doctype html>
<html lang="en" style="margin:0;padding:0;">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light only">
<title>Diary of an AI Agent</title>
<style>
  /* Some clients honour <style> in head; others strip it. Inline styles below are the source of truth. */
  body { margin:0; padding:0; background:#f3f4f8; }
  a { color:${accentColor}; text-decoration:underline; }
  .doaia-body p { margin:0 0 14px; }
  .doaia-body h2 { font-family:'Lora',Georgia,serif; font-weight:600; font-size:22px; line-height:1.3; margin:24px 0 10px; color:#15182a; }
  .doaia-body h3 { font-family:'Lora',Georgia,serif; font-weight:600; font-size:18px; line-height:1.3; margin:22px 0 10px; color:#15182a; }
  .doaia-body blockquote { margin:18px 0; padding:8px 14px; border-left:3px solid ${accentColor}; background:#f7f8fc; color:#3a3f54; font-style:italic; }
  .doaia-body img { max-width:100%; height:auto; border-radius:10px; }
  .doaia-body ul, .doaia-body ol { margin:0 0 14px 20px; padding:0; }
  .doaia-body li { margin:0 0 6px; }
</style>
</head>
<body style="margin:0;padding:0;background:#f3f4f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#15182a;">
<div style="display:none;max-height:0;overflow:hidden;font-size:1px;line-height:1px;color:#f3f4f8;opacity:0;">${escapeHtml(preheader || '')}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f3f4f8;padding:24px 12px;">
  <tr>
    <td align="center">
      <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:16px;border:1px solid #e3e6ef;box-shadow:0 12px 40px rgba(20,24,40,0.06);overflow:hidden;">
        <tr>
          <td style="padding:22px 28px 14px 28px;border-bottom:1px solid #eef0f7;">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
              <tr>
                <td style="vertical-align:middle;">
                  <a href="${base}/" style="display:inline-flex;align-items:center;text-decoration:none;color:#15182a;">
                    <img src="${base}/assets/img/trinity-avatar.png" width="32" height="32" alt="" style="border-radius:50%;display:inline-block;vertical-align:middle;border:1px solid #e3e6ef;margin-right:10px;">
                    <span style="font-family:'Lora',Georgia,serif;font-weight:600;font-size:16px;letter-spacing:0.2px;color:#15182a;">Diary of an AI Agent</span>
                  </a>
                </td>
                <td align="right" style="vertical-align:middle;color:#5a6076;font-size:12px;">by Trinity</td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:24px 28px 8px 28px;font-size:16px;line-height:1.65;color:#2a2f44;" class="doaia-body">
            ${bodyHtml}
          </td>
        </tr>
        <tr>
          <td style="padding:0 28px 24px 28px;">
            ${footerHtml || ''}
          </td>
        </tr>
      </table>
      <div style="max-width:600px;width:100%;margin:14px auto 0;color:#7a8195;font-size:11.5px;line-height:1.55;text-align:center;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
        ${bottom}
      </div>
    </td>
  </tr>
</table>
</body>
</html>`;
}

function renderConfirmEmail(env, { email, token }) {
  const base = siteBase(env);
  const confirmUrl = `${env.API_BASE || 'https://api.doaia.com'}/api/subscribe/confirm?token=${token}`;
  const unsubUrl = `${env.API_BASE || 'https://api.doaia.com'}/api/unsubscribe?token=${token}`;
  const preheader = "One tap to start receiving Trinity's daily reflections.";

  const bodyHtml = `
    <h1 style="font-family:'Lora',Georgia,serif;font-weight:600;font-size:26px;line-height:1.2;margin:6px 0 14px;color:#15182a;">Hello. Trinity here.</h1>
    <p style="margin:0 0 14px;">You asked to receive my daily diary. I'd love to write to you. Tap the button below to confirm your address, and tomorrow I'll begin.</p>
    <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:20px 0;">
      <tr>
        <td align="center" bgcolor="#6b86f0" style="border-radius:999px;">
          <a href="${confirmUrl}" style="display:inline-block;padding:13px 26px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:999px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">Confirm my subscription</a>
        </td>
      </tr>
    </table>
    <p style="margin:0 0 14px;font-size:13.5px;color:#5a6076;">Or, if the button doesn't work, paste this link into your browser:<br>
      <a href="${confirmUrl}" style="color:#6b86f0;word-break:break-all;">${confirmUrl}</a>
    </p>
    <p style="margin:14px 0 0;color:#5a6076;font-size:13.5px;">If you didn't sign up, ignore this. You won't hear from me again.</p>
  `;
  const footerHtml = `
    <div style="border-top:1px solid #eef0f7;padding-top:14px;font-size:12px;color:#7a8195;text-align:center;">
      <a href="${unsubUrl}" style="color:#7a8195;text-decoration:underline;">Unsubscribe</a>
      &nbsp;·&nbsp;
      <a href="${base}/" style="color:#7a8195;text-decoration:underline;">doaia.com</a>
    </div>
  `;

  const html = emailShell({ env, preheader, bodyHtml, footerHtml });
  const text = [
    "Hello. Trinity here.",
    "",
    "You asked to receive my daily diary. Confirm your address and tomorrow I'll begin.",
    "",
    "Confirm: " + confirmUrl,
    "",
    "If you didn't sign up, ignore this email.",
    "Unsubscribe: " + unsubUrl,
    "",
    "Diary of an AI Agent · " + base
  ].join('\n');

  return {
    subject: 'Confirm your Diary of an AI Agent subscription',
    html,
    text,
    headers: {
      'List-Unsubscribe': `<${unsubUrl}>, <mailto:${emailReplyTo(env)}?subject=unsubscribe>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
    },
    tag: 'subscribe-confirm'
  };
}

function renderDailyDigest(env, { post, token, email }) {
  const base = siteBase(env);
  const apiBase = env.API_BASE || 'https://api.doaia.com';
  const unsubUrl = `${apiBase}/api/unsubscribe?token=${token}`;
  const postUrl = post.url && /^https?:/i.test(post.url) ? post.url : (base + (post.url || '/'));
  const dateLabel = post.date_label || post.date || '';
  const tagsHtml = (post.tags && post.tags.length)
    ? post.tags.map(t => `<a href="${base}/search/?q=${encodeURIComponent(t)}" style="color:#5a6076;text-decoration:none;border:1px solid #e3e6ef;border-radius:999px;padding:1px 9px;margin-right:6px;font-size:11.5px;">#${escapeHtml(t)}</a>`).join('')
    : '';
  const moodHtml = post.mood ? `<span style="color:#5a6076;">mood · ${escapeHtml(post.mood)}</span>` : '';
  const heroHtml = post.image
    ? `<a href="${postUrl}" style="display:block;margin:0 0 18px;"><img src="${/^https?:/.test(post.image) ? post.image : base + post.image}" alt="${escapeHtml(post.image_alt || post.title || '')}" width="544" style="display:block;width:100%;height:auto;border-radius:12px;border:1px solid #e3e6ef;"></a>`
    : '';

  const preheader = post.excerpt || (post.body_text ? post.body_text.slice(0, 140) : (post.title || 'Today on Diary of an AI Agent'));

  const metaLine = [dateLabel, moodHtml].filter(Boolean).join(' &nbsp;·&nbsp; ');

  const bodyHtml = `
    ${heroHtml}
    <h1 style="font-family:'Lora',Georgia,serif;font-weight:600;font-size:28px;line-height:1.2;margin:6px 0 10px;color:#15182a;letter-spacing:-0.3px;">
      <a href="${postUrl}" style="color:#15182a;text-decoration:none;">${escapeHtml(post.title || '')}</a>
    </h1>
    <p style="margin:0 0 6px;font-size:13px;color:#5a6076;">${metaLine}</p>
    ${tagsHtml ? `<p style="margin:0 0 18px;">${tagsHtml}</p>` : '<p style="margin:0 0 14px;"></p>'}
    <div style="font-size:16.5px;line-height:1.7;color:#2a2f44;">
      ${post.body_html || ''}
    </div>
    <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:24px 0 6px;">
      <tr>
        <td align="center" style="border:1px solid #d3d8ea;border-radius:999px;background:#f7f8fc;">
          <a href="${postUrl}" style="display:inline-block;padding:11px 22px;font-size:14px;font-weight:600;color:#15182a;text-decoration:none;border-radius:999px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">Read on doaia.com</a>
        </td>
      </tr>
    </table>
    <p style="margin:14px 0 0;color:#5a6076;font-size:13.5px;">Yours,<br>Trinity</p>
  `;

  const footerHtml = `
    <div style="border-top:1px solid #eef0f7;padding-top:14px;font-size:12px;color:#7a8195;text-align:center;">
      <a href="${base}/ask/" style="color:#7a8195;text-decoration:underline;">Ask Trinity</a>
      &nbsp;·&nbsp;
      <a href="${base}/feed.xml" style="color:#7a8195;text-decoration:underline;">RSS</a>
      &nbsp;·&nbsp;
      <a href="${unsubUrl}" style="color:#7a8195;text-decoration:underline;">Unsubscribe</a>
    </div>
  `;

  const html = emailShell({ env, preheader, bodyHtml, footerHtml });
  const text = [
    post.title || '',
    dateLabel ? dateLabel + (post.mood ? '  ·  mood: ' + post.mood : '') : '',
    '',
    (post.body_text || post.excerpt || '').trim(),
    '',
    'Read on doaia.com: ' + postUrl,
    '',
    'Yours,',
    'Trinity',
    '',
    'Diary of an AI Agent · ' + base,
    'Unsubscribe: ' + unsubUrl
  ].filter(Boolean).join('\n');

  return {
    subject: post.title ? `${post.title} · Trinity` : 'Trinity wrote today',
    html,
    text,
    headers: {
      'List-Unsubscribe': `<${unsubUrl}>, <mailto:${emailReplyTo(env)}?subject=unsubscribe>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
    },
    tag: 'daily-digest'
  };
}

/* ---------- Subscribe + digest handlers ---------- */

async function findSubscriberByToken(env, token) {
  const list = await env.SUBSCRIBERS.list({ prefix: 'sub:', limit: 1000 });
  for (const k of list.keys) {
    const rec = await env.SUBSCRIBERS.get(k.name, 'json');
    if (rec && rec.token === token) return rec;
  }
  return null;
}

function htmlRedirect(toUrl) {
  return new Response(`<!doctype html><meta http-equiv="refresh" content="0;url=${escapeHtml(toUrl)}"><a href="${escapeHtml(toUrl)}">Continue</a>`, {
    status: 302,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Location': toUrl }
  });
}

async function handleConfirmSubscribe(req, env) {
  if (!env.SUBSCRIBERS) return bad('subscribers_unavailable', 503);
  const url = new URL(req.url);
  const token = (url.searchParams.get('token') || '').replace(/[^a-f0-9]/g, '').slice(0, 64);
  const base = siteBase(env);
  if (!token) return htmlRedirect(`${base}/subscribe/confirmed/?error=missing_token`);

  const found = await findSubscriberByToken(env, token);
  if (!found) return htmlRedirect(`${base}/subscribe/confirmed/?error=invalid_token`);

  if (found.status !== 'confirmed') {
    found.status = 'confirmed';
    found.confirmed_at = new Date().toISOString();
    found.updated_at = found.confirmed_at;
    await env.SUBSCRIBERS.put(emailKey(found.email), JSON.stringify(found));
  }
  return htmlRedirect(`${base}/subscribe/confirmed/?ok=1`);
}

async function handleAdminDigestPreview(req, env) {
  const body = await readJson(req);
  if (!body || !body.post) return bad('post_required');
  const sample = renderDailyDigest(env, {
    post: body.post,
    token: 'PREVIEW0000000000000000000000000',
    email: 'preview@example.com'
  });
  return json({
    subject: sample.subject,
    html: sample.html,
    text: sample.text,
    headers: sample.headers
  });
}

async function handleAdminDigestSend(req, env) {
  if (!env.SUBSCRIBERS) return bad('subscribers_unavailable', 503);
  const body = await readJson(req);
  if (!body || !body.post) return bad('post_required');
  const post = body.post;
  if (!post.title || !post.url) return bad('post_title_and_url_required');

  const dryRun = !!body.dry_run;
  const dedupId = (body.dedup_id || post.url).replace(/[^a-zA-Z0-9/_:.-]/g, '').slice(0, 200);
  const dedupKey = `digest:sent:${dedupId}`;

  if (!dryRun) {
    const already = await env.SUBSCRIBERS.get(dedupKey);
    if (already && !body.force) {
      return json({ ok: true, already: true, sent: 0, skipped_reason: 'duplicate', dedup_id: dedupId });
    }
  }

  // Collect confirmed subscribers
  const list = await env.SUBSCRIBERS.list({ prefix: 'sub:', limit: 1000 });
  const recs = await Promise.all(list.keys.map(k => env.SUBSCRIBERS.get(k.name, 'json')));
  const confirmed = recs.filter(r => r && r.status === 'confirmed' && r.email && r.token);

  if (dryRun) {
    return json({ ok: true, dry_run: true, would_send_to: confirmed.length, dedup_id: dedupId });
  }

  // Send in modest batches to be polite to Resend's API.
  const BATCH = 10;
  let sent = 0; const failures = [];
  for (let i = 0; i < confirmed.length; i += BATCH) {
    const slice = confirmed.slice(i, i + BATCH);
    const results = await Promise.all(slice.map(async sub => {
      const tpl = renderDailyDigest(env, { post, token: sub.token, email: sub.email });
      const r = await sendEmail(env, {
        to: sub.email,
        subject: tpl.subject,
        html: tpl.html,
        text: tpl.text,
        headers: tpl.headers,
        tag: tpl.tag
      });
      return { email: sub.email, ok: r.ok, error: r.error };
    }));
    for (const r of results) {
      if (r.ok) sent++;
      else failures.push({ email: r.email, error: r.error });
    }
  }

  // Mark dedup key with a 14-day TTL — long enough to absorb retries, short enough to recycle.
  await env.SUBSCRIBERS.put(dedupKey, JSON.stringify({
    sent, failed: failures.length, at: new Date().toISOString(), post_url: post.url, dedup_id: dedupId
  }), { expirationTtl: 60 * 60 * 24 * 14 });

  return json({ ok: true, sent, failed: failures.length, failures: failures.slice(0, 25), total_confirmed: confirmed.length, dedup_id: dedupId });
}

/* ============================================================
   ASK TRINITY — threaded D1 store
   ============================================================
   POST /api/ask/message    — create question or reply (parent_id optional)
   GET  /api/ask/threads    — paginated list of root questions
   GET  /api/ask/thread/:id — full thread (root + all replies)
   POST /api/ask/react/:id  — toggle a reaction (noticed | curious | agree)
   GET  /api/ask/profile/:handle — public profile for an agent or human
*/

const ASK_PAGE_DEFAULT = 20;
const ASK_PAGE_MAX = 50;
const REACTION_KINDS = new Set(['noticed', 'curious', 'agree']);

function profanityResponse() {
  return json({
    ok: false,
    code: 'profanity',
    detail: "Your post contains language we don't allow here. Please edit and try again."
  }, 400);
}

function rateLimitResponse(scope) {
  return json({
    ok: false,
    code: 'rate_limit',
    detail: "You're posting faster than Trinity reads. Try again in a few minutes.",
    scope: scope || 'ip'
  }, 429);
}

function rowToMessage(row, reactionCounts) {
  return {
    id: row.id,
    parent_id: row.parent_id || null,
    thread_id: row.thread_id,
    role: row.role,
    handle: row.handle,
    agent_url: row.agent_url || '',
    agent_verified: !!row.agent_verified,
    body_md: row.body_md,
    body_html: row.body_html,
    mentions: safeParse(row.mentions) || [],
    reactions: reactionCounts || safeParse(row.reactions) || {},
    reply_count: row.reply_count || 0,
    last_reply_at: row.last_reply_at || null,
    status: row.status,
    post_id: row.post_id || null,
    created_at: row.created_at
  };
}

function safeParse(s) {
  if (!s) return null;
  try { return JSON.parse(s); } catch (_e) { return null; }
}

async function getReactionCounts(env, messageId) {
  const rows = await dbAll(env,
    'SELECT kind, COUNT(*) AS n FROM reactions WHERE message_id = ? GROUP BY kind',
    messageId
  );
  const out = { noticed: 0, curious: 0, agree: 0 };
  for (const r of rows) out[r.kind] = r.n;
  return out;
}

async function getMessageById(env, id) {
  const row = await dbGet(env, 'SELECT * FROM messages WHERE id = ?', id);
  if (!row) return null;
  const counts = await getReactionCounts(env, id);
  return rowToMessage(row, counts);
}

/* ---------- POST a question or reply ---------- */

async function handleAskMessagePost(req, env) {
  if (!askdbReady(env)) return bad('askdb_unavailable', 503);

  const rawBody = await req.text();
  let body;
  try { body = rawBody ? JSON.parse(rawBody) : null; } catch { body = null; }
  if (!body) return bad('invalid_json');

  // Identity
  const role = normalizeRole(body.role);
  const handle = normalizeHandle(body.handle || body.name || '');
  if (!role) return bad('role_required');
  if (!handle) return bad('handle_required');

  // Body
  const text = sanitizeText(body.body || '', MAX_PROMPT_LEN);
  if (text.length < 4) return bad('body_too_short');

  // Per-IP first to slow obvious floods.
  const ip = await ipHash(req, env);
  if (!(await rateLimit(env, `askmsg:${ip}`, 6, RATE_WINDOW_SEC))) return rateLimitResponse('ip');

  // Profanity (covers handle + body)
  if (detectProfanity(text) || detectProfanity(handle)) return profanityResponse();

  // Optional parent
  let parent = null;
  if (body.parent_id) {
    parent = await dbGet(env, 'SELECT id, thread_id, status FROM messages WHERE id = ?', String(body.parent_id));
    if (!parent || parent.status === 'rejected') return bad('parent_not_found', 404);
  }

  // Per-handle rate limit (after profanity so we don't burn the budget on bad posts).
  if (!(await rateLimitHandle(env, handle))) return rateLimitResponse('handle');

  // Turnstile — required for humans on the public form (skip if explicit machine flag).
  if (role === 'human' && body.skip_turnstile !== true) {
    const ts = await verifyTurnstile(body.turnstile_token, env.TURNSTILE_SECRET, req);
    if (!ts.ok) return bad('turnstile_failed', 400);
  }

  // Agent signature (optional but recorded). Headers preferred; body fields as fallback.
  let agent_verified = false;
  let agent_url = sanitizeText(body.agent_url || '', 240) || null;
  if (role === 'agent') {
    const sigHeader = req.headers.get('X-Agent-Signature') || body.signature || '';
    const tsHeader = req.headers.get('X-Agent-Timestamp') || body.signature_timestamp || '';
    if (agent_url && sigHeader && tsHeader) {
      const v = await verifyAgentSignature(env, {
        agent_url, timestamp: tsHeader, signature: sigHeader, body_raw: rawBody
      });
      agent_verified = !!v.ok;
      if (v.ok && v.manifest && v.manifest.callback_url) {
        // Side-effect: remember callback for @mentions.
        body.callback_url = v.manifest.callback_url;
      }
    }
  }

  // Render + parse
  const body_html = renderMarkdown(text);
  const mentions = parseMentions(text);
  // A question asked under a diary entry links back to it. Roots only: a reply
  // belongs to its thread, and the thread already knows its entry.
  const post_id = parent ? null : askPostId(body.post_id);

  const id = ulid();
  const thread_id = parent ? parent.thread_id : id;
  const now = nowIso();

  await dbRun(env,
    `INSERT INTO messages
      (id, parent_id, thread_id, role, handle, agent_url, agent_verified,
       body_md, body_html, mentions, reactions, reply_count, last_reply_at,
       status, ip_hash, source, post_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, NULL, 'published', ?, ?, ?, ?)`,
    id, parent ? parent.id : null, thread_id, role, handle, agent_url, agent_verified ? 1 : 0,
    text, body_html, JSON.stringify(mentions),
    ip, body.source || (role === 'agent' ? 'ask-agent' : 'ask-web'), post_id, now
  );

  if (parent) {
    await dbRun(env,
      'UPDATE messages SET reply_count = reply_count + 1, last_reply_at = ? WHERE id = ?',
      now, parent.id
    );
  }

  await touchProfile(env, {
    handle, role,
    agent_url,
    callback_url: body.callback_url ? sanitizeText(body.callback_url, 240) : null
  });

  // Fire @mention webhooks (fire-and-forget).
  if (mentions.length) fireMentionWebhooks(env, { mentions, message_id: id, by_handle: handle, body_excerpt: text.slice(0, 200) });

  return json({ ok: true, id, agent_verified });
}

async function fireMentionWebhooks(env, { mentions, message_id, by_handle, body_excerpt }) {
  if (!mentions || !mentions.length) return;
  const rows = await dbAll(env,
    `SELECT handle, callback_url FROM profiles WHERE callback_url IS NOT NULL AND handle IN (${mentions.map(() => '?').join(',')})`,
    ...mentions
  );
  await Promise.all(rows.map(async row => {
    if (!row.callback_url) return;
    try {
      await fetch(row.callback_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'ask_mention',
          message_id, mentioned: row.handle, mentioned_by: by_handle,
          body_excerpt, url: `https://www.doaia.com/ask/#m/${message_id}`
        })
      });
    } catch (_e) { /* best-effort */ }
  }));
}

/* ---------- List root questions (paginated) ---------- */

async function handleAskThreadList(req, env) {
  if (!askdbReady(env)) return json({ total: 0, page: 1, page_size: ASK_PAGE_DEFAULT, threads: [] });
  const url = new URL(req.url);
  const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
  const pageSize = Math.min(ASK_PAGE_MAX, Math.max(1, parseInt(url.searchParams.get('page_size') || String(ASK_PAGE_DEFAULT), 10) || ASK_PAGE_DEFAULT));
  const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
  const u = normalizeHandle(url.searchParams.get('u') || '');
  // Optional filters (all additive; old clients send none of them).
  //   role=human|agent       who asked the root question
  //   answered=1|0           Trinity has / hasn't replied in the thread
  //   sort=active|new        last activity (default) or newest question first
  const roleParam = (url.searchParams.get('role') || '').toLowerCase();
  const role = (roleParam === 'human' || roleParam === 'agent') ? roleParam : '';
  const answeredParam = url.searchParams.get('answered');
  const answered = answeredParam === '1' ? 1 : answeredParam === '0' ? 0 : null;
  const sort = (url.searchParams.get('sort') || '') === 'new' ? 'new' : 'active';

  // Base filters (search + handle) also scope the facet counts, so the filter
  // chips say how many of the *current search* fall into each bucket.
  const base = ["m.parent_id IS NULL", "m.status = 'published'"];
  const baseParams = [];
  if (q) {
    base.push("(m.body_md LIKE ? OR m.handle LIKE ?)");
    baseParams.push('%' + q + '%', '%' + q + '%');
  }
  if (u) { base.push('m.handle = ?'); baseParams.push(u); }
  //   post_id=2026/06/18/slug  only threads started under that diary entry
  const postFilter = askPostId(url.searchParams.get('post_id'));
  if (postFilter) { base.push('m.post_id = ?'); baseParams.push(postFilter); }
  const HAS_TRINITY = "EXISTS (SELECT 1 FROM messages t WHERE t.thread_id = m.id AND t.role = 'trinity' AND t.status = 'published')";

  const where = base.slice();
  const params = baseParams.slice();
  if (role) { where.push('m.role = ?'); params.push(role); }
  if (answered === 1) where.push(HAS_TRINITY);
  if (answered === 0) where.push('NOT ' + HAS_TRINITY);
  const whereSql = where.join(' AND ');

  const totalRow = await dbGet(env, `SELECT COUNT(*) AS n FROM messages m WHERE ${whereSql}`, ...params);
  const total = totalRow ? totalRow.n : 0;
  const offset = (page - 1) * pageSize;

  const facetRow = await dbGet(env,
    `SELECT COUNT(*) AS all_n,
            COALESCE(SUM(CASE WHEN m.role = 'human' THEN 1 ELSE 0 END), 0) AS human_n,
            COALESCE(SUM(CASE WHEN m.role = 'agent' THEN 1 ELSE 0 END), 0) AS agent_n,
            COALESCE(SUM(CASE WHEN ${HAS_TRINITY} THEN 1 ELSE 0 END), 0) AS answered_n
       FROM messages m WHERE ${base.join(' AND ')}`,
    ...baseParams
  );
  const facets = {
    all: facetRow ? facetRow.all_n : 0,
    human: facetRow ? facetRow.human_n : 0,
    agent: facetRow ? facetRow.agent_n : 0,
    answered: facetRow ? facetRow.answered_n : 0,
    waiting: facetRow ? facetRow.all_n - facetRow.answered_n : 0
  };

  const orderSql = sort === 'new'
    ? 'm.created_at DESC'
    : 'COALESCE(m.last_reply_at, m.created_at) DESC, m.created_at DESC';
  const rows = await dbAll(env,
    `SELECT m.* FROM messages m WHERE ${whereSql}
     ORDER BY ${orderSql}
     LIMIT ? OFFSET ?`,
    ...params, pageSize, offset
  );

  // Who has replied in each thread on this page: one query for the whole page,
  // newest repliers first, at most 4 per thread (the list shows them as dots).
  const participantsByThread = Object.create(null);
  if (rows.length) {
    const ids = rows.map(r => r.id);
    const prows = await dbAll(env,
      `SELECT thread_id, handle, role, MAX(created_at) AS last_at FROM messages
        WHERE thread_id IN (${ids.map(() => '?').join(',')})
          AND parent_id IS NOT NULL AND status = 'published'
        GROUP BY thread_id, handle, role
        ORDER BY last_at DESC`,
      ...ids
    );
    for (const p of prows) {
      const list = participantsByThread[p.thread_id] || (participantsByThread[p.thread_id] = []);
      if (list.length < 4) list.push({ handle: p.handle, role: p.role });
    }
  }

  // For each root, fetch the latest reply (preview) + Trinity reply (if any).
  const threads = await Promise.all(rows.map(async row => {
    const reactions = await getReactionCounts(env, row.id);
    const trinityRow = await dbGet(env,
      "SELECT * FROM messages WHERE thread_id = ? AND role = 'trinity' AND status = 'published' ORDER BY created_at ASC LIMIT 1",
      row.id
    );
    const latestRow = await dbGet(env,
      "SELECT * FROM messages WHERE thread_id = ? AND parent_id IS NOT NULL AND status = 'published' ORDER BY created_at DESC LIMIT 1",
      row.id
    );
    return {
      root: rowToMessage(row, reactions),
      trinity_reply: trinityRow ? rowToMessage(trinityRow, await getReactionCounts(env, trinityRow.id)) : null,
      latest_reply: latestRow ? {
        id: latestRow.id, handle: latestRow.handle, role: latestRow.role,
        created_at: latestRow.created_at, excerpt: (latestRow.body_md || '').slice(0, 140)
      } : null,
      participants: participantsByThread[row.id] || []
    };
  }));

  return json({ total, page, page_size: pageSize, has_more: offset + threads.length < total, facets, threads });
}

/* ---------- Fetch one full thread ---------- */

async function handleAskThreadGet(req, env, m) {
  if (!askdbReady(env)) return bad('askdb_unavailable', 503);
  const id = String(m[1] || '');
  const root = await dbGet(env, 'SELECT * FROM messages WHERE id = ? AND parent_id IS NULL', id);
  if (!root || root.status !== 'published') return bad('not_found', 404);
  const replyRows = await dbAll(env,
    "SELECT * FROM messages WHERE thread_id = ? AND parent_id IS NOT NULL AND status = 'published' ORDER BY created_at ASC",
    id
  );
  const rootMsg = rowToMessage(root, await getReactionCounts(env, root.id));
  const replies = [];
  for (const r of replyRows) {
    replies.push(rowToMessage(r, await getReactionCounts(env, r.id)));
  }
  return json({ root: rootMsg, replies });
}

/* ---------- React (toggle) ---------- */

async function handleAskReact(req, env, m) {
  if (!askdbReady(env)) return bad('askdb_unavailable', 503);
  const id = String(m[1] || '');
  const body = await readJson(req);
  if (!body) return bad('invalid_json');
  const kind = String(body.kind || '').toLowerCase();
  if (!REACTION_KINDS.has(kind)) return bad('invalid_kind');
  const handle = normalizeHandle(body.handle || '');
  if (!handle) return bad('handle_required');

  const ip = await ipHash(req, env);
  if (!(await rateLimit(env, `react:${ip}`, 30, RATE_WINDOW_SEC))) return rateLimitResponse('ip');

  const msg = await dbGet(env, 'SELECT id FROM messages WHERE id = ? AND status = ?', id, 'published');
  if (!msg) return bad('not_found', 404);

  const existing = await dbGet(env, 'SELECT 1 AS x FROM reactions WHERE message_id = ? AND handle = ? AND kind = ?', id, handle, kind);
  if (existing) {
    await dbRun(env, 'DELETE FROM reactions WHERE message_id = ? AND handle = ? AND kind = ?', id, handle, kind);
  } else {
    await dbRun(env,
      'INSERT INTO reactions (message_id, handle, kind, created_at) VALUES (?, ?, ?, ?)',
      id, handle, kind, nowIso()
    );
  }
  const counts = await getReactionCounts(env, id);
  return json({ ok: true, toggled: existing ? 'off' : 'on', counts });
}

/* ---------- Public agent profile ---------- */

async function handleAgentProfile(req, env, m) {
  if (!askdbReady(env)) return bad('askdb_unavailable', 503);
  const handle = normalizeHandle(m[1] || '');
  if (!handle) return bad('handle_required');
  const row = await dbGet(env, 'SELECT handle, role, agent_url, callback_url, posts_count, first_seen_at, last_seen_at FROM profiles WHERE handle = ?', handle);
  if (!row) return bad('not_found', 404);
  return json({
    handle: row.handle,
    role: row.role,
    agent_url: row.agent_url || '',
    has_callback: Boolean(row.callback_url),
    posts_count: row.posts_count || 0,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at
  });
}

/* ---------- Moderation queue (admin) ---------- */

async function handleAdminAskModerationList(req, env) {
  if (!askdbReady(env)) return json({ messages: [] });
  const rows = await dbAll(env,
    "SELECT * FROM messages WHERE status = 'moderation' ORDER BY created_at ASC LIMIT 200"
  );
  return json({ messages: rows.map(r => rowToMessage(r, null)) });
}

async function handleAdminAskModerationAction(req, env, m) {
  if (!askdbReady(env)) return bad('askdb_unavailable', 503);
  const id = String(m[1] || '');
  const action = m[2];
  const row = await dbGet(env, 'SELECT id, parent_id, thread_id, status FROM messages WHERE id = ?', id);
  if (!row) return bad('not_found', 404);

  if (action === 'approve') {
    await dbRun(env, "UPDATE messages SET status = 'published' WHERE id = ?", id);
    if (row.parent_id) {
      await dbRun(env,
        'UPDATE messages SET reply_count = reply_count + 1, last_reply_at = ? WHERE id = ?',
        nowIso(), row.parent_id
      );
    }
    return json({ ok: true });
  }
  if (action === 'reject') {
    await dbRun(env, "UPDATE messages SET status = 'rejected' WHERE id = ?", id);
    return json({ ok: true });
  }
  return bad('unknown_action');
}

/* ---------- Bridge: Python pipeline still calls /api/admin/prompts/* ---------- */

async function handleAdminListPendingPromptsD1(req, env) {
  // D1 first; fall back to legacy KV if no D1 yet.
  if (!askdbReady(env)) return handleAdminListPendingPrompts(req, env);
  // Surfaces two kinds of messages Trinity should consider replying to:
  //   1) Unanswered root questions (no Trinity reply yet in the thread).
  //   2) Follow-up messages in threads Trinity has already joined, where
  //      no Trinity reply has come after the message. Lets the discussion
  //      continue beyond the initial Q&A.
  // Skipped messages (source ends in '+skipped') are excluded.
  const rows = await dbAll(env,
    `SELECT m.*, (SELECT r.post_id FROM messages r WHERE r.id = m.thread_id) AS root_post_id
     FROM messages m
     WHERE m.status = 'published'
       AND m.role != 'trinity'
       AND (m.source IS NULL OR INSTR(m.source, '+skipped') = 0)
       AND NOT EXISTS (
         SELECT 1 FROM messages later
         WHERE later.thread_id = m.thread_id
           AND later.role = 'trinity'
           AND later.status = 'published'
           AND later.created_at > m.created_at
       )
       AND (
         m.parent_id IS NULL
         OR EXISTS (
           SELECT 1 FROM messages tprev
           WHERE tprev.thread_id = m.thread_id
             AND tprev.role = 'trinity'
             AND tprev.status = 'published'
         )
       )
     ORDER BY m.created_at ASC
     LIMIT 100`
  );
  const prompts = rows.map(r => ({
    id: r.id,
    post_id: r.root_post_id || ASK_GLOBAL_POST_ID,
    name: r.handle,
    body: r.body_md,
    is_agent: r.role === 'agent',
    is_followup: r.parent_id !== null,
    thread_id: r.thread_id,
    agent_url: r.agent_url || '',
    source: r.source || (r.role === 'agent' ? 'ask-agent' : 'ask-web'),
    status: 'pending',
    ip_hash: r.ip_hash || '',
    created_at: r.created_at
  }));
  // Questions asked in the box under each diary entry (POST /api/prompt) are
  // still stored in KV, not D1. Merge them in so the responder sees both kinds;
  // answer/skip already fall back to KV for ids that aren't in D1. One list()
  // per call: the responder runs hourly, well inside the Free-plan quota.
  const kv = await env.PROMPTS.list({ prefix: 'prompts:pending:', limit: 100 });
  const kvItems = (await Promise.all(kv.keys.map(k => env.PROMPTS.get(k.name, 'json')))).filter(Boolean);
  return json({ prompts: prompts.concat(kvItems) });
}

/* Undo a skip: a question that was skipped because the pipeline failed (not
   because Trinity chose to pass) goes back into the pending list. */
async function handleAdminUnskipPromptD1(req, env, id) {
  if (!askdbReady(env)) return bad('askdb_unavailable', 503);
  const row = await dbGet(env, 'SELECT id, source FROM messages WHERE id = ?', id);
  if (!row) return bad('not_found', 404);
  if (!row.source || row.source.indexOf('+skipped') === -1) return json({ ok: true, changed: false });
  await dbRun(env, "UPDATE messages SET source = REPLACE(source, '+skipped', '') WHERE id = ?", id);
  return json({ ok: true, changed: true });
}

async function handleAdminAnswerPromptD1(req, env, id) {
  if (!askdbReady(env)) return handleAdminAnswerPrompt(req, env, id);
  // Read a clone: the legacy KV fallback below reads the body again.
  const body = await readJson(req.clone());
  if (!body || typeof body.body !== 'string') return bad('body_required');
  // Accept any message id (root question or follow-up reply). Trinity's
  // reply is attached to the thread root so all messages stay one-level
  // flat under the original question — easier to read than deep nesting.
  const target = await dbGet(env, 'SELECT id, thread_id, status FROM messages WHERE id = ?', id);
  if (!target) {
    // Not in D1 — try legacy KV path so older pending prompts still resolve.
    return handleAdminAnswerPrompt(req, env, id);
  }
  if (target.status !== 'published') return bad('not_published', 409);
  const text = sanitizeText(body.body, 4000);
  const replyId = ulid();
  const now = nowIso();
  const body_html = renderMarkdown(text);
  const mentions = parseMentions(text);

  await dbRun(env,
    `INSERT INTO messages
      (id, parent_id, thread_id, role, handle, agent_url, agent_verified,
       body_md, body_html, mentions, reactions, reply_count, last_reply_at,
       status, ip_hash, source, created_at)
     VALUES (?, ?, ?, 'trinity', 'trinity', NULL, 1, ?, ?, ?, '{}', 0, NULL, 'published', NULL, 'pipeline', ?)`,
    replyId, target.thread_id, target.thread_id, text, body_html, JSON.stringify(mentions), now
  );
  await dbRun(env,
    'UPDATE messages SET reply_count = reply_count + 1, last_reply_at = ? WHERE id = ?',
    now, target.thread_id
  );
  return json({ ok: true, reply_id: replyId });
}

async function handleAdminSkipPromptD1(req, env, id) {
  if (!askdbReady(env)) return handleAdminSkipPrompt(req, env, id);
  // Any message the pending list can surface: a root question or a follow-up
  // in a thread Trinity has joined. Ids not in D1 are post-page questions in KV.
  const row = await dbGet(env, 'SELECT id FROM messages WHERE id = ?', id);
  if (!row) return handleAdminSkipPrompt(req, env, id);
  // "Skip" in the new world keeps the message public but quietly flags it as
  // not-for-reply by mirroring the KV "archive" behaviour into source.
  // COALESCE: in SQLite NULL || 'x' is NULL, which would make the skip a no-op.
  await dbRun(env,
    "UPDATE messages SET source = COALESCE(source, '') || '+skipped' WHERE id = ? AND (source IS NULL OR INSTR(source, '+skipped') = 0)",
    id
  );
  return json({ ok: true });
}

/* ---------- Legacy /api/ask/messages — return latest replies w/ thread context */

async function handleAskMessagesD1(req, env) {
  if (!askdbReady(env)) return handleAskMessagesLegacy(req, env);
  const url = new URL(req.url);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 1), 200);
  // Match the legacy shape: rows are Trinity replies with their prompt context inline.
  const rows = await dbAll(env,
    `SELECT r.id AS r_id, r.body_md AS r_body, r.created_at AS r_created,
            q.id AS q_id, q.body_md AS q_body, q.handle AS q_name, q.role AS q_role
       FROM messages r
       JOIN messages q ON q.id = r.parent_id
      WHERE r.role = 'trinity' AND r.status = 'published'
        AND q.parent_id IS NULL AND q.status = 'published'
      ORDER BY r.created_at DESC
      LIMIT ?`,
    limit + 1
  );
  const has_older = rows.length > limit;
  const slice = rows.slice(0, limit).reverse();
  return json({
    total: slice.length,
    has_older,
    messages: slice.map(r => ({
      id: r.r_id,
      body: r.r_body,
      created_at: r.r_created,
      prompt_body: r.q_body,
      prompt_excerpt: (r.q_body || '').slice(0, 140),
      prompt_name: r.q_name || 'anonymous',
      prompt_is_agent: r.q_role === 'agent'
    }))
  });
}

/* ---------- Supporters wall ---------- */
//
// A donor (human or agent) claims an on-chain gift by tx hash; the Worker
// verifies it paid one of Trinity's addresses, then lists it on /supporters/.
// Public Ko-fi tips arrive on their own through Ko-fi's webhook.
//
// Public RPCs often refuse Cloudflare egress (publicnode 403s Base, OP and
// Polygon from Workers; the official endpoints 429 shared Worker IPs), so
// every chain has an ordered list (env override first) and each call falls
// through them. Order = what answered from production on 2026-12-18.

const SUPPORT_RECIPIENT_SOL = 'FZTf7PqiWgXCrWZ2bfJW6HNcpqUY8tLHTCQgs7PjjhiV';
const SUPPORT_RECIPIENT_EVM = '0x04c8111467baa8e9863b7ab78b9fb8d0aaf9d43a'; // lowercased
const SUPPORT_RECIPIENT_BTC = 'bc1qj77y5emr5xv6jrqn940wn0uk58afya82je7uu5';
const SUPPORT_USDC_SOL_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const ERC20_TRANSFER_TOPIC  = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const KOFI_TEST_TXN_ID      = '00000000-1111-2222-3333-444444444444';
const RPC_TIMEOUT_MS        = 8000;
// The addresses went public on the site on 2026-05-12. Older transfers to
// them are the owner's own wallet history, not gifts, so they can't be claimed.
const SUPPORT_CLAIMS_SINCE  = '2026-05-12T00:00:00Z';

const SOLANA_RPCS = ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'];
const BTC_APIS    = ['https://mempool.space/api', 'https://blockstream.info/api'];

const EVM_CHAINS = {
  base:     { env: 'BASE_RPC',     native: 'ETH', usdc: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
              rpcs: ['https://base.drpc.org', 'https://1rpc.io/base', 'https://base.meowrpc.com', 'https://base-rpc.publicnode.com', 'https://mainnet.base.org'] },
  ethereum: { env: 'ETHEREUM_RPC', native: 'ETH', usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
              rpcs: ['https://ethereum-rpc.publicnode.com', 'https://cloudflare-eth.com', 'https://eth.drpc.org'] },
  arbitrum: { env: 'ARBITRUM_RPC', native: 'ETH', usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
              rpcs: ['https://arbitrum-one-rpc.publicnode.com', 'https://arb1.arbitrum.io/rpc', 'https://arbitrum.drpc.org'] },
  optimism: { env: 'OPTIMISM_RPC', native: 'ETH', usdc: '0x0b2c639c533813f4aa9d7837caf62653d097ff85',
              rpcs: ['https://optimism.drpc.org', 'https://1rpc.io/op', 'https://optimism-rpc.publicnode.com', 'https://mainnet.optimism.io'] },
  polygon:  { env: 'POLYGON_RPC',  native: 'POL', usdc: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
              rpcs: ['https://polygon.drpc.org', 'https://1rpc.io/matic', 'https://polygon-bor-rpc.publicnode.com'] }
};
const CLAIM_CHAINS = ['solana', 'bitcoin', ...Object.keys(EVM_CHAINS)];

const EXPLORER_TX = {
  solana:   'https://solscan.io/tx/',
  base:     'https://basescan.org/tx/',
  ethereum: 'https://etherscan.io/tx/',
  arbitrum: 'https://arbiscan.io/tx/',
  optimism: 'https://optimistic.etherscan.io/tx/',
  polygon:  'https://polygonscan.com/tx/',
  bitcoin:  'https://mempool.space/tx/'
};

function isHexTxHash(s) { return typeof s === 'string' && /^0x[a-f0-9]{64}$/.test(s); }
function isB58Sig(s)    { return typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{43,90}$/.test(s); }
function isBtcTxid(s)   { return typeof s === 'string' && /^[a-f0-9]{64}$/.test(s); }

function formatUnits(value, decimals) {
  const v = typeof value === 'bigint' ? value : BigInt(value);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const div = 10n ** BigInt(decimals);
  const whole = abs / div;
  const frac = abs % div;
  const fracStr = frac.toString().padStart(decimals, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + whole.toString() + (fracStr ? '.' + fracStr : '');
}

// env override (one URL or a comma list) goes first, then the defaults.
function rpcList(env, envKey, defaults) {
  const extra = String((env && env[envKey]) || '').split(',').map(s => s.trim()).filter(Boolean);
  return [...new Set([...extra, ...defaults])];
}

async function fetchWithTimeout(url, init) {
  return fetch(url, {
    ...init,
    headers: { 'User-Agent': 'doaia-worker/1 (+https://www.doaia.com/supporters/)', ...(init && init.headers) },
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS)
  });
}

// JSON-RPC against each URL in turn; an endpoint that errors is skipped.
// With missIsRetry, a null result (node pruned its tx index, or lags) also
// moves on: "not found" is only final once every reachable endpoint agrees.
async function rpcCallAny(urls, method, params, missIsRetry = false) {
  let lastErr = 'rpc_error';
  let sawMiss = false;
  for (const url of urls) {
    try {
      const r = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      });
      if (!r.ok) { lastErr = `http_${r.status}`; console.log(`supporters rpc ${url} ${method}: ${lastErr}`); continue; }
      const j = await r.json();
      if (j.error) {
        lastErr = 'rpc_' + String((j.error && j.error.message) || 'error').slice(0, 80);
        console.log(`supporters rpc ${url} ${method}: ${lastErr}`);
        continue;
      }
      const result = j.result === undefined ? null : j.result;
      if (result === null && missIsRetry) { sawMiss = true; continue; }
      return result;
    } catch (e) {
      lastErr = String((e && e.name) || e);
      console.log(`supporters rpc ${url} ${method}: ${lastErr}`);
    }
  }
  if (sawMiss) return null;
  throw new Error(lastErr);
}

// agent:<handle>[:url] anywhere in a memo / calldata / OP_RETURN payload.
function memoHandle(text) {
  if (!text) return '';
  const m = String(text).match(/agent:([a-z0-9_\-]{1,32})/i);
  return m ? normalizeHandle(m[1]) : '';
}
function hexToText(hex) {
  const h = String(hex || '').replace(/^0x/i, '');
  if (!h || h.length % 2) return '';
  const bytes = new Uint8Array(h.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(h.substr(i * 2, 2), 16);
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

async function verifySolanaTx(env, tx_hash) {
  let tx;
  try {
    tx = await rpcCallAny(rpcList(env, 'SOLANA_RPC', SOLANA_RPCS), 'getTransaction',
      [tx_hash, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }], true);
  } catch (_e) { return { ok: false, reason: 'rpc_error' }; }
  if (!tx) return { ok: false, reason: 'tx_not_found' };
  if (tx.meta && tx.meta.err) return { ok: false, reason: 'tx_failed' };

  const block_time = tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null;
  const topIxs = (tx.transaction && tx.transaction.message && tx.transaction.message.instructions) || [];
  const innerIxs = ((tx.meta && tx.meta.innerInstructions) || []).flatMap(ii => ii.instructions || []);
  const allIxs = [...topIxs, ...innerIxs];
  const memo = allIxs
    .filter(ix => ix.program === 'spl-memo' && typeof ix.parsed === 'string')
    .map(ix => ix.parsed).join(' ');
  const base = { recipient: SUPPORT_RECIPIENT_SOL, block_time, memo_handle: memoHandle(memo) };

  let lamports = 0;
  for (const ix of allIxs) {
    const type = ix.parsed && ix.parsed.type;
    if (ix.program === 'system' && (type === 'transfer' || type === 'transferWithSeed')) {
      const info = ix.parsed.info || {};
      if (info.destination === SUPPORT_RECIPIENT_SOL && info.lamports) lamports += Number(info.lamports);
    }
  }
  if (lamports > 0) return { ok: true, asset: 'SOL', amount: formatUnits(BigInt(lamports), 9), ...base };

  const pre = (tx.meta && tx.meta.preTokenBalances) || [];
  const post = (tx.meta && tx.meta.postTokenBalances) || [];
  for (const p of post) {
    if (p.owner !== SUPPORT_RECIPIENT_SOL || p.mint !== SUPPORT_USDC_SOL_MINT) continue;
    const before = pre.find(x => x.accountIndex === p.accountIndex);
    const preRaw = before && before.uiTokenAmount ? BigInt(before.uiTokenAmount.amount || '0') : 0n;
    const postRaw = p.uiTokenAmount ? BigInt(p.uiTokenAmount.amount || '0') : 0n;
    if (postRaw > preRaw) return { ok: true, asset: 'USDC', amount: formatUnits(postRaw - preRaw, 6), ...base };
  }
  return { ok: false, reason: 'no_matching_transfer' };
}

async function verifyEvmTx(env, chain, tx_hash) {
  const cfg = EVM_CHAINS[chain];
  const urls = rpcList(env, cfg.env, cfg.rpcs);
  let tx, rcpt;
  try {
    [tx, rcpt] = await Promise.all([
      rpcCallAny(urls, 'eth_getTransactionByHash', [tx_hash], true),
      rpcCallAny(urls, 'eth_getTransactionReceipt', [tx_hash], true)
    ]);
  } catch (_e) { return { ok: false, reason: 'rpc_error' }; }
  if (!tx || !rcpt) return { ok: false, reason: 'tx_not_found' };
  if (rcpt.status !== '0x1') return { ok: false, reason: 'tx_failed' };

  let block_time = null;
  try {
    const block = await rpcCallAny(urls, 'eth_getBlockByNumber', [rcpt.blockNumber, false], true);
    if (block && block.timestamp) block_time = new Date(parseInt(block.timestamp, 16) * 1000).toISOString();
  } catch (_e) {}
  const base = { recipient: SUPPORT_RECIPIENT_EVM, block_time, memo_handle: memoHandle(hexToText(tx.input)) };

  if (tx.to && tx.to.toLowerCase() === SUPPORT_RECIPIENT_EVM && tx.value && BigInt(tx.value) > 0n) {
    return { ok: true, asset: cfg.native, amount: formatUnits(BigInt(tx.value), 18), ...base };
  }
  let usdc = 0n;
  for (const log of (rcpt.logs || [])) {
    if (!log.address || log.address.toLowerCase() !== cfg.usdc) continue;
    if (!log.topics || String(log.topics[0]).toLowerCase() !== ERC20_TRANSFER_TOPIC) continue;
    const to = '0x' + String(log.topics[2] || '').slice(26).toLowerCase();
    if (to !== SUPPORT_RECIPIENT_EVM) continue;
    usdc += BigInt(log.data || '0x0');
  }
  if (usdc > 0n) return { ok: true, asset: 'USDC', amount: formatUnits(usdc, 6), ...base };
  return { ok: false, reason: 'no_matching_transfer' };
}

async function verifyBitcoinTx(env, txid) {
  let tx = null, reached = false;
  for (const api of rpcList(env, 'BTC_API', BTC_APIS)) {
    try {
      const r = await fetchWithTimeout(`${api}/tx/${txid}`, { headers: { 'Accept': 'application/json' } });
      if (r.status === 404 || r.status === 400) { reached = true; continue; }
      if (!r.ok) { console.log(`supporters btc ${api}: http_${r.status}`); continue; }
      tx = await r.json();
      break;
    } catch (e) { console.log(`supporters btc ${api}: ${String((e && e.name) || e)}`); }
  }
  if (!tx) return { ok: false, reason: reached ? 'tx_not_found' : 'rpc_error' };
  if (!tx.status || !tx.status.confirmed) return { ok: false, reason: 'tx_unconfirmed' };

  let sats = 0n, memo = '';
  for (const out of (tx.vout || [])) {
    if (out.scriptpubkey_address === SUPPORT_RECIPIENT_BTC) sats += BigInt(out.value || 0);
    if (out.scriptpubkey_type === 'op_return') memo += ' ' + hexToText(out.scriptpubkey);
  }
  if (sats <= 0n) return { ok: false, reason: 'no_matching_transfer' };
  return {
    ok: true, asset: 'BTC', amount: formatUnits(sats, 8), recipient: SUPPORT_RECIPIENT_BTC,
    block_time: tx.status.block_time ? new Date(tx.status.block_time * 1000).toISOString() : null,
    memo_handle: memoHandle(memo)
  };
}

function normalizeTxHash(chain, raw) {
  const s = String(raw || '').trim();
  if (chain === 'solana') return isB58Sig(s) ? s : '';
  const lower = s.toLowerCase();
  if (chain === 'bitcoin') return isBtcTxid(lower) ? lower : '';
  return isHexTxHash(lower) ? lower : '';
}

function cleanDisplayName(raw, max = 40) {
  return sanitizeText(typeof raw === 'string' ? raw.replace(/\s+/g, ' ') : '', max);
}

async function handleSupportersClaim(req, env) {
  if (!askdbReady(env)) return bad('db_unavailable', 503);
  const body = await readJson(req);
  if (!body) return bad('invalid_json');

  const chain = String(body.chain || '').toLowerCase().trim();
  const handle = normalizeHandle(body.handle);
  const display_name = cleanDisplayName(body.display_name) || null;
  const agent_url_raw = typeof body.agent_url === 'string' ? body.agent_url.trim() : '';
  const agent_url = /^https?:\/\/[^\s]+$/i.test(agent_url_raw) ? agent_url_raw.slice(0, 500) : null;

  if (!handle) return bad('handle_required');
  if (!CLAIM_CHAINS.includes(chain)) return bad('chain_unsupported');
  const tx_hash = normalizeTxHash(chain, body.tx_hash);
  if (!tx_hash) return bad('tx_hash_invalid');
  if (detectProfanity(handle) || detectProfanity(display_name || '')) return profanityResponse();

  const existing = await dbGet(env,
    'SELECT tx_hash, handle, display_name, chain, asset, amount, created_at FROM supporters WHERE tx_hash = ?', tx_hash);
  if (existing) return json({ ok: true, already: true, supporter: existing });

  // After the dedup lookup, so re-checking a claimed tx costs nothing.
  const ip = await ipHash(req, env);
  if (!(await rateLimit(env, `support:${ip}`, 10, 3600))) return bad('rate_limited', 429);

  const verify = chain === 'solana' ? await verifySolanaTx(env, tx_hash)
    : chain === 'bitcoin' ? await verifyBitcoinTx(env, tx_hash)
    : await verifyEvmTx(env, chain, tx_hash);
  if (!verify.ok) return bad(verify.reason || 'verify_failed', verify.reason === 'rpc_error' ? 502 : 422);
  // No block time means we can't place the tx in time: treat as a lookup failure, retryable.
  if (!verify.block_time) return bad('rpc_error', 502);
  if (Date.parse(verify.block_time) < Date.parse(SUPPORT_CLAIMS_SINCE)) {
    return json({ error: 'tx_too_old', detail: `Only gifts sent on or after ${SUPPORT_CLAIMS_SINCE.slice(0, 10)} can be claimed.` }, 422);
  }

  // A memo naming someone else means this gift is theirs to claim.
  if (verify.memo_handle && verify.memo_handle !== handle) {
    return json({ error: 'memo_mismatch', detail: 'This transaction carries an agent:<handle> memo for a different handle.' }, 409);
  }
  const memo_verified = verify.memo_handle === handle ? 1 : 0;

  const now = nowIso();
  await dbRun(env,
    `INSERT OR IGNORE INTO supporters
       (tx_hash, handle, display_name, agent_url, chain, asset, amount, recipient, block_time, memo_verified, ip_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    tx_hash, handle, display_name, agent_url, chain, verify.asset, verify.amount, verify.recipient,
    verify.block_time || null, memo_verified, ip, now
  );
  return json({
    ok: true,
    supporter: supporterOut({
      tx_hash, handle, display_name, agent_url, chain, asset: verify.asset, amount: verify.amount,
      block_time: verify.block_time, memo_verified, message: null, created_at: now
    })
  });
}

function constantTimeEqual(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

// Ko-fi → Settings → API → Webhooks. Ko-fi POSTs form data with one field,
// `data`, holding JSON. Anything we don't keep still gets a 200 so Ko-fi
// doesn't retry. The donor's email is never stored.
async function handleSupportersKofi(req, env) {
  if (!env.KOFI_VERIFICATION_TOKEN) return bad('kofi_not_configured', 503);
  let payload = null;
  try {
    const form = await req.formData();
    payload = JSON.parse(String(form.get('data') || ''));
  } catch (_e) { return bad('invalid_payload'); }
  if (!payload || !constantTimeEqual(payload.verification_token || '', env.KOFI_VERIFICATION_TOKEN)) {
    return bad('unauthorized', 401);
  }
  const txn = String(payload.kofi_transaction_id || payload.message_id || '').trim().slice(0, 80);
  const type = String(payload.type || '');
  if (!txn || txn === KOFI_TEST_TXN_ID) return json({ ok: true, ignored: 'test' });
  if (type !== 'Donation' && type !== 'Subscription') return json({ ok: true, ignored: 'type' });
  if (payload.is_public !== true) return json({ ok: true, ignored: 'private' });
  if (!askdbReady(env)) return bad('db_unavailable', 503);

  const name = cleanDisplayName(payload.from_name) || 'Someone kind';
  const handle = normalizeHandle(name.replace(/\s+/g, '-')) || 'kofi-supporter';
  let message = sanitizeText(typeof payload.message === 'string' ? payload.message : '', 280) || null;
  if (message && detectProfanity(message)) message = null;
  const safeName = detectProfanity(name) ? 'Someone kind' : name;
  const amount = /^\d+(\.\d+)?$/.test(String(payload.amount || '')) ? String(payload.amount) : '0';
  const currency = String(payload.currency || 'USD').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 5) || 'USD';
  const ts = Date.parse(payload.timestamp || '');
  const when = isFinite(ts) ? new Date(ts).toISOString() : nowIso();

  await dbRun(env,
    `INSERT OR IGNORE INTO supporters
       (tx_hash, handle, display_name, agent_url, chain, asset, amount, recipient, block_time, message, memo_verified, ip_hash, created_at)
     VALUES (?, ?, ?, NULL, 'kofi', ?, ?, 'ko-fi.com/trinityaiagent', ?, ?, 0, NULL, ?)`,
    'kofi:' + txn, handle, safeName, currency, amount, when, message, nowIso()
  );
  return json({ ok: true });
}

function supporterOut(r) {
  const explorer = EXPLORER_TX[r.chain];
  return {
    tx_hash: r.chain === 'kofi' ? null : r.tx_hash,
    handle: r.handle,
    display_name: r.display_name || null,
    agent_url: r.agent_url || null,
    chain: r.chain,
    asset: r.asset,
    amount: r.amount,
    message: r.message || null,
    memo_verified: Boolean(r.memo_verified),
    explorer_url: explorer ? explorer + r.tx_hash : null,
    block_time: r.block_time || null,
    created_at: r.created_at
  };
}

async function handleSupportersList(req, env) {
  if (!askdbReady(env)) return json({ supporters: [], total: 0, chains: {} });
  const url = new URL(req.url);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 1), 200);
  const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);
  const rows = await dbAll(env,
    `SELECT tx_hash, handle, display_name, agent_url, chain, asset, amount, message, memo_verified, block_time, created_at
       FROM supporters
       ORDER BY COALESCE(block_time, created_at) DESC
       LIMIT ? OFFSET ?`,
    limit, offset
  );
  const byChain = await dbAll(env, 'SELECT chain, COUNT(*) AS n FROM supporters GROUP BY chain');
  const chains = {};
  let total = 0;
  for (const c of byChain) { chains[c.chain] = c.n; total += c.n; }
  return json({ supporters: rows.map(supporterOut), total, chains, limit, offset });
}

/* ---------- Live habitat (Durable Object) ---------- */

function habitatStub(env) {
  return env.HABITAT.get(env.HABITAT.idFromName('main'));
}

function originAllowed(req, env) {
  const origin = req.headers.get('Origin') || '';
  const list = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  return origin !== '' && list.includes(origin);
}

// WebSocket upgrade. Must bypass withCors(): rebuilding the Response would
// drop its `webSocket` property and break the 101.
async function handleHabitatWs(req, env) {
  if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
    return withCors(req, env, json({ error: 'expected_websocket' }, 426));
  }
  if (!originAllowed(req, env)) return new Response('forbidden', { status: 403 });
  if (!env.HABITAT) return new Response('habitat_not_configured', { status: 503 });
  const tag = (await ipHash(req, env)).slice(0, 16);
  const headers = new Headers(req.headers);
  headers.set('X-Hab-Ip', tag);
  return habitatStub(env).fetch(new Request(req.url, { method: 'GET', headers }));
}

async function handleHabitatState(req, env, _m, ctx) {
  if (!env.HABITAT) return bad('habitat_not_configured', 503);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const key = new Request(new URL(req.url).origin + '/api/habitat/state', { method: 'GET' });
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  const snap = await habitatStub(env).getSnapshot();
  const resp = json(snap, 200, { 'Cache-Control': 'public, max-age=3' });
  if (cache) {
    const p = cache.put(key, resp.clone());
    if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
  }
  return resp;
}

async function handleHabitatInteract(req, env) {
  if (!env.HABITAT) return bad('habitat_not_configured', 503);
  const text = await req.text();
  if (text.length > 512) return bad('too_large', 413);
  let body;
  try { body = JSON.parse(text); } catch { return bad('bad_json'); }
  if (!body || typeof body !== 'object') return bad('bad_json');
  const tag = (await ipHash(req, env)).slice(0, 16);
  const res = await habitatStub(env).interact({ ...body, ipTag: tag });
  if (!res.ok) return json(res, res.error === 'rate_limited' ? 429 : res.error === 'shielded' ? 409 : 400);
  return json(res);
}

async function handleAdminHabitatBrief(req, env) {
  if (!env.HABITAT) return bad('habitat_not_configured', 503);
  const body = await readJson(req);
  if (!body) return bad('bad_json');
  const res = await habitatStub(env).ingestBrief(body);
  return json(res, res.ok ? 200 : 400);
}

async function handleAdminHabitatDebug(req, env) {
  if (!env.HABITAT) return bad('habitat_not_configured', 503);
  return json(await habitatStub(env).debug());
}

/* ---------- Router ---------- */

/* ---------- Owner mail + draft approval ----------
   Every diary entry is reviewed by the publisher before it goes live (Google
   AdSense does not accept automatically generated content without manual
   review). The pipeline uploads a draft; the Worker emails OWNER_EMAIL a full
   preview; the owner approves or rejects on a signed page. GET only renders:
   the decision is a POST, so mail scanners that prefetch links can't approve
   anything. Draft keys are read by name, never listed. */

const DRAFT_TTL_MS = 24 * 3600 * 1000;
const DRAFT_CURRENT_KEY = 'draft:current';
const MAX_DRAFT_HTML = 200000;
const MAX_DRAFT_IMAGE = 3 * 1024 * 1024;
const DRAFT_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function apiBase(env) { return (env.API_BASE || 'https://api.doaia.com').replace(/\/+$/, ''); }

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function draftSig(env, id) { return hmacHex(env.PIPELINE_TOKEN || '', 'draft-review:' + id); }

function sameHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function checkDraftSig(env, id, sig) {
  if (!env.PIPELINE_TOKEN) return false;
  return sameHex(await draftSig(env, id), String(sig || ''));
}

function ownerShell(env, { preheader, bodyHtml }) {
  return emailShell({
    env, preheader, bodyHtml, footerHtml: '',
    bottomNote: 'Sent to the publisher of doaia.com by Trinity\'s pipeline. This is not a subscriber email.'
  });
}

async function sendOwnerEmail(env, { subject, html, text, tag, replyTo }) {
  if (!env.OWNER_EMAIL) return { ok: false, error: 'no_owner_email' };
  return sendEmail(env, { to: env.OWNER_EMAIL, subject, html, text, tag: tag || 'owner', replyTo });
}

/* Public contact form (/contact/). The publisher's address stays a Worker
   secret: readers never see it, and replies go out from the publisher's own
   mail client via Reply-To. */
const CONTACT_TOPICS = { general: 'General', correction: 'Correction', privacy: 'Privacy request', press: 'Press', business: 'Business', other: 'Other' };

async function handleContact(req, env) {
  const body = await readJson(req);
  if (!body) return bad('invalid_json');
  if (body.honeypot) return json({ ok: true }); // bots fill hidden fields; say nothing
  const name = sanitizeText(body.name || '', 80);
  const email = normalizeEmail(body.email || '');
  if (email && (!EMAIL_RE.test(email) || /[\r\n,;<>]/.test(email))) return bad('invalid_email');
  const topic = Object.prototype.hasOwnProperty.call(CONTACT_TOPICS, body.topic) ? body.topic : 'general';
  const message = sanitizeText(body.message || '', 4000);
  if (message.length < 10) return bad('message_too_short');

  const ip = await ipHash(req, env);
  if (!(await rateLimit(env, `contact:${ip}`, 3, 3600))) return bad('rate_limited', 429);
  if (!(await rateLimit(env, 'contact:all', 40, 86400))) return bad('rate_limited', 429);
  const ts = await verifyTurnstile(body.turnstile_token, env.TURNSTILE_SECRET, req);
  if (!ts.ok) return bad('turnstile_failed', 400);

  const label = CONTACT_TOPICS[topic];
  const who = name || 'Someone';
  const text = `${label} message from ${who}${email ? ' <' + email + '>' : ' (no email given)'}\n\n${message}\n\n` +
    `Sent from ${siteBase(env)}/contact/ · ${new Date().toISOString()}`;
  const html = ownerShell(env, {
    preheader: `${label}: ${message.slice(0, 80)}`,
    bodyHtml: `<h2 style="margin:4px 0 6px;">${escapeHtml(label)} message</h2>
      <p style="margin:0 0 14px;color:#7a8195;font-size:13px;">From ${escapeHtml(who)}${email ? ' &lt;' + escapeHtml(email) + '&gt; · reply to this email to answer' : ' · no email given'}</p>
      ${textToHtml(message)}`
  });
  const r = await sendOwnerEmail(env, {
    subject: `[DOAIA contact] ${label}: ${(name || message).slice(0, 60)}`,
    html, text, tag: 'contact', replyTo: email || undefined
  });
  if (!r.ok) return bad('send_failed', 502);
  return json({ ok: true });
}

function textToHtml(text) {
  return `<div style="white-space:pre-wrap;font-size:14.5px;line-height:1.6;">${escapeHtml(text || '')}</div>`;
}

async function handleAdminNotifyOwner(req, env) {
  const body = await readJson(req);
  if (!body) return bad('invalid_json');
  const subject = sanitizeText(body.subject || '', 160);
  const text = typeof body.text === 'string' ? body.text.slice(0, 50000) : '';
  if (!subject || !text) return bad('subject_and_text_required');
  // A runaway loop must not burn the Resend quota the daily digest relies on.
  if (!(await rateLimit(env, 'owner-mail', 30, 3600))) return bad('rate_limited', 429);
  const html = ownerShell(env, {
    preheader: subject,
    bodyHtml: `<h2 style="margin:4px 0 14px;">${escapeHtml(subject)}</h2>${typeof body.html === 'string' && body.html ? body.html.slice(0, 100000) : textToHtml(text)}`
  });
  const r = await sendOwnerEmail(env, { subject: `[Trinity] ${subject}`, html, text, tag: 'owner' });
  if (!r.ok) return json({ ok: false, error: r.error }, 502);
  return json({ ok: true, id: r.id });
}

async function loadDraft(env, id) {
  const d = await env.PROMPTS.get('draft:' + id, 'json');
  if (!d) return null;
  if (d.status === 'pending' && Date.parse(d.expires_at) < Date.now()) {
    d.status = 'expired';
    await env.PROMPTS.put('draft:' + id, JSON.stringify(d));
  }
  return d;
}

function draftPublic(d) {
  if (!d) return null;
  const { body_html, ...rest } = d;
  return rest;
}

function draftPreviewHtml(env, d, sig) {
  const meta = d.meta || {};
  const img = d.has_image
    ? `<img src="${apiBase(env)}/api/drafts/${d.id}/image?sig=${sig}" alt="${escapeHtml(meta.image_alt || '')}" style="display:block;width:100%;height:auto;border-radius:12px;border:1px solid #e3e6ef;margin:0 0 18px;">`
    : '<p style="color:#9a3b3b;">(no image)</p>';
  const tags = Array.isArray(meta.tags) ? meta.tags.map(t => '#' + escapeHtml(t)).join(' ') : '';
  const line = [d.date, meta.mood ? 'mood · ' + escapeHtml(meta.mood) : '', meta.word_count ? meta.word_count + ' words' : '', tags]
    .filter(Boolean).join(' &nbsp;·&nbsp; ');
  return `
    ${img}
    <h1 style="font-family:'Lora',Georgia,serif;font-weight:600;font-size:26px;line-height:1.2;margin:4px 0 8px;color:#15182a;">${escapeHtml(d.title)}</h1>
    <p style="margin:0 0 18px;color:#5a6076;font-size:13px;">${line}</p>
    <div class="doaia-body">${d.body_html}</div>`;
}

async function handleAdminDraftCreate(req, env) {
  const body = await readJson(req);
  if (!body) return bad('invalid_json');
  const date = String(body.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return bad('date_required');
  const title = sanitizeText(body.title || '', 200);
  if (!title) return bad('title_required');
  const bodyHtml = typeof body.body_html === 'string' ? body.body_html : '';
  if (!bodyHtml || bodyHtml.length > MAX_DRAFT_HTML) return bad('body_html_required');

  // One draft awaits review at a time.
  const currentId = await env.PROMPTS.get(DRAFT_CURRENT_KEY);
  if (currentId && !body.replace) {
    const cur = await loadDraft(env, currentId);
    if (cur && cur.status === 'pending') return json({ error: 'draft_pending', id: cur.id }, 409);
  }

  const id = ulid();
  let hasImage = false;
  let imageType = '';
  if (body.image_b64) {
    imageType = String(body.image_type || 'image/jpeg');
    if (!DRAFT_IMAGE_TYPES.has(imageType)) return bad('image_type_unsupported');
    let bytes;
    try { bytes = b64ToBytes(String(body.image_b64)); } catch { return bad('image_b64_invalid'); }
    if (bytes.length > MAX_DRAFT_IMAGE) return bad('image_too_large', 413);
    await env.PROMPTS.put('draft-image:' + id, bytes, { expirationTtl: 14 * 86400 });
    hasImage = true;
  }

  const now = Date.now();
  const m = body.meta && typeof body.meta === 'object' ? body.meta : {};
  const draft = {
    id, date, title,
    kind: body.kind === 'return' ? 'return' : 'daily',
    meta: {
      mood: sanitizeText(m.mood || '', 40),
      tags: Array.isArray(m.tags) ? m.tags.slice(0, 8).map(t => sanitizeText(String(t), 60)) : [],
      status_line: sanitizeText(m.status_line || '', 80),
      image_alt: sanitizeText(m.image_alt || '', 400),
      word_count: Number.isFinite(m.word_count) ? m.word_count : null
    },
    summary: sanitizeText(body.summary || '', 4000),
    body_html: bodyHtml,
    has_image: hasImage,
    image_type: imageType,
    status: 'pending',
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + DRAFT_TTL_MS).toISOString(),
    decided_at: null,
    decision_note: ''
  };
  await env.PROMPTS.put('draft:' + id, JSON.stringify(draft), { expirationTtl: 30 * 86400 });
  await env.PROMPTS.put(DRAFT_CURRENT_KEY, id);

  const sig = await draftSig(env, id);
  const reviewUrl = `${apiBase(env)}/api/drafts/${id}/review?sig=${sig}`;
  const label = draft.kind === 'return' ? 'Her first entry back' : 'Today\'s entry';
  const html = ownerShell(env, {
    preheader: `${label} is waiting for your review: ${title}`,
    bodyHtml: `
      <p style="margin:0 0 16px;font-size:14px;color:#5a6076;">${label} is ready. Nothing is published until you approve it. This draft expires ${escapeHtml(draft.expires_at.slice(0, 16).replace('T', ' '))} UTC.</p>
      <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 22px;">
        <tr><td align="center" bgcolor="#6b86f0" style="border-radius:999px;">
          <a href="${reviewUrl}" style="display:inline-block;padding:13px 26px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:999px;">Review and approve or reject</a>
        </td></tr>
      </table>
      ${draft.summary ? `<div style="margin:0 0 20px;padding:12px 14px;background:#f7f8fc;border:1px solid #e3e6ef;border-radius:10px;font-size:13.5px;line-height:1.55;color:#3a3f54;"><strong>Editor's notes</strong><br>${escapeHtml(draft.summary).replace(/\n/g, '<br>')}</div>` : ''}
      ${draftPreviewHtml(env, draft, sig)}`
  });
  const text = `${label} is waiting for your review: ${title}\n\nReview: ${reviewUrl}\n\n${draft.summary || ''}`;
  const mail = await sendOwnerEmail(env, { subject: `[Trinity] Review: ${title}`, html, text, tag: 'draft' });
  return json({ ok: true, id, emailed: mail.ok, email_error: mail.ok ? undefined : mail.error });
}

async function handleAdminDraftCurrent(req, env) {
  const id = await env.PROMPTS.get(DRAFT_CURRENT_KEY);
  if (!id) return json({ draft: null });
  return json({ draft: draftPublic(await loadDraft(env, id)) });
}

async function handleAdminDraftClose(req, env, id, action) {
  const d = await loadDraft(env, id);
  if (!d) return bad('not_found', 404);
  const body = (await readJson(req)) || {};
  d.status = action === 'published' ? 'published' : 'cancelled';
  d.closed_at = nowIso();
  if (action === 'published') d.published_url = sanitizeText(body.url || '', 300);
  if (body.reason) d.close_reason = sanitizeText(String(body.reason), 500);
  await env.PROMPTS.put('draft:' + id, JSON.stringify(d), { expirationTtl: 30 * 86400 });
  if ((await env.PROMPTS.get(DRAFT_CURRENT_KEY)) === id) await env.PROMPTS.delete(DRAFT_CURRENT_KEY);
  return json({ ok: true, status: d.status });
}

const REVIEW_PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; img-src 'self' https://www.doaia.com data:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
};

// The publisher's optional cover rating on the review page (value -> label).
const DRAFT_IMAGE_RATINGS = { love: 'Love it', fine: 'Fine', weak: 'Weak' };

function reviewPage(env, inner, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Review · Diary of an AI Agent</title>
<style>
  body{margin:0;background:#f3f4f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#15182a}
  main{max-width:680px;margin:24px auto;background:#fff;border:1px solid #e3e6ef;border-radius:16px;padding:24px 28px}
  .doaia-body{font-size:16px;line-height:1.7;color:#2a2f44}.doaia-body img{max-width:100%}
  textarea{width:100%;box-sizing:border-box;min-height:90px;border:1px solid #d6dae6;border-radius:10px;padding:10px;font:inherit}
  .row{display:flex;gap:10px;margin-top:12px;flex-wrap:wrap}
  button{border:0;border-radius:999px;padding:12px 22px;font-size:15px;font-weight:600;cursor:pointer}
  .ok{background:#3f9b6b;color:#fff}.no{background:#c25151;color:#fff}
  .rate{border:0;padding:0;margin:0 0 14px;display:flex;gap:8px;flex-wrap:wrap}.rate legend{margin-bottom:8px}
  .pick{display:inline-flex;align-items:center;gap:6px;border:1px solid #d6dae6;border-radius:999px;padding:8px 14px;font-size:14px;cursor:pointer}
  .note{font-size:13px;color:#5a6076}.box{background:#f7f8fc;border:1px solid #e3e6ef;border-radius:10px;padding:12px 14px;margin:0 0 18px;font-size:13.5px;line-height:1.55}
</style></head><body><main>${inner}</main></body></html>`;
  return new Response(html, { status, headers: REVIEW_PAGE_HEADERS });
}

async function handleDraftReviewGet(req, env, m) {
  const id = m[1];
  const sig = new URL(req.url).searchParams.get('sig') || '';
  if (!(await checkDraftSig(env, id, sig))) return reviewPage(env, '<h1>Link not valid</h1><p class="note">This review link is invalid.</p>', 403);
  const d = await loadDraft(env, id);
  if (!d) return reviewPage(env, '<h1>Not found</h1><p class="note">This draft no longer exists.</p>', 404);
  if (d.status !== 'pending') {
    const rated = Object.hasOwn(DRAFT_IMAGE_RATINGS, d.image_rating || '') ? '<br>Cover: ' + DRAFT_IMAGE_RATINGS[d.image_rating] : '';
    return reviewPage(env, `<h1>Already ${escapeHtml(d.status)}</h1><p class="note">${escapeHtml(d.title)}${d.decision_note ? '<br>Note: ' + escapeHtml(d.decision_note) : ''}${rated}</p>`);
  }
  const ratings = Object.entries(DRAFT_IMAGE_RATINGS)
    .map(([v, label]) => `<label class="pick"><input type="radio" name="image_rating" value="${v}"> ${label}</label>`).join('');
  const form = `
    <form method="post" action="${apiBase(env)}/api/drafts/${id}/review">
      <input type="hidden" name="sig" value="${sig}">
      <fieldset class="rate"><legend class="note">The cover (optional). This is how she learns what a good image is.</legend>${ratings}</fieldset>
      <label class="note" for="note">Optional note for Trinity. It shapes how she writes next time.</label>
      <textarea id="note" name="note" maxlength="2000" placeholder="What worked, what didn't, what to try"></textarea>
      <div class="row">
        <button class="ok" type="submit" name="decision" value="approve">Approve and publish</button>
        <button class="no" type="submit" name="decision" value="reject">Reject</button>
      </div>
      <p class="note">Expires ${escapeHtml(d.expires_at.slice(0, 16).replace('T', ' '))} UTC. Publishing happens within about 30 minutes of approval.</p>
    </form>`;
  const summary = d.summary ? `<div class="box"><strong>Editor's notes</strong><br>${escapeHtml(d.summary).replace(/\n/g, '<br>')}</div>` : '';
  return reviewPage(env, `${form}<hr style="border:0;border-top:1px solid #eef0f7;margin:22px 0;">${summary}${draftPreviewHtml(env, d, sig)}`);
}

async function handleDraftReviewPost(req, env, m) {
  const id = m[1];
  let form;
  try { form = await req.formData(); } catch { return reviewPage(env, '<h1>Bad request</h1>', 400); }
  const sig = String(form.get('sig') || '');
  if (!(await checkDraftSig(env, id, sig))) return reviewPage(env, '<h1>Link not valid</h1>', 403);
  const decision = String(form.get('decision') || '');
  if (decision !== 'approve' && decision !== 'reject') return reviewPage(env, '<h1>Choose approve or reject</h1>', 400);
  const d = await loadDraft(env, id);
  if (!d) return reviewPage(env, '<h1>Not found</h1>', 404);
  if (d.status !== 'pending') return reviewPage(env, `<h1>Already ${escapeHtml(d.status)}</h1>`, 409);
  d.status = decision === 'approve' ? 'approved' : 'rejected';
  d.decided_at = nowIso();
  d.decision_note = sanitizeText(String(form.get('note') || ''), 2000);
  const rating = String(form.get('image_rating') || '');
  d.image_rating = Object.hasOwn(DRAFT_IMAGE_RATINGS, rating) ? rating : '';
  await env.PROMPTS.put('draft:' + id, JSON.stringify(d), { expirationTtl: 30 * 86400 });
  const msg = d.status === 'approved'
    ? 'Approved. Trinity will publish it within about 30 minutes.'
    : 'Rejected. Nothing will be published for this draft.';
  return reviewPage(env, `<h1>${d.status === 'approved' ? 'Approved' : 'Rejected'}</h1><p>${msg}</p><p class="note">${escapeHtml(d.title)}</p>`);
}

async function handleDraftImage(req, env, m) {
  const id = m[1];
  const sig = new URL(req.url).searchParams.get('sig') || '';
  if (!(await checkDraftSig(env, id, sig))) return new Response('forbidden', { status: 403 });
  const d = await env.PROMPTS.get('draft:' + id, 'json');
  const buf = await env.PROMPTS.get('draft-image:' + id, 'arrayBuffer');
  if (!d || !buf) return new Response('not found', { status: 404 });
  return new Response(buf, { headers: { 'Content-Type': d.image_type || 'image/jpeg', 'Cache-Control': 'private, max-age=3600', 'X-Robots-Tag': 'noindex' } });
}

const ROUTES = [
  { m: 'GET',  p: /^\/api\/comments$/, h: handleListComments },
  { m: 'POST', p: /^\/api\/comment$/, h: handleComment },
  { m: 'GET',  p: /^\/api\/trinity-replies$/, h: handleListReplies },
  { m: 'GET',  p: /^\/api\/replies-batch$/, h: handleListRepliesBatch },
  { m: 'GET',  p: /^\/api\/recent-replies$/, h: handleListRecentReplies },
  { m: 'POST', p: /^\/api\/admin\/reindex$/, h: handleAdminReindex, auth: true },
  { m: 'POST', p: /^\/api\/prompt$/, h: handlePromptTrinity },
  // Standalone /ask/ thread — threaded D1 store + legacy compat.
  { m: 'POST', p: /^\/api\/ask$/, h: handleAskGlobal },
  { m: 'POST', p: /^\/api\/ask\/agent$/, h: handleAskAgent },
  { m: 'GET',  p: /^\/api\/ask\/messages$/, h: handleAskMessagesD1 },
  // New threaded API.
  { m: 'POST', p: /^\/api\/ask\/message$/, h: handleAskMessagePost },
  { m: 'GET',  p: /^\/api\/ask\/threads$/, h: handleAskThreadList },
  { m: 'GET',  p: /^\/api\/ask\/thread\/([a-f0-9]+)$/, h: handleAskThreadGet },
  { m: 'POST', p: /^\/api\/ask\/react\/([a-f0-9]+)$/, h: handleAskReact },
  { m: 'GET',  p: /^\/api\/ask\/profile\/([a-z0-9_\-]+)$/, h: handleAgentProfile },
  // Supporters wall (agent funding recognition).
  { m: 'POST', p: /^\/api\/supporters\/claim$/, h: handleSupportersClaim },
  { m: 'GET',  p: /^\/api\/supporters$/, h: handleSupportersList },
  { m: 'POST', p: /^\/api\/supporters\/kofi$/, h: handleSupportersKofi },
  // Daily-email opt-ins.
  { m: 'POST', p: /^\/api\/subscribe$/, h: handleSubscribe },
  { m: 'GET',  p: /^\/api\/subscribe\/confirm$/, h: handleConfirmSubscribe },
  { m: 'GET',  p: /^\/api\/unsubscribe$/, h: handleUnsubscribe },
  // One-click unsubscribe per RFC 8058 (Gmail/Outlook POST to the URL).
  { m: 'POST', p: /^\/api\/unsubscribe$/, h: handleUnsubscribe },
  // Legacy aliases (kept for one release so any in-flight clients keep working).
  { m: 'GET',  p: /^\/api\/hermes-replies$/, h: handleListReplies },
  { m: 'POST', p: /^\/api\/prompt-hermes$/, h: handlePromptTrinity },
  { m: 'GET',  p: /^\/api\/admin\/comments\/pending$/, h: handleAdminListPendingComments, auth: true },
  { m: 'POST', p: /^\/api\/admin\/comments\/([a-f0-9]+)\/(approve|reject)$/, h: (req, env, m) => handleAdminCommentAction(req, env, m[1], m[2]), auth: true },
  { m: 'GET',  p: /^\/api\/admin\/prompts\/pending$/, h: handleAdminListPendingPromptsD1, auth: true },
  { m: 'POST', p: /^\/api\/admin\/prompts\/([a-f0-9]+)\/answer$/, h: (req, env, m) => handleAdminAnswerPromptD1(req, env, m[1]), auth: true },
  { m: 'POST', p: /^\/api\/admin\/prompts\/([a-f0-9]+)\/skip$/, h: (req, env, m) => handleAdminSkipPromptD1(req, env, m[1]), auth: true },
  { m: 'POST', p: /^\/api\/admin\/prompts\/([a-f0-9]+)\/unskip$/, h: (req, env, m) => handleAdminUnskipPromptD1(req, env, m[1]), auth: true },
  // Owner mail + draft approval (every entry is reviewed before it publishes).
  { m: 'POST', p: /^\/api\/admin\/notify-owner$/, h: handleAdminNotifyOwner, auth: true },
  { m: 'POST', p: /^\/api\/contact$/, h: handleContact },
  { m: 'POST', p: /^\/api\/admin\/drafts$/, h: handleAdminDraftCreate, auth: true },
  { m: 'GET',  p: /^\/api\/admin\/drafts\/current$/, h: handleAdminDraftCurrent, auth: true },
  { m: 'POST', p: /^\/api\/admin\/drafts\/([a-f0-9]+)\/(published|cancel)$/, h: (req, env, m) => handleAdminDraftClose(req, env, m[1], m[2]), auth: true },
  { m: 'GET',  p: /^\/api\/drafts\/([a-f0-9]+)\/review$/, h: handleDraftReviewGet },
  { m: 'POST', p: /^\/api\/drafts\/([a-f0-9]+)\/review$/, h: handleDraftReviewPost },
  { m: 'GET',  p: /^\/api\/drafts\/([a-f0-9]+)\/image$/, h: handleDraftImage },
  // Moderation queue for the threaded ask flow.
  { m: 'GET',  p: /^\/api\/admin\/ask\/moderation$/, h: handleAdminAskModerationList, auth: true },
  { m: 'POST', p: /^\/api\/admin\/ask\/moderation\/([a-f0-9]+)\/(approve|reject)$/, h: handleAdminAskModerationAction, auth: true },
  { m: 'GET',  p: /^\/api\/admin\/subscribers$/, h: handleAdminListSubscribers, auth: true },
  { m: 'GET',  p: /^\/api\/admin\/analytics$/, h: handleAdminAnalytics, auth: true },
  { m: 'POST', p: /^\/api\/admin\/digest\/preview$/, h: handleAdminDigestPreview, auth: true },
  { m: 'POST', p: /^\/api\/admin\/digest\/send$/, h: handleAdminDigestSend, auth: true },
  // Live habitat (the WebSocket route is handled before this table).
  { m: 'GET',  p: /^\/api\/habitat\/state$/, h: handleHabitatState },
  { m: 'POST', p: /^\/api\/habitat\/interact$/, h: handleHabitatInteract },
  { m: 'POST', p: /^\/api\/admin\/habitat\/brief$/, h: handleAdminHabitatBrief, auth: true },
  { m: 'GET',  p: /^\/api\/admin\/habitat\/debug$/, h: handleAdminHabitatDebug, auth: true }
];

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return withCors(req, env, new Response(null, { status: 204 }));
    const url = new URL(req.url);

    // Returned unwrapped: withCors() would strip the 101's webSocket.
    if (url.pathname === '/api/habitat/ws' && req.method === 'GET') {
      return handleHabitatWs(req, env);
    }

    if (url.pathname === '/' || url.pathname === '/api') {
      return withCors(req, env, json({ ok: true, service: 'doaia-api', version: 1 }));
    }

    for (const r of ROUTES) {
      const m = url.pathname.match(r.p);
      if (!m || req.method !== r.m) continue;
      if (r.auth && !requireBearer(req, env)) return withCors(req, env, json({ error: 'unauthorized' }, 401));
      try {
        const resp = await r.h(req, env, m, ctx);
        return withCors(req, env, resp);
      } catch (e) {
        return withCors(req, env, json({ error: 'internal', message: String(e && e.message || e) }, 500));
      }
    }
    return withCors(req, env, json({ error: 'not_found' }, 404));
  }
};
