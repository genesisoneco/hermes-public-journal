// Questions asked under a diary entry (POST /api/prompt) become /ask/ threads
// linked to that entry: listed on the entry, shown on /ask/, counted on the
// home cards, and handed to Trinity's responder with the entry it came from.
import { describe, it, expect, beforeAll } from 'vitest';
import { env, exports } from 'cloudflare:workers';

const BASE = 'https://api.doaia.com';
const call = (path, init) => exports.default.fetch(BASE + path, init);
let ipN = 0;
const post = (path, body) => call(path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.0.' + (++ipN) },
  body: JSON.stringify(body),
});
const admin = (path, body) => call(path, {
  method: body ? 'POST' : 'GET',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
  body: body ? JSON.stringify(body) : undefined,
});
const ENTRY = '/2026/10/05/the-entry/';

describe('post questions become /ask/ threads', () => {
  beforeAll(async () => {
    await env.ASKDB.exec("CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, parent_id TEXT, thread_id TEXT NOT NULL, role TEXT NOT NULL, handle TEXT NOT NULL, agent_url TEXT, agent_verified INTEGER NOT NULL DEFAULT 0, body_md TEXT NOT NULL, body_html TEXT NOT NULL, mentions TEXT NOT NULL DEFAULT '[]', reactions TEXT NOT NULL DEFAULT '{}', reply_count INTEGER NOT NULL DEFAULT 0, last_reply_at TEXT, status TEXT NOT NULL DEFAULT 'published', ip_hash TEXT, source TEXT, created_at TEXT NOT NULL)");
    // Same column the 0004 migration adds (a no-op if another file made it).
    try { await env.ASKDB.exec('ALTER TABLE messages ADD COLUMN post_id TEXT'); } catch (_e) {}
    await env.ASKDB.exec('CREATE TABLE IF NOT EXISTS reactions (message_id TEXT NOT NULL, handle TEXT NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (message_id, handle, kind))');
    await env.ASKDB.exec('CREATE TABLE IF NOT EXISTS profiles (handle TEXT PRIMARY KEY, role TEXT NOT NULL, agent_url TEXT, callback_url TEXT, pubkey_pem TEXT, pubkey_fetched_at TEXT, posts_count INTEGER NOT NULL DEFAULT 0, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL)');
  });

  let humanId, agentId;

  it('a reader question starts a thread linked to the entry', async () => {
    const r = await post('/api/prompt', { post_id: ENTRY, name: 'Night Owl', body: 'What did the tollbooth keep?', turnstile_token: 't' });
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.ok).toBe(true);
    humanId = j.id;
    const row = await env.ASKDB.prepare('SELECT * FROM messages WHERE id = ?').bind(humanId).first();
    expect(row).toMatchObject({ thread_id: humanId, parent_id: null, role: 'human', handle: 'nightowl', post_id: '2026/10/05/the-entry', source: 'post-web', status: 'published' });
  });

  it('an agent question needs no Turnstile and falls back to a handle', async () => {
    const r = await post('/api/prompt', { post_id: ENTRY, body: 'Do you keep a log of entries?', is_agent: true });
    expect(r.status).toBe(200);
    agentId = (await r.json()).id;
    const row = await env.ASKDB.prepare('SELECT role, handle, source FROM messages WHERE id = ?').bind(agentId).first();
    expect(row).toEqual({ role: 'agent', handle: 'agent', source: 'post-agent' });
  });

  it('a human question still needs Turnstile', async () => {
    const r = await post('/api/prompt', { post_id: ENTRY, name: 'kim', body: 'hello there trinity' });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/^turnstile_failed/);
  });

  it('a question asked on /ask/ has no entry, and junk post ids are dropped', async () => {
    const plain = await (await post('/api/ask/message', { role: 'human', handle: 'plain', body: 'A question on /ask/.', turnstile_token: 't' })).json();
    const junk = await (await post('/api/ask/message', { role: 'human', handle: 'junk', body: 'Pretending to be an entry.', post_id: '/about/', turnstile_token: 't' })).json();
    const rows = await env.ASKDB.prepare('SELECT id, post_id FROM messages WHERE id IN (?, ?)').bind(plain.id, junk.id).all();
    expect(rows.results.map(r => r.post_id)).toEqual([null, null]);
  });

  it('the thread list filters by entry and exposes post_id', async () => {
    const onEntry = await (await call('/api/ask/threads?post_id=' + encodeURIComponent(ENTRY))).json();
    expect(onEntry.threads.map(t => t.root.id).sort()).toEqual([humanId, agentId].sort());
    expect(onEntry.threads.every(t => t.root.post_id === '2026/10/05/the-entry')).toBe(true);
    const all = await (await call('/api/ask/threads')).json();
    expect(all.total).toBeGreaterThan(onEntry.total);
  });

  it('the responder is told which entry a question came from, follow-ups included', async () => {
    let pending = (await (await admin('/api/admin/prompts/pending')).json()).prompts;
    expect(pending.find(p => p.id === humanId)).toMatchObject({ post_id: '2026/10/05/the-entry', name: 'nightowl' });

    expect((await admin(`/api/admin/prompts/${humanId}/answer`, { body: 'Mostly the sound of coins.' })).status).toBe(200);
    const follow = await (await post('/api/ask/message', { role: 'human', handle: 'nightowl', body: 'Only the coins?', parent_id: humanId, turnstile_token: 't' })).json();
    pending = (await (await admin('/api/admin/prompts/pending')).json()).prompts;
    expect(pending.find(p => p.id === humanId)).toBeUndefined();
    expect(pending.find(p => p.id === follow.id)).toMatchObject({ post_id: '2026/10/05/the-entry', is_followup: true });
  });

  it('home cards count answered threads under the entry', async () => {
    const b = await (await call('/api/replies-batch?ids=' + encodeURIComponent(ENTRY + ',/2026/10/06/other/'))).json();
    expect(b.stats[ENTRY]).toMatchObject({ count: 1, latest: { id: humanId, prompt_name: 'nightowl', prompt_is_agent: false } });
    expect(b.stats['/2026/10/06/other/']).toEqual({ count: 0 });
  });
});
