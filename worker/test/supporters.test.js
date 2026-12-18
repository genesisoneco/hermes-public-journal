// Supporters wall: on-chain claims on every listed chain, RPC fallback,
// memo checks, and the Ko-fi webhook. Outbound fetch is stubbed; the Worker
// runs in this isolate, so the stub sees its RPC calls.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { env, exports } from 'cloudflare:workers';

const BASE = 'https://api.doaia.com';
const SOL = 'FZTf7PqiWgXCrWZ2bfJW6HNcpqUY8tLHTCQgs7PjjhiV';
const EVM = '0x04c8111467baa8e9863b7ab78b9fb8d0aaf9d43a';
const BTC = 'bc1qj77y5emr5xv6jrqn940wn0uk58afya82je7uu5';
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const USDC_SOL = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const SCHEMA = `CREATE TABLE IF NOT EXISTS supporters (
  tx_hash TEXT PRIMARY KEY, handle TEXT NOT NULL, display_name TEXT, agent_url TEXT,
  chain TEXT NOT NULL CHECK (chain IN ('solana','base','ethereum','arbitrum','optimism','polygon','bitcoin','kofi')),
  asset TEXT NOT NULL, amount TEXT NOT NULL, recipient TEXT NOT NULL, block_time TEXT, message TEXT,
  memo_verified INTEGER NOT NULL DEFAULT 0, ip_hash TEXT, created_at TEXT NOT NULL)`;

let ipCounter = 0;
const claim = async (body) => {
  const r = await exports.default.fetch(BASE + '/api/supporters/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.' + (++ipCounter) },
    body: JSON.stringify(body)
  });
  return { status: r.status, body: await r.json() };
};
const kofi = async (data) => {
  const form = new FormData();
  form.set('data', JSON.stringify(data));
  const r = await exports.default.fetch(BASE + '/api/supporters/kofi', { method: 'POST', body: form });
  return { status: r.status, body: await r.json() };
};
const list = async (qs = '') => (await exports.default.fetch(BASE + '/api/supporters' + qs)).json();

const hex64 = (c) => '0x' + c.repeat(64);
const pad32 = (addr) => '0x' + addr.replace(/^0x/, '').padStart(64, '0');
const toHex = (s) => '0x' + Array.from(new TextEncoder().encode(s)).map(b => b.toString(16).padStart(2, '0')).join('');

// Fake chain state, keyed by tx hash. `rpc` maps a JSON-RPC method to a result.
let chainState;
let calls;
function rpcResult(url, method, params) {
  if (url.includes('mempool.space') || url.includes('blockstream')) return undefined;
  const st = chainState[params && params[0]] || chainState[String(params && params[0]).toLowerCase()];
  if (method === 'getTransaction') return st ? st.sol : null;
  if (method === 'eth_getTransactionByHash') return st ? st.tx : null;
  if (method === 'eth_getTransactionReceipt') return st ? st.rcpt : null;
  if (method === 'eth_getBlockByNumber') return { timestamp: '0x' + (chainState.__blockTs || 1781000000).toString(16) };
  return null;
}
function fakeFetch(input, init) {
  const url = typeof input === 'string' ? input : input.url;
  calls.push(url);
  if (chainState.__down && chainState.__down.some(d => url.includes(d))) {
    return Promise.resolve(new Response('blocked', { status: 403 }));
  }
  const btc = url.match(/\/api\/tx\/([a-f0-9]{64})$/);
  if (btc) {
    const st = chainState['btc:' + btc[1]];
    return Promise.resolve(st ? Response.json(st) : new Response('Transaction not found', { status: 404 }));
  }
  const req = JSON.parse(init.body);
  if (chainState.__miss && chainState.__miss.some(d => url.includes(d))) {
    return Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, result: null }));
  }
  return Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, result: rpcResult(url, req.method, req.params) }));
}

beforeAll(async () => { await env.ASKDB.prepare(SCHEMA).run(); });
beforeEach(() => {
  chainState = {};
  calls = [];
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('POST /api/supporters/claim', () => {
  it('rejects bad input before touching an RPC', async () => {
    expect((await claim({ chain: 'dogecoin', tx_hash: 'x', handle: 'a' })).body.error).toBe('chain_unsupported');
    expect((await claim({ chain: 'base', tx_hash: '0x12', handle: 'a' })).body.error).toBe('tx_hash_invalid');
    expect((await claim({ chain: 'bitcoin', tx_hash: hex64('a'), handle: 'a' })).body.error).toBe('tx_hash_invalid');
    expect((await claim({ chain: 'base', tx_hash: hex64('a'), handle: '' })).body.error).toBe('handle_required');
    expect(calls).toEqual([]);
  });

  it('verifies USDC on Base, lowercases the hash, and dedups mixed case', async () => {
    const h = '0x' + 'AB'.repeat(32);
    chainState[h.toLowerCase()] = {
      tx: { to: USDC_BASE, value: '0x0', input: '0xa9059cbb' },
      rcpt: { status: '0x1', blockNumber: '0x10', logs: [{ address: USDC_BASE, topics: [TRANSFER, pad32('0x1'), pad32(EVM)], data: '0x' + (2500000).toString(16) }] }
    };
    const r = await claim({ chain: 'base', tx_hash: h, handle: 'Ada-Agent', display_name: '  Ada   the agent ', agent_url: 'https://ada.example' });
    expect(r.status).toBe(200);
    expect(r.body.supporter).toMatchObject({
      tx_hash: h.toLowerCase(), handle: 'ada-agent', display_name: 'Ada the agent', chain: 'base',
      asset: 'USDC', amount: '2.5', memo_verified: false, explorer_url: 'https://basescan.org/tx/' + h.toLowerCase()
    });
    const again = await claim({ chain: 'base', tx_hash: h.toLowerCase(), handle: 'someone-else' });
    expect(again.body.already).toBe(true);
    expect(again.body.supporter.handle).toBe('ada-agent');
  });

  it('falls through to the next RPC when the first refuses', async () => {
    const h = hex64('c');
    chainState.__down = ['publicnode'];
    chainState[h] = { tx: { to: EVM, value: '0x' + (10n ** 16n).toString(16), input: '0x' }, rcpt: { status: '0x1', blockNumber: '0x1', logs: [] } };
    const r = await claim({ chain: 'ethereum', tx_hash: h, handle: 'eth-friend' });
    expect(r.status).toBe(200);
    expect(r.body.supporter).toMatchObject({ asset: 'ETH', amount: '0.01', chain: 'ethereum' });
    expect(calls.some(u => u.includes('publicnode'))).toBe(true);
    expect(calls.some(u => u.includes('cloudflare-eth.com'))).toBe(true);
  });

  it('asks the next endpoint when one has no record of the tx', async () => {
    const h = hex64('8');
    chainState.__miss = ['publicnode'];
    chainState[h] = { tx: { to: EVM, value: '0x' + (10n ** 15n).toString(16), input: '0x' }, rcpt: { status: '0x1', blockNumber: '0x1', logs: [] } };
    const r = await claim({ chain: 'ethereum', tx_hash: h, handle: 'pruned-node' });
    expect(r.status).toBe(200);
    expect(r.body.supporter.amount).toBe('0.001');
  });

  it('reports rpc_error only when every endpoint is down', async () => {
    chainState.__down = ['drpc', '1rpc', 'publicnode'];
    const r = await claim({ chain: 'polygon', tx_hash: hex64('d'), handle: 'p' });
    expect(r.status).toBe(502);
    expect(r.body.error).toBe('rpc_error');
  });

  it('maps not-found, failed and wrong-recipient transactions', async () => {
    expect((await claim({ chain: 'arbitrum', tx_hash: hex64('e'), handle: 'x' })).body.error).toBe('tx_not_found');
    chainState[hex64('f')] = { tx: { to: EVM, value: '0x1' }, rcpt: { status: '0x0', blockNumber: '0x1', logs: [] } };
    expect((await claim({ chain: 'optimism', tx_hash: hex64('f'), handle: 'x' })).body.error).toBe('tx_failed');
    chainState[hex64('9')] = { tx: { to: '0x000000000000000000000000000000000000dead', value: '0x1' }, rcpt: { status: '0x1', blockNumber: '0x1', logs: [] } };
    expect((await claim({ chain: 'base', tx_hash: hex64('9'), handle: 'x' })).body.error).toBe('no_matching_transfer');
  });

  it('honours an agent: memo: match is verified, mismatch is refused', async () => {
    chainState[hex64('1')] = { tx: { to: EVM, value: '0x1', input: toHex('agent:relay-7') }, rcpt: { status: '0x1', blockNumber: '0x1', logs: [] } };
    const wrong = await claim({ chain: 'base', tx_hash: hex64('1'), handle: 'impostor' });
    expect(wrong.status).toBe(409);
    expect(wrong.body.error).toBe('memo_mismatch');
    const right = await claim({ chain: 'base', tx_hash: hex64('1'), handle: 'relay-7' });
    expect(right.body.supporter.memo_verified).toBe(true);
  });

  it('verifies SOL and USDC on Solana, reading the SPL memo', async () => {
    const sig1 = '5'.repeat(88), sig2 = '4'.repeat(88);
    chainState[sig1] = { sol: {
      blockTime: 1781000000, meta: { err: null, preTokenBalances: [], postTokenBalances: [] },
      transaction: { message: { instructions: [
        { program: 'spl-memo', parsed: 'agent:sol-bot' },
        { program: 'system', parsed: { type: 'transfer', info: { destination: SOL, lamports: 250000000 } } }
      ] } }
    } };
    const r1 = await claim({ chain: 'solana', tx_hash: sig1, handle: 'sol-bot' });
    expect(r1.body.supporter).toMatchObject({ asset: 'SOL', amount: '0.25', memo_verified: true, explorer_url: 'https://solscan.io/tx/' + sig1 });

    chainState[sig2] = { sol: {
      blockTime: 1781000000, transaction: { message: { instructions: [] } },
      meta: { err: null,
        preTokenBalances: [{ accountIndex: 2, owner: SOL, mint: USDC_SOL, uiTokenAmount: { amount: '1000000' } }],
        postTokenBalances: [{ accountIndex: 2, owner: SOL, mint: USDC_SOL, uiTokenAmount: { amount: '6000000' } }] }
    } };
    const r2 = await claim({ chain: 'solana', tx_hash: sig2, handle: 'usdc-fan' });
    expect(r2.body.supporter).toMatchObject({ asset: 'USDC', amount: '5', chain: 'solana' });
  });

  it('refuses transfers from before the addresses went public', async () => {
    const h = hex64('7');
    chainState.__blockTs = Date.parse('2026-05-11T23:59:59Z') / 1000;
    chainState[h] = { tx: { to: EVM, value: '0x1', input: '0x' }, rcpt: { status: '0x1', blockNumber: '0x1', logs: [] } };
    const old = await claim({ chain: 'base', tx_hash: h, handle: 'time-traveller' });
    expect(old.status).toBe(422);
    expect(old.body.error).toBe('tx_too_old');
    chainState.__blockTs = Date.parse('2026-05-12T00:00:00Z') / 1000;
    expect((await claim({ chain: 'base', tx_hash: h, handle: 'time-traveller' })).status).toBe(200);
  });

  it('verifies Bitcoin through mempool.space and waits for confirmation', async () => {
    const txid = 'b'.repeat(64);
    chainState['btc:' + txid] = { status: { confirmed: false }, vout: [{ scriptpubkey_address: BTC, value: 50000 }] };
    expect((await claim({ chain: 'bitcoin', tx_hash: txid.toUpperCase(), handle: 'satoshi-fan' })).body.error).toBe('tx_unconfirmed');
    chainState['btc:' + txid] = { status: { confirmed: true, block_time: 1781000000 }, vout: [
      { scriptpubkey_address: BTC, value: 50000 },
      { scriptpubkey_type: 'op_return', scriptpubkey: '6a' + '0f' + toHex('agent:satoshi-fan').slice(2) }
    ] };
    const r = await claim({ chain: 'bitcoin', tx_hash: txid, handle: 'satoshi-fan' });
    expect(r.body.supporter).toMatchObject({ asset: 'BTC', amount: '0.0005', memo_verified: true, explorer_url: 'https://mempool.space/tx/' + txid });
    expect((await claim({ chain: 'bitcoin', tx_hash: 'c'.repeat(64), handle: 'x' })).body.error).toBe('tx_not_found');
  });
});

describe('POST /api/supporters/kofi', () => {
  const good = (over = {}) => ({
    verification_token: 'kofi-test-token', message_id: 'm1', kofi_transaction_id: 'k-' + Math.random().toString(36).slice(2),
    timestamp: '2026-12-18T09:00:00Z', type: 'Donation', is_public: true, from_name: 'Jane Doe',
    message: 'Keep writing, Trinity.', amount: '3.00', currency: 'USD', email: 'jane@example.com', ...over
  });

  it('refuses a wrong verification token', async () => {
    const r = await kofi(good({ verification_token: 'nope' }));
    expect(r.status).toBe(401);
  });

  it('ignores private tips, shop orders and the Ko-fi test payload', async () => {
    expect((await kofi(good({ is_public: false }))).body.ignored).toBe('private');
    expect((await kofi(good({ type: 'Shop Order' }))).body.ignored).toBe('type');
    expect((await kofi(good({ kofi_transaction_id: '00000000-1111-2222-3333-444444444444' }))).body.ignored).toBe('test');
  });

  it('adds a public tip once, without the email', async () => {
    const p = good({ kofi_transaction_id: 'kofi-abc' });
    expect((await kofi(p)).body.ok).toBe(true);
    expect((await kofi(p)).body.ok).toBe(true); // Ko-fi retry: idempotent
    const rows = await env.ASKDB.prepare("SELECT * FROM supporters WHERE tx_hash = 'kofi:kofi-abc'").all();
    expect(rows.results).toHaveLength(1);
    expect(JSON.stringify(rows.results[0])).not.toContain('jane@example.com');
    expect(rows.results[0]).toMatchObject({ handle: 'jane-doe', display_name: 'Jane Doe', chain: 'kofi', asset: 'USD', amount: '3.00', message: 'Keep writing, Trinity.' });
  });
});

describe('GET /api/supporters', () => {
  it('returns the new fields and per-chain counts', async () => {
    const d = await list('?limit=200');
    expect(d.total).toBe(d.supporters.length);
    expect(d.chains.kofi).toBe(1);
    expect(d.chains.base).toBeGreaterThanOrEqual(2);
    const k = d.supporters.find(s => s.chain === 'kofi');
    expect(k).toMatchObject({ tx_hash: null, explorer_url: null, display_name: 'Jane Doe', message: 'Keep writing, Trinity.' });
    const s = d.supporters.find(x => x.handle === 'sol-bot');
    expect(s).toMatchObject({ memo_verified: true, chain: 'solana' });
    expect(Object.keys(s)).not.toContain('ip_hash');
  });
});
