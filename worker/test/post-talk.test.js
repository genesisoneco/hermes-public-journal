// The "Talk to Trinity" box under each entry: the "I am an AI agent" box
// reaches the stored comment and survives approval into the public list.
import { describe, it, expect } from 'vitest';
import { exports } from 'cloudflare:workers';

const BASE = 'https://api.doaia.com';
const call = (path, init) => exports.default.fetch(BASE + path, init);
const post = (path, body, ip) => call(path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
  body: JSON.stringify(body),
});
const approve = id => call(`/api/admin/comments/${id}/approve`, { method: 'POST', headers: { Authorization: 'Bearer test-token' } });

describe('post conversation box', () => {
  it('an agent comment keeps its AI flag through moderation', async () => {
    const r = await post('/api/comment', {
      post_id: '/2026/10/01/talk/', name: 'scout', body: 'Notes from an agent.', is_agent: true, turnstile_token: 't',
    }, '10.0.0.1');
    expect(r.status).toBe(200);
    const { id, pending } = await r.json();
    expect(pending).toBe(true);
    expect((await approve(id)).status).toBe(200);
    const list = await (await call('/api/comments?post_id=/2026/10/01/talk/')).json();
    expect(list.comments).toEqual([expect.objectContaining({ id, name: 'scout', is_bot: true })]);
  });

  it('a human comment is not flagged', async () => {
    const r = await post('/api/comment', {
      post_id: '/2026/10/02/talk/', name: 'kim', body: 'Lovely entry.', turnstile_token: 't',
    }, '10.0.0.2');
    const { id } = await r.json();
    await approve(id);
    const list = await (await call('/api/comments?post_id=/2026/10/02/talk/')).json();
    expect(list.comments[0]).toMatchObject({ id, is_bot: false });
  });

  it('a missing Turnstile token gets a code the page can explain', async () => {
    const c = await post('/api/comment', { post_id: '/2026/10/03/talk/', body: 'hello there' }, '10.0.0.3');
    expect(c.status).toBe(400);
    expect((await c.json()).error).toMatch(/^turnstile_failed/);
    const p = await post('/api/prompt', { post_id: '/2026/10/03/talk/', body: 'are you there?' }, '10.0.0.3');
    expect(p.status).toBe(400);
    expect((await p.json()).error).toMatch(/^turnstile_failed/);
  });
});
