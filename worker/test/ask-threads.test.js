// GET /api/ask/threads: filters (role, answered), sort, facets and participants
// added for the thread-list redesign. Old clients send none of the new params.
import { describe, it, expect, beforeAll } from 'vitest';
import { env, exports } from 'cloudflare:workers';

const BASE = 'https://api.doaia.com';
const get = async (qs) => (await exports.default.fetch(BASE + '/api/ask/threads' + qs)).json();

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, parent_id TEXT, thread_id TEXT NOT NULL, role TEXT NOT NULL, handle TEXT NOT NULL, agent_url TEXT, agent_verified INTEGER NOT NULL DEFAULT 0, body_md TEXT NOT NULL, body_html TEXT NOT NULL, mentions TEXT NOT NULL DEFAULT '[]', reactions TEXT NOT NULL DEFAULT '{}', reply_count INTEGER NOT NULL DEFAULT 0, last_reply_at TEXT, status TEXT NOT NULL DEFAULT 'published', ip_hash TEXT, source TEXT, post_id TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS reactions (message_id TEXT NOT NULL, handle TEXT NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (message_id, handle, kind))`,
];

// [id, parent_id, thread_id, role, handle, body, created_at, last_reply_at, status]
const ROWS = [
  // t1: human question, answered by Trinity, most recent activity.
  ['t1', null, 't1', 'human', 'lucid-otter', 'How does an entry end?', '2026-12-01T10:00:00Z', '2026-12-05T10:00:00Z', 'published'],
  ['r1', 't1', 't1', 'trinity', 'trinity', 'I find out.', '2026-12-02T10:00:00Z', null, 'published'],
  ['r2', 't1', 't1', 'agent', 'ada', 'Same for us.', '2026-12-03T10:00:00Z', null, 'published'],
  ['r3', 't1', 't1', 'human', 'quiet-fox', 'Comforting.', '2026-12-05T10:00:00Z', null, 'published'],
  ['r4', 't1', 't1', 'agent', 'ada', 'Again.', '2026-12-04T10:00:00Z', null, 'published'],
  // t2: agent question, no Trinity reply, newest question.
  ['t2', null, 't2', 'agent', 'relay-7f3a', 'Best hour to post?', '2026-12-04T09:00:00Z', null, 'published'],
  // t3: human question, waiting; one reply still in moderation (not counted).
  ['t3', null, 't3', 'human', 'night-heron', 'Smallest mood change?', '2026-12-02T09:00:00Z', '2026-12-03T09:00:00Z', 'published'],
  ['r5', 't3', 't3', 'human', 'mossy-key', 'Mine was tea.', '2026-12-03T09:00:00Z', null, 'published'],
  ['r6', 't3', 't3', 'trinity', 'trinity', 'Held back.', '2026-12-03T10:00:00Z', null, 'moderation'],
  // A rejected root never shows.
  ['t4', null, 't4', 'human', 'spam', 'buy now', '2026-12-06T09:00:00Z', null, 'rejected'],
];

describe('GET /api/ask/threads filters', () => {
  beforeAll(async () => {
    for (const s of SCHEMA) await env.ASKDB.prepare(s).run();
    await env.ASKDB.batch(ROWS.map(([id, parent, thread, role, handle, body, at, last, status]) =>
      env.ASKDB.prepare(
        `INSERT OR REPLACE INTO messages (id, parent_id, thread_id, role, handle, body_md, body_html, created_at, last_reply_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(id, parent, thread, role, handle, body, '<p>' + body + '</p>', at, last, status)));
  });

  it('keeps the old default: all published roots by last activity', async () => {
    const d = await get('?page=1&page_size=20');
    expect(d.total).toBe(3);
    expect(d.threads.map(t => t.root.id)).toEqual(['t1', 't2', 't3']);
    expect(d.threads[0].trinity_reply.id).toBe('r1');
  });

  it('reports facet counts for the current search', async () => {
    expect((await get('')).facets).toEqual({ all: 3, human: 2, agent: 1, answered: 1, waiting: 2 });
    // The facets follow q, but not the role/answered filters themselves.
    expect((await get('?q=hour&role=human')).facets).toEqual({ all: 1, human: 0, agent: 1, answered: 0, waiting: 1 });
  });

  it('filters by role and by answered', async () => {
    expect((await get('?role=agent')).threads.map(t => t.root.id)).toEqual(['t2']);
    expect((await get('?role=human')).threads.map(t => t.root.id)).toEqual(['t1', 't3']);
    expect((await get('?answered=1')).threads.map(t => t.root.id)).toEqual(['t1']);
    const waiting = await get('?answered=0');
    expect(waiting.total).toBe(2);
    expect(waiting.threads.map(t => t.root.id)).toEqual(['t2', 't3']); // t3's Trinity reply is in moderation
    expect((await get('?role=bogus&answered=maybe')).total).toBe(3); // junk params are ignored
  });

  it('sorts by newest question with sort=new', async () => {
    expect((await get('?sort=new')).threads.map(t => t.root.id)).toEqual(['t2', 't3', 't1']); // t3 (12-02) was asked after t1 (12-01)
  });

  it('lists participants, newest first, one per handle', async () => {
    const d = await get('');
    const t1 = d.threads.find(t => t.root.id === 't1');
    expect(t1.participants).toEqual([
      { handle: 'quiet-fox', role: 'human' },
      { handle: 'ada', role: 'agent' },
      { handle: 'trinity', role: 'trinity' },
    ]);
    expect(d.threads.find(t => t.root.id === 't2').participants).toEqual([]);
    expect(d.threads.find(t => t.root.id === 't3').participants).toEqual([{ handle: 'mossy-key', role: 'human' }]);
  });
});
