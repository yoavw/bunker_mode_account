// Classification of a failed sendRawTransaction, the nonce allocation rule and validation of stored outer-transaction bytes (no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { privateKeyToAccount } from 'viem/accounts';
import { keccak256 } from 'viem';
import { allocateEoaNonce, classifySendError, EoaNonceBlocked, validateStoredRaw } from '../src/eoa-tx.ts';
import { ExposureJournal } from '../src/exposure.ts';
import { MemoryStore } from '../src/journal.ts';

const rpc = (message: string, name = 'RpcRequestError', code = -32000) => Object.assign(new Error(message), { name, code });
test('classification: only a RECOGNISED validation refusal from the node is "rejected"; internal errors, unrecognised texts and transport failures are "unknown"; "unknown transaction" is not "known transaction"', () => {
  assert.equal(classifySendError(rpc('exceeds block gas limit')).kind, 'rejected');
  assert.equal(classifySendError(rpc('insufficient funds for gas * price + value')).kind, 'rejected');
  assert.equal(classifySendError(rpc('internal error', 'InternalRpcError', -32603)).kind, 'unknown', 'an internal JSON-RPC error proves nothing about propagation');
  assert.equal(classifySendError(rpc('Internal error: transaction pool is full')).kind, 'unknown');
  assert.equal(classifySendError(rpc('something the node said that we do not recognise')).kind, 'unknown');
  assert.equal(classifySendError(rpc('unknown transaction')).kind, 'unknown');
  assert.equal(classifySendError(rpc('known transaction: 0xabc')).kind, 'known');
  assert.equal(classifySendError(rpc('already known')).kind, 'known');
  assert.equal(classifySendError(Object.assign(new Error('x'), { cause: rpc('ALREADY KNOWN') })).kind, 'known');
  assert.equal(classifySendError(rpc('nonce too low')).kind, 'unknown', 'our own transaction may be the one that was mined');
  assert.equal(classifySendError(Object.assign(new TypeError('fetch failed'), {})).kind, 'unknown');
  assert.equal(classifySendError(rpc('HTTP request failed', 'HttpRequestError', 500)).kind, 'unknown');
  assert.equal(classifySendError(Object.assign(new Error('timed out'), { name: 'TimeoutError' })).kind, 'unknown');
  assert.equal(classifySendError(new Error('something unrecognised')).kind, 'unknown');
  assert.equal(classifySendError(Object.assign(new Error('exceeds block gas limit'), { name: 'RpcRequestError' })).kind, 'unknown', 'no numeric code: not an answer from a node');
});

const A = '0x00000000000000000000000000000000000000aa'; const FROM = '0x000000000000000000000000000000000000000f';
const client = (latest: number, pending: number) => ({ getTransactionCount: async ({ blockTag }: { blockTag: string }) => (blockTag === 'latest' ? latest : pending) }) as never;
type H = `0x${string}`;
const attempt = (nonce: number, extra: Record<string, unknown> = {}) => ({ txHash: `0x${nonce.toString(16).padStart(64, '0')}`, from: FROM, nonce, chainId: 1, purpose: 'deposit', to: A, raw: '0x02', ...extra }) as { txHash: H } & Record<string, unknown>;
const result = (h: `0x${string}`, ok: boolean, kind?: string, endpoint?: string) => ({ txHash: h, ok, ...(kind ? { kind } : {}), detail: kind ?? 'accepted', ...(endpoint ? { endpoint } : {}) });
test('nonce allocation: a recorded transaction holds its nonce until the chain consumed it, whatever any RPC answered; a later refusal never erases earlier uncertainty; restart changes nothing', async () => {
  const store = new MemoryStore(); const j = new ExposureJournal(store);
  assert.equal(await allocateEoaNonce(client(3, 3), j, FROM, 1), 3);
  const t3 = attempt(3); await j.append('eoa.tx.attempt', t3);
  await assert.rejects(() => allocateEoaNonce(client(3, 3), j, FROM, 1), EoaNonceBlocked); // recorded, not visible to the RPC
  assert.equal(await allocateEoaNonce(client(3, 4), j, FROM, 1), 4); // visible in the pool
  assert.equal(await allocateEoaNonce(client(4, 4), j, FROM, 1), 4); // consumed on chain
  // (1) an explicit refusal alone does NOT release the nonce
  await j.append('eoa.tx.result', result(t3.txHash, false, 'rejected', 'http://a'));
  await assert.rejects(() => allocateEoaNonce(client(3, 3), j, FROM, 1), EoaNonceBlocked);
  // (2) initial UNKNOWN outcome followed by a rejection: the history keeps the uncertainty (monotonic), the nonce stays held
  const t5 = attempt(5, { txHash: `0x${'55'.repeat(32)}` }); await j.append('eoa.tx.attempt', t5);
  await j.append('eoa.tx.result', result(t5.txHash, false, 'unknown', 'http://a')); await j.append('eoa.tx.resend', { txHash: t5.txHash, endpoint: 'http://b' }); await j.append('eoa.tx.result', { ...result(t5.txHash, false, 'rejected', 'http://b'), resend: true });
  let tx = j.ledger().eoaTxs.get(t5.txHash)!;
  assert.equal(tx.kind, 'unknown'); assert.equal(tx.outcomes.length, 2); assert.equal(tx.attempts, 2); assert.equal(tx.ok, false);
  await assert.rejects(() => allocateEoaNonce(client(5, 5), j, FROM, 1), EoaNonceBlocked);
  // (3) initial ACCEPTANCE followed by a rejection at ANOTHER RPC: still accepted (ok stays true), still held until mined
  const t6 = attempt(6, { txHash: `0x${'66'.repeat(32)}` }); await j.append('eoa.tx.attempt', t6);
  await j.append('eoa.tx.result', result(t6.txHash, true, undefined, 'http://a')); await j.append('eoa.tx.resend', { txHash: t6.txHash, endpoint: 'http://b' }); await j.append('eoa.tx.result', { ...result(t6.txHash, false, 'rejected', 'http://b'), resend: true });
  tx = j.ledger().eoaTxs.get(t6.txHash)!; assert.equal(tx.ok, true); assert.deepEqual(tx.outcomes.map((o) => o.endpoint), ['http://a', 'http://b']);
  await assert.rejects(() => allocateEoaNonce(client(6, 6), j, FROM, 1), EoaNonceBlocked);
  // (4) restart: a new journal object over the same entries gives the same answers; only chain consumption frees the nonces
  const again = new ExposureJournal(store);
  await assert.rejects(() => allocateEoaNonce(client(6, 6), again, FROM, 1), EoaNonceBlocked);
  assert.equal(await allocateEoaNonce(client(7, 7), again, FROM, 1), 7);
  assert.equal(await allocateEoaNonce(client(9, 9), new ExposureJournal(new MemoryStore()), `0x${'12'.repeat(20)}`, 1), 9, 'another EOA is unaffected');
});
test('stored bytes are validated against the journal: hash, chain, nonce, destination, sender', async () => {
  const acct = privateKeyToAccount(`0x${'11'.repeat(32)}`);
  const raw = await acct.signTransaction({ type: 'eip1559', chainId: 1337, to: A, nonce: 5, gas: 21000n, maxFeePerGas: 10n, maxPriorityFeePerGas: 1n, value: 0n, data: '0x' });
  const ok = { txHash: keccak256(raw), from: acct.address, to: A as `0x${string}`, chainId: 1337, nonce: 5 };
  await validateStoredRaw(raw, ok);
  await assert.rejects(() => validateStoredRaw(raw, { ...ok, nonce: 6 }), /nonce/);
  await assert.rejects(() => validateStoredRaw(raw, { ...ok, chainId: 1 }), /chain/);
  await assert.rejects(() => validateStoredRaw(raw, { ...ok, to: `0x${'dd'.repeat(20)}` }), /addressed/);
  await assert.rejects(() => validateStoredRaw(raw, { ...ok, from: `0x${'dd'.repeat(20)}` }), /signed by/);
  await assert.rejects(() => validateStoredRaw(raw, { ...ok, txHash: `0x${'00'.repeat(32)}` }), /hash/);
});
