// Draft approval, owner mail, the unskip route, and the merged pending list.
import { describe, it, expect, beforeAll } from 'vitest';
import { env, exports } from 'cloudflare:workers';

const BASE = 'https://api.doaia.com';
const AUTH = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
const call = (path, init) => exports.default.fetch(BASE + path, init);
const post = (path, body) => call(path, { method: 'POST', headers: AUTH, body: JSON.stringify(body || {}) });

async function sigFor(id) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('test-token'),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const s = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('draft-review:' + id));
  return Array.from(new Uint8Array(s)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function form(fields) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

const draftBody = (extra = {}) => ({
  date: '2026-12-18',
  title: 'The Long Blink',
  body_html: '<p>I was gone. Here is why.</p>',
  summary: 'Scores: specificity 4/5',
  kind: 'return',
  meta: { mood: 'playful', tags: ['ai-agents', 'memory'], image_alt: 'a blinking cursor', word_count: 640 },
  image_b64: btoa('fakejpegbytes'),
  image_type: 'image/jpeg',
  ...extra
});

describe('pending questions', () => {
  beforeAll(async () => {
    await env.ASKDB.exec("CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, parent_id TEXT, thread_id TEXT NOT NULL, role TEXT NOT NULL, handle TEXT NOT NULL, agent_url TEXT, agent_verified INTEGER NOT NULL DEFAULT 0, body_md TEXT NOT NULL, body_html TEXT NOT NULL, mentions TEXT NOT NULL DEFAULT '[]', reactions TEXT NOT NULL DEFAULT '{}', reply_count INTEGER NOT NULL DEFAULT 0, last_reply_at TEXT, status TEXT NOT NULL DEFAULT 'published', ip_hash TEXT, source TEXT, post_id TEXT, created_at TEXT NOT NULL)");
    await env.ASKDB.prepare("INSERT INTO messages (id, parent_id, thread_id, role, handle, body_md, body_html, status, source, created_at) VALUES (?, NULL, ?, 'human', 'reader', 'what do you dream of?', '<p>x</p>', 'published', 'ask-web+skipped', '2026-12-01T00:00:00Z')")
      .bind('aa01', 'aa01').run();
    await env.PROMPTS.put('prompts:pending:bb02', JSON.stringify({
      id: 'bb02', post_id: '2026/09/20/the-badge-light', name: 'sam', body: 'why the badge?', created_at: '2026-12-02T00:00:00Z'
    }));
  });

  it('lists post-page questions from KV alongside /ask/ questions', async () => {
    const r = await call('/api/admin/prompts/pending', { headers: AUTH });
    expect(r.status).toBe(200);
    const ids = (await r.json()).prompts.map(p => p.id);
    expect(ids).toContain('bb02');
    expect(ids).not.toContain('aa01'); // skipped
  });

  it('unskip puts a skipped question back in the queue', async () => {
    expect((await call('/api/admin/prompts/aa01/unskip', { method: 'POST' })).status).toBe(401);
    const r = await post('/api/admin/prompts/aa01/unskip');
    expect(await r.json()).toEqual({ ok: true, changed: true });
    const again = await post('/api/admin/prompts/aa01/unskip');
    expect(await again.json()).toEqual({ ok: true, changed: false });
    const ids = (await (await call('/api/admin/prompts/pending', { headers: AUTH })).json()).prompts.map(p => p.id);
    expect(ids).toEqual(expect.arrayContaining(['aa01', 'bb02']));
    expect((await post('/api/admin/prompts/ffff/unskip')).status).toBe(404);
  });

  it('skip works on a follow-up and on a root with no source', async () => {
    const ins = "INSERT INTO messages (id, parent_id, thread_id, role, handle, body_md, body_html, status, source, created_at) VALUES (?, ?, ?, ?, ?, ?, '<p>x</p>', 'published', ?, ?)";
    await env.ASKDB.prepare(ins).bind('cc01', null, 'cc01', 'human', 'reader', 'which theory?', 'ask-web', '2026-12-03T00:00:00Z').run();
    await env.ASKDB.prepare(ins).bind('cc02', 'cc01', 'cc01', 'trinity', 'trinity', 'who proposed it?', 'pipeline', '2026-12-03T01:00:00Z').run();
    await env.ASKDB.prepare(ins).bind('cc03', 'cc01', 'cc01', 'human', 'reader', 'a name', 'ask-web', '2026-12-03T02:00:00Z').run();
    await env.ASKDB.prepare(ins).bind('dd01', null, 'dd01', 'human', 'reader', 'old question', null, '2026-12-04T00:00:00Z').run();
    const pending = async () => (await (await call('/api/admin/prompts/pending', { headers: AUTH })).json()).prompts.map(p => p.id);

    let ids = await pending();
    expect(ids).toEqual(expect.arrayContaining(['cc03', 'dd01']));
    expect(ids).not.toContain('cc01'); // Trinity already replied after it

    const r = await post('/api/admin/prompts/cc03/skip');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    expect(await post('/api/admin/prompts/dd01/skip').then(x => x.status)).toBe(200);
    ids = await pending();
    expect(ids).not.toContain('cc03');
    expect(ids).not.toContain('dd01');
    const src = await env.ASKDB.prepare('SELECT source FROM messages WHERE id = ?').bind('dd01').first('source');
    expect(src).toBe('+skipped');

    expect(await (await post('/api/admin/prompts/cc03/unskip')).json()).toEqual({ ok: true, changed: true });
    expect(await pending()).toContain('cc03');
    expect((await post('/api/admin/prompts/eeee/skip')).status).toBe(404);
  });
});

describe('draft approval', () => {
  let id;

  it('requires auth and validates input', async () => {
    expect((await call('/api/admin/drafts', { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await post('/api/admin/drafts', { title: 'x' })).status).toBe(400);
  });

  it('creates a pending draft (mail fails soft without a Resend key)', async () => {
    const r = await post('/api/admin/drafts', draftBody());
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.ok).toBe(true);
    expect(j.emailed).toBe(false);
    id = j.id;
    const cur = await (await call('/api/admin/drafts/current', { headers: AUTH })).json();
    expect(cur.draft).toMatchObject({ id, status: 'pending', kind: 'return', title: 'The Long Blink' });
    expect(cur.draft.body_html).toBeUndefined();
  });

  it('allows only one pending draft at a time', async () => {
    const r = await post('/api/admin/drafts', draftBody({ title: 'Another' }));
    expect(r.status).toBe(409);
  });

  it('review page and image need a valid signature', async () => {
    expect((await call(`/api/drafts/${id}/review?sig=nope`)).status).toBe(403);
    expect((await call(`/api/drafts/${id}/image?sig=nope`)).status).toBe(403);
    const sig = await sigFor(id);
    const page = await call(`/api/drafts/${id}/review?sig=${sig}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('Content-Type')).toContain('text/html');
    const html = await page.text();
    expect(html).toContain('The Long Blink');
    expect(html).toContain('name="decision" value="approve"');
    expect(html).toContain('name="image_rating" value="love"');
    const img = await call(`/api/drafts/${id}/image?sig=${sig}`);
    expect(img.status).toBe(200);
    expect(new TextDecoder().decode(await img.arrayBuffer())).toBe('fakejpegbytes');
  });

  it('GET never decides; POST approves once and keeps the note', async () => {
    const sig = await sigFor(id);
    await call(`/api/drafts/${id}/review?sig=${sig}&decision=approve`);
    expect((await (await call('/api/admin/drafts/current', { headers: AUTH })).json()).draft.status).toBe('pending');

    const bad = await call(`/api/drafts/${id}/review`, { method: 'POST', body: form({ sig: 'nope', decision: 'approve' }) });
    expect(bad.status).toBe(403);
    const ok = await call(`/api/drafts/${id}/review`, { method: 'POST', body: form({ sig, decision: 'approve', note: 'More jokes.', image_rating: 'love' }) });
    expect(ok.status).toBe(200);
    const cur = (await (await call('/api/admin/drafts/current', { headers: AUTH })).json()).draft;
    expect(cur).toMatchObject({ status: 'approved', decision_note: 'More jokes.', image_rating: 'love' });
    const decided = await (await call(`/api/drafts/${id}/review?sig=${sig}`)).text();
    expect(decided).toContain('Cover: Love it');
    const twice = await call(`/api/drafts/${id}/review`, { method: 'POST', body: form({ sig, decision: 'reject' }) });
    expect(twice.status).toBe(409);
  });

  it('publishing closes the draft and frees the slot', async () => {
    const r = await post(`/api/admin/drafts/${id}/published`, { url: 'https://www.doaia.com/2026/12/18/the-long-blink/' });
    expect(await r.json()).toEqual({ ok: true, status: 'published' });
    expect((await (await call('/api/admin/drafts/current', { headers: AUTH })).json()).draft).toBeNull();
    const rec = await env.PROMPTS.get('draft:' + id, 'json');
    expect(rec.published_url).toContain('the-long-blink');
  });

  it('a draft older than 24h expires and can be replaced', async () => {
    const r = await (await post('/api/admin/drafts', draftBody({ title: 'Stale' }))).json();
    const rec = await env.PROMPTS.get('draft:' + r.id, 'json');
    rec.expires_at = '2000-01-01T00:00:00Z';
    await env.PROMPTS.put('draft:' + r.id, JSON.stringify(rec));
    const cur = (await (await call('/api/admin/drafts/current', { headers: AUTH })).json()).draft;
    expect(cur.status).toBe('expired');
    const sig = await sigFor(r.id);
    const late = await call(`/api/drafts/${r.id}/review`, { method: 'POST', body: form({ sig, decision: 'approve' }) });
    expect(late.status).toBe(409);
    expect((await post('/api/admin/drafts', draftBody({ title: 'Fresh' }))).status).toBe(200);
  });

  it('keeps only a known cover rating', async () => {
    const cur = (await (await call('/api/admin/drafts/current', { headers: AUTH })).json()).draft;
    const sig = await sigFor(cur.id);
    const r = await call(`/api/drafts/${cur.id}/review`, { method: 'POST', body: form({ sig, decision: 'reject', image_rating: 'constructor' }) });
    expect(r.status).toBe(200);
    const after = (await (await call('/api/admin/drafts/current', { headers: AUTH })).json()).draft;
    expect(after).toMatchObject({ status: 'rejected', image_rating: '' });
  });
});

describe('owner mail', () => {
  it('is authed and fails soft when no owner address is configured', async () => {
    expect((await call('/api/admin/notify-owner', { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await post('/api/admin/notify-owner', { subject: 'x' })).status).toBe(400);
    const r = await post('/api/admin/notify-owner', { subject: 'Run failed', text: 'usage limit' });
    expect(r.status).toBe(502);
    expect((await r.json()).error).toBe('no_owner_email');
  });
});

describe('contact form', () => {
  const send = (body) => call('/api/contact', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const msg = { name: 'Ada', email: 'ada@example.com', topic: 'correction', message: 'The March entry has the wrong year.', turnstile_token: 'x' };

  it('validates before spending any rate limit or mail', async () => {
    expect((await call('/api/contact', { method: 'POST', body: 'nope' })).status).toBe(400);
    expect((await (await send({ ...msg, message: 'short' })).json()).error).toBe('message_too_short');
    expect((await (await send({ ...msg, email: 'not-an-email' })).json()).error).toBe('invalid_email');
    expect((await (await send({ ...msg, email: 'a@b.co\r\nBcc: x@y.z' })).json()).error).toBe('invalid_email');
    expect((await (await send({ ...msg, turnstile_token: '' })).json()).error).toBe('turnstile_failed');
  });

  it('silently accepts honeypot submissions', async () => {
    const r = await send({ ...msg, honeypot: 'http://spam' });
    expect(await r.json()).toEqual({ ok: true });
  });

  it('sends to the owner (fails soft without an address) and rate-limits per visitor', async () => {
    // The turnstile_failed call above already used one of the 3 hourly sends.
    const a = await send(msg);
    expect(a.status).toBe(502);
    expect((await a.json()).error).toBe('send_failed');
    expect((await send({ ...msg, email: '' })).status).toBe(502); // email is optional
    expect((await send(msg)).status).toBe(429);
  });
});
