import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChainReader, RpcClient, RpcError, platformFetch, platformRpcClient } from '../src/rpc.ts';
import type { FetchLike } from '../src/rpc.ts';
import { FakeChain } from './helpers.ts';

const noSleep = async () => {};
const mk = (f: FetchLike, o = {}) => new RpcClient({ endpoint: 'https://rpc.example/key-SECRET', fetch: f, sleep: noSleep, ...o });
const respond = (v: unknown, status = 200): FetchLike => async () => ({ ok: status < 400, status, text: async () => (typeof v === 'string' ? v : JSON.stringify(v)) });

test('endpoint must be http(s); the full URL never appears in errors', async () => {
  assert.throws(() => new RpcClient({ endpoint: 'ftp://x', fetch: respond({}) }), /http/);
  assert.throws(() => new RpcClient({ endpoint: 'nonsense', fetch: respond({}) }), /valid URL/);
  const c = mk(async () => { throw new Error('connect ECONNREFUSED https://rpc.example/key-SECRET'); }, { retries: 0 });
  await assert.rejects(() => c.request('eth_chainId'), (e: RpcError) => e.kind === 'transport' && !/SECRET/.test(e.message));
  const h = mk(respond('x', 500), { retries: 0 });
  await assert.rejects(() => h.request('eth_chainId'), (e: RpcError) => e.kind === 'http' && !/SECRET/.test(e.message));
});
test('requests use POST, no credentials, no redirects, no referrer', async () => {
  let seen: any; const c = mk(async (u, init) => { seen = { u, init }; return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }) }; });
  assert.equal(await c.request('eth_chainId'), '0x1');
  assert.equal(seen.init.method, 'POST'); assert.equal(seen.init.credentials, 'omit'); assert.equal(seen.init.redirect, 'error'); assert.equal(seen.init.referrerPolicy, 'no-referrer');
  assert.equal(JSON.parse(seen.init.body).method, 'eth_chainId');
});
test('responses are validated: jsonrpc, id, exactly one of result/error, JSON, size', async () => {
  for (const bad of [{ jsonrpc: '1.0', id: 1, result: 1 }, { jsonrpc: '2.0', id: 2, result: 1 }, { jsonrpc: '2.0', id: 1 }, { jsonrpc: '2.0', id: 1, result: 1, error: { code: 1, message: 'x' } }, [], 'not json', null]) {
    await assert.rejects(() => mk(respond(bad), { retries: 0 }).request('m'), (e: RpcError) => e.kind === 'invalid-response', JSON.stringify(bad));
  }
  await assert.rejects(() => mk(respond('x'.repeat(100)), { retries: 0, maxResponseChars: 50 }).request('m'), (e: RpcError) => e.kind === 'invalid-response');
});
test('retries on transport errors, HTTP 5xx/429 and -32005, with a bound; not on ordinary RPC errors', async () => {
  let n = 0;
  const flaky: FetchLike = async () => { n++; if (n < 3) throw new Error('boom'); return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x7' }) }; };
  assert.equal(await mk(flaky, { retries: 2 }).request('m'), '0x7'); assert.equal(n, 3);
  n = 0; await assert.rejects(() => mk(flaky, { retries: 1 }).request('m'), (e: RpcError) => e.kind === 'transport'); assert.equal(n, 2);
  let m = 0; const e429: FetchLike = async () => { m++; return { ok: false, status: 429, text: async () => '' }; };
  await assert.rejects(() => mk(e429, { retries: 2 }).request('m'), (e: RpcError) => e.kind === 'http'); assert.equal(m, 3);
  let k = 0; const rpcErr: FetchLike = async () => { k++; return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } }) } };
  await assert.rejects(() => mk(rpcErr, { retries: 3 }).request('m'), (e: RpcError) => e.kind === 'rpc' && e.rpcCode === -32000); assert.equal(k, 1);
});
test('range-limit errors are classified', async () => {
  const f: FetchLike = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'query returned more than 10000 results' } }) });
  await assert.rejects(() => mk(f, { retries: 0 }).request('eth_getLogs', []), (e: RpcError) => e.kind === 'range-limit');
});
test('timeout aborts and reports', async () => {
  const hang: FetchLike = (_u, init) => new Promise((_res, rej) => { init.signal?.addEventListener('abort', () => rej(new Error('aborted'))); });
  await assert.rejects(() => mk(hang, { retries: 0, timeoutMs: 20 }).request('m'), (e: RpcError) => e.kind === 'timeout');
});
test('batches are split by maxBatch and results are matched by id (shuffled, missing, errors)', async () => {
  const sizes: number[] = [];
  const f: FetchLike = async (_u, init) => {
    const b = JSON.parse(init.body) as { id: number; method: string }[]; sizes.push(b.length);
    const out = b.map((r) => (r.method === 'bad' ? { jsonrpc: '2.0', id: r.id, error: { code: -1, message: 'no' } } : { jsonrpc: '2.0', id: r.id, result: `0x${r.id.toString(16)}` })).reverse();
    if (b.length === 2 && b[0]!.method === 'drop') out.pop();
    return { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
  const c = mk(f, { maxBatch: 3 });
  const r = await c.batch(Array.from({ length: 7 }, (_, i) => ({ method: i === 4 ? 'bad' : 'ok', params: [] })));
  assert.deepEqual(sizes, [3, 3, 1]); assert.equal(r.length, 7);
  assert.ok(r[4]!.ok === false); assert.ok(r.filter((x) => x.ok).length === 6);
  const d = await mk(f, { maxBatch: 2 }).batch([{ method: 'drop', params: [] }, { method: 'ok', params: [] }]);
  assert.equal(d.filter((x) => !x.ok).length, 1);
  assert.throws(() => mk(f, { maxBatch: 0 }), /maxBatch/);
});
test('typed reads validate shapes', async () => {
  const chain = new FakeChain(); const r = new ChainReader(mk(chain.fetch));
  assert.equal(await r.chainId(), 1337n); assert.equal(await r.blockNumber(), 1000n);
  const b = await r.getBlock(5n); assert.equal(b.number, 5n); assert.match(b.hash, /^0x[0-9a-f]{64}$/);
  chain.override = (m) => (m === 'eth_chainId' ? '1337' : m === 'eth_getCode' ? '0xabc' : m === 'eth_getStorageAt' ? 'zz' : m === 'eth_getBlockByNumber' ? { number: '0x1' } : undefined);
  await assert.rejects(() => r.chainId(), /quantity/); await assert.rejects(() => r.getCode('0x1111111111111111111111111111111111111111', 5n), /hex/);
  await assert.rejects(() => r.getStorageAt('0x1111111111111111111111111111111111111111', `0x${'00'.repeat(32)}`, 5n), /storage/); await assert.rejects(() => r.getBlock(1n), /hash/);
  await assert.rejects(() => r.getLogs({ fromBlock: 5n, toBlock: 4n }), /inverted/);
  chain.override = (m) => (m === 'eth_getLogs' ? [{ address: 'x' }] : undefined);
  await assert.rejects(() => r.getLogs({ fromBlock: 1n, toBlock: 2n }), /topics|address/);
});
test('second endpoint: agreement, disagreement recorded, failure never blocks, unpinned reads are not compared', async () => {
  const a = new FakeChain(), b = new FakeChain();
  a.code.set('0x1111111111111111111111111111111111111111', '0x6001'); b.code.set('0x1111111111111111111111111111111111111111', '0x6002');
  const r = new ChainReader(mk(a.fetch), mk(b.fetch));
  assert.equal(await r.getCode('0x1111111111111111111111111111111111111111', 10n), '0x6001');
  assert.equal(r.disagreements.length, 1); assert.equal(r.disagreements[0]!.method, 'eth_getCode');
  await r.getCode('0x2222222222222222222222222222222222222222', 10n); assert.equal(r.disagreements.length, 1);
  b.head = 5n; await r.blockNumber(); assert.equal(r.disagreements.length, 1);   // head differs: expected, not compared
  const dead = new ChainReader(mk(a.fetch), mk(async () => { throw new Error('down'); }, { retries: 0 }));
  assert.equal(await dead.chainId(), 1337n); assert.equal(dead.secondaryFailures.length, 1);
  b.chainId = 1n; await r.chainId(); assert.equal(r.disagreements.length, 2);
  const many = await r.callMany([{ to: '0x1111111111111111111111111111111111111111', data: '0x' }], 3n).catch(() => null); void many;
});
test('platformFetch is opt-in', () => { assert.equal(typeof platformFetch(), 'function'); });

test('platformRpcClient builds a client over the platform transport and validates the endpoint', () => {
  const c = platformRpcClient('https://rpc.example/key-SECRET', { retries: 0 });
  assert.equal(c.label, 'https://rpc.example');
  assert.throws(() => platformRpcClient('ftp://x'), /http/);
});
