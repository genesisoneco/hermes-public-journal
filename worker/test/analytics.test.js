// Reader analytics for the weekly review: GET /api/admin/analytics.
// Outbound fetch to the Cloudflare GraphQL API is stubbed.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env, exports } from 'cloudflare:workers';

const BASE = 'https://api.doaia.com';
const get = async (qs = '', auth = 'Bearer test-token') => {
  const r = await exports.default.fetch(BASE + '/api/admin/analytics' + qs, { headers: auth ? { Authorization: auth } : {} });
  return { status: r.status, body: await r.json() };
};

const GQL_OK = {
  data: { viewer: { accounts: [{
    total: [{ count: 900 }],
    real: [{ count: 140, sum: { visits: 120 } }],
    pages: [
      { count: 30, sum: { visits: 25 }, dimensions: { requestPath: '/' } },
      { count: 3, sum: { visits: 3 }, dimensions: { requestPath: '/2026/12/17/draft-9000/' } }
    ],
    referrers: [
      { count: 120, dimensions: { refererHost: '' } },
      { count: 2, dimensions: { refererHost: 'com.google.android.gm' } }
    ]
  }] } },
  errors: null
};

describe('GET /api/admin/analytics', () => {
  let calls;
  beforeEach(() => {
    calls = [];
    env.CF_ANALYTICS_TOKEN = 'cf-test-token';
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(GQL_OK), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete env.CF_ANALYTICS_TOKEN;
  });

  it('requires the pipeline token', async () => {
    expect((await get('', null)).status).toBe(401);
    expect((await get('', 'Bearer wrong')).status).toBe(401);
    expect(calls.length).toBe(0);
  });

  it('says not_configured without the analytics token', async () => {
    delete env.CF_ANALYTICS_TOKEN;
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ available: false, reason: 'not_configured' });
    expect(calls.length).toBe(0);
  });

  it('returns real-browser views per path and filters test bots', async () => {
    const r = await get('?days=7');
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(true);
    expect(r.body.days).toBe(7);
    expect(r.body.total_pageloads).toBe(900);
    expect(r.body.real_pageloads).toBe(140);
    expect(r.body.excluded_pageloads).toBe(760);
    expect(r.body.pages).toEqual([
      { path: '/', views: 30, visits: 25 },
      { path: '/2026/12/17/draft-9000/', views: 3, visits: 3 }
    ]);
    expect(r.body.referrers[0]).toEqual({ host: '(direct or email)', views: 120 });

    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe('https://api.cloudflare.com/client/v4/graphql');
    expect(calls[0].init.headers.Authorization).toBe('Bearer cf-test-token');
    const sent = JSON.parse(calls[0].init.body);
    expect(sent.variables.acct).toBe(env.CF_ACCOUNT_ID);
    expect(sent.variables.real.AND).toContainEqual({ userAgentBrowser_notin: ['ChromeHeadless', 'Unknown'] });
    expect(sent.variables.real.AND).toContainEqual({ siteTag: env.CF_WA_SITE_TAG });
    expect(sent.variables.all.AND.some(f => 'userAgentBrowser_notin' in f)).toBe(false);
  });

  it('clamps days to 1..90', async () => {
    expect((await get('?days=500')).body.days).toBe(90);
    expect((await get('?days=0')).body.days).toBe(7);
    expect((await get('?days=-3')).body.days).toBe(1);
  });

  it('reports a GraphQL error as 502 without leaking the token', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ data: null, errors: [{ message: 'not authorized for that account' }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } })));
    const r = await get();
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ available: false, reason: 'analytics_error', message: 'not authorized for that account' });
    expect(JSON.stringify(r.body)).not.toContain('cf-test-token');
  });
});
