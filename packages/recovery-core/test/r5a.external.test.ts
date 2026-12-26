// R5a external-wallet submission, unit level (fake chain, fake EIP-1193 provider; the REAL EntryPoint, a REAL Rundler and a provider that really sends are in tests/recovery/e2e/r5a.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getAddress, keccak256, toHex } from 'viem';
import type { Address, Hex } from 'viem';
import { LocalSigner } from '../src/sign/local.ts';
import { signPlan, userSelected } from '../src/sign/flow.ts';
import { serializeOperationArtifact } from '../src/artifact/operation.ts';
import { SCHEDULE_PRAGUE } from '../src/plan/gas.ts';
import { encodeHandleOps } from '../src/abi.ts';
import { toPacked } from '../src/plan/operation.ts';
import { ENTRYPOINT_V09 } from '../src/hash.ts';
import * as sub from '../src/submit/index.ts';
import type { Eip1193Provider } from '../src/eip1193.ts';
import { ACCOUNT, binding, K, makeWorld, SKIP } from './planworld.ts';
import { keyAccess, scenario } from './signworld.ts';

const UOE = '0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f' as Hex;
const word = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const WALLET = getAddress('0x00000000000000000000000000000000000a11e7') as Address;   // the wallet's selected (gas-paying) account
interface FakeTx { from: Address; to: Address; input: Hex; nonce: bigint; value?: bigint; block?: bigint; status?: 0 | 1; event?: boolean }
async function setup() {
  const w = makeWorld(); const s = await scenario({}, w);
  const sg = await signPlan(s.plan, userSelected(K.A), new LocalSigner({ access: keyAccess() }), s.ref, s.opts); if (sg.status !== 'signed') throw new Error('x');
  const p = await sub.prepareSubmission(serializeOperationArtifact(sg.signedOperation), { reader: w.reader, context: binding(), session: s.ref }); assert.equal(p.state, 'ready'); const r = p.ready!;
  const st = { txs: new Map<string, FakeTx>(), latest: 5n, pending: 5n, balance: 10n ** 18n, code: new Map<string, Hex>() };
  const prev = w.chain.override!;
  const receiptOf = (h: string, t: FakeTx) => ({ transactionHash: h, status: toHex(t.status ?? 1), blockNumber: toHex(t.block!), blockHash: w.chain.blockHash(t.block!), from: t.from, to: t.to, gasUsed: '0x100', logs: t.event ? [logOf(h, t)] : [] });
  const logOf = (h: string, t: FakeTx) => ({ address: ENTRYPOINT_V09, topics: [UOE, r.userOpHash, word(BigInt(r.operation.sender)), word(0n)], data: `0x${word(r.operation.nonce).slice(2)}${word(1n).slice(2)}${word(1000n).slice(2)}${word(2000n).slice(2)}`, blockNumber: toHex(t.block!), blockHash: w.chain.blockHash(t.block!), transactionHash: h, logIndex: '0x3', removed: false });
  w.chain.override = (m, p) => {
    if (m === 'eth_getTransactionCount') return toHex(p[1] === 'pending' ? st.pending : st.latest);
    if (m === 'eth_getBalance' && p[0].toLowerCase() === WALLET.toLowerCase()) return toHex(st.balance);
    if (m === 'eth_getCode' && st.code.has(String(p[0]).toLowerCase())) return st.code.get(String(p[0]).toLowerCase());
    if (m === 'eth_getTransactionByHash') { const t = st.txs.get(p[0]); return t ? { hash: p[0], from: t.from, to: t.to, nonce: toHex(t.nonce), input: t.input, value: toHex(t.value ?? 0n), blockNumber: t.block === undefined ? null : toHex(t.block), blockHash: t.block === undefined ? null : w.chain.blockHash(t.block) } : null; }
    if (m === 'eth_getTransactionReceipt') { const t = st.txs.get(p[0]); return t && t.block !== undefined ? receiptOf(p[0], t) : null; }
    if (m === 'eth_getBlockByNumber' && p[1] === true && /^0x/.test(p[0])) { const n = BigInt(p[0]); if (n > w.chain.head) return null; return { number: p[0], hash: w.chain.blockHash(n), parentHash: w.chain.blockHash(n - 1n), timestamp: '0x1', transactions: [...st.txs.entries()].filter(([, t]) => t.block === n).map(([h, t]) => ({ hash: h, from: t.from, to: t.to, nonce: toHex(t.nonce), input: t.input, value: toHex(t.value ?? 0n) })) }; }
    if (m === 'eth_getLogs' && p[0].topics?.[0] === UOE) { const lo = BigInt(p[0].fromBlock), hi = BigInt(p[0].toBlock); return [...st.txs.entries()].filter(([, t]) => t.event && t.status !== 0 && t.block !== undefined && t.block >= lo && t.block <= hi).map(([h, t]) => logOf(h, t)); }
    return prev(m, p);
  };
  const guard = { reader: w.reader, session: s.ref };
  return { w, s, r, st, guard, ledger: new sub.SubmissionLedger(binding(), r.userOpHash) };
}
type X = Awaited<ReturnType<typeof setup>>;
interface Wallet extends Eip1193Provider { log: { method: string; params?: readonly unknown[] }[]; accounts: string[]; chainId: string; sendBehaviour: (params: any) => unknown | Promise<unknown> }
function wallet(): Wallet {
  const wl: Wallet = { log: [], accounts: [WALLET], chainId: '0x539', sendBehaviour: () => keccak256(toHex('default')),
    async request(a) { wl.log.push(a); if (a.method === 'eth_accounts') return wl.accounts; if (a.method === 'eth_chainId') return wl.chainId; if (a.method === 'eth_sendTransaction') return wl.sendBehaviour((a.params as any[])[0]); throw new Error(`unexpected method ${a.method}`); } };
  return wl;
}
const authorities = (x: X) => [x.s.plan.authenticator.address, x.s.plan.replacement.address, K.B];
const opts = (x: X, wl: Wallet, over: Record<string, unknown> = {}) => ({ provider: wl, reader: x.w.reader, guard: x.guard, authorities: authorities(x), schedule: SCHEDULE_PRAGUE, ...over });
const prepared = async (x: X, wl: Wallet, over: Record<string, unknown> = {}) => { const r = await sub.prepareExternalSubmission(x.r, opts(x, wl, over)); assert.equal(r.state, 'prepared', JSON.stringify((r as any).detail)); return (r as { prepared: sub.ExternalPrepared }).prepared; };
const carrying = (x: X, beneficiary: Address = WALLET): Hex => encodeHandleOps([{ ...toPacked(x.r.operation, x.r.signature), signature: x.r.signature }], beneficiary);
const SEND = { ...{} } as const; void SEND;

test('preflight: the wallet is asked ONLY eth_accounts and eth_chainId; ready for a plain funded account; the report says nothing was sent', SKIP, async () => {
  const x = await setup(); const wl = wallet();
  const rep = await sub.checkExternalSubmitter({ provider: wl, reader: x.w.reader, binding: binding(), operation: x.r.operation, authorities: authorities(x), schedule: SCHEDULE_PRAGUE });
  assert.equal(rep.ready, true, rep.problems.join()); assert.equal(rep.submitter, WALLET); assert.equal(rep.sentNothing, true);
  assert.deepEqual(wl.log.map((c) => c.method), ['eth_accounts', 'eth_chainId']); assert.deepEqual(rep.providerMethods, ['eth_accounts', 'eth_chainId']);
  assert.ok(rep.gasLimit! > 21_000n && rep.worstCaseCost! > 0n && rep.balance === 10n ** 18n);
  // the cost is computed WITHOUT the real signature: the preflight input is the unsigned operation; the real signature never appears in anything the wallet saw
  assert.ok(!JSON.stringify(wl.log).includes(x.r.signature.slice(2, 40)));
});
test('preflight refusals: no account, wrong network (never switched), account changed, delegated, contract, authority separation, key state, funding with a ROUNDED-UP recommendation, no gas bound', SKIP, async () => {
  const x = await setup(); const wl = wallet(); const base = { provider: wl, reader: x.w.reader, binding: binding(), operation: x.r.operation, authorities: authorities(x), schedule: SCHEDULE_PRAGUE };
  const chk = (o: Record<string, unknown> = {}) => sub.checkExternalSubmitter({ ...base, ...o } as never);
  wl.accounts = []; let r = await chk(); assert.equal(r.ready, false); assert.match(r.problems.join(), /account:/); wl.accounts = [WALLET];
  wl.chainId = '0xa4b1'; r = await chk(); assert.match(r.problems.join(), /network:.*chain 42161.*target is chain 1337.*never switches/); assert.equal(r.providerChainId, 42161n); assert.ok(wl.log.every((c) => c.method === 'eth_accounts' || c.method === 'eth_chainId')); wl.chainId = 'garbage'; assert.match((await chk()).problems.join(), /invalid chain id/); wl.chainId = '0x539';
  r = await chk({ expectedSubmitter: K.F3 }); assert.match(r.problems.join(), /account-changed/);
  x.st.code.set(WALLET.toLowerCase(), `0xef0100${'ab'.repeat(20)}`); r = await chk(); assert.match(r.problems.join(), /eoa-code.*DELEGATED.*Reentrancy/); x.st.code.set(WALLET.toLowerCase(), '0x6001'); assert.match((await chk()).problems.join(), /smart-contract wallet/); x.st.code.delete(WALLET.toLowerCase());
  for (const a of [x.s.plan.authenticator.address, x.s.plan.replacement.address, K.B]) { wl.accounts = [a]; assert.match((await chk()).problems.join(), /separation:/, a); }   // the authenticator, the replacement and a known active authority are never accepted as the gas payer
  wl.accounts = [K.C]; assert.match((await chk({ authorities: [] })).problems.join(), /not-account-key.*state 2/); wl.accounts = [WALLET];   // a retired authority of the account, even when not in the given list
  wl.accounts = [ACCOUNT]; assert.match((await chk()).problems.join(), /submitter-identity/); wl.accounts = [WALLET];
  x.st.balance = 1_000_000_000_000_000n; r = await chk(); assert.equal(r.ready, false); assert.ok(r.funding && r.funding.recommendedWei >= r.funding.shortfallWei); assert.match(r.problems.join(), /funding:/); assert.equal(r.funding!.exactEth.length > 0, true); x.st.balance = 10n ** 18n;
  assert.match((await chk({ schedule: 'amsterdam-eip8037-state-gas' })).problems.join(), /gas-bound/);
  // a provider that throws or hangs is a failed check, never an exception
  const broken: Eip1193Provider = { request: async () => { throw new Error('wallet locked'); } }; r = await chk({ provider: broken }); assert.equal(r.ready, false); assert.match(r.problems.join(), /could not be read/);
  const hang: Eip1193Provider = { request: () => new Promise(() => undefined) }; r = await chk({ provider: hang, providerTimeoutMs: 30 }); assert.equal(r.ready, false);
});
test('prepare: the exact request {from,to,data,value,gas} is verified independently; to = EntryPoint, value 0, beneficiary = the submitting account by default; nothing but the two preflight queries reached the wallet', SKIP, async () => {
  const x = await setup(); const wl = wallet(); const p = await prepared(x, wl);
  assert.equal(p.request.from, WALLET); assert.equal(p.request.to, ENTRYPOINT_V09); assert.equal(p.request.value, '0x0'); assert.equal(p.request.data, carrying(x)); assert.match(p.request.gas!, /^0x[0-9a-f]+$/); assert.equal(p.beneficiary, WALLET);
  assert.equal(p.review.calldataVerified, true); assert.equal(p.review.destination, ENTRYPOINT_V09); assert.equal(p.review.chainId, 1337); assert.ok(p.review.disclosure.includes('its own RPC')); assert.ok(p.review.limits.includes('cannot re-send'));
  assert.deepEqual(wl.log.map((c) => c.method), ['eth_accounts', 'eth_chainId']); assert.equal(sub.isExternalPrepared(p), true); assert.equal(sub.isExternalPrepared({ ...p }), false); assert.equal(x.ledger.disclosures.length, 0);
  const other = await sub.prepareExternalSubmission(x.r, opts(x, wallet(), { beneficiary: K.F4 })); assert.equal(other.state, 'prepared'); assert.equal((other as any).prepared.review.beneficiary, K.F4);
  assert.equal((await prepared(x, wallet(), { omitGas: true })).request.gas, undefined);
  await assert.rejects(() => sub.prepareExternalSubmission({ ...x.r } as never, opts(x, wl)), /prepareSubmission/);
  // an operation that no longer passes the chain checks is refused before the wallet is asked anything
  x.w.nonce = 9n; const wl2 = wallet(); const stale = await sub.prepareExternalSubmission(x.r, opts(x, wl2)); assert.equal(stale.state, 'refused'); assert.equal(wl2.log.length, 0); x.w.nonce = 7n;
  const wl3 = wallet(); wl3.chainId = '0x1'; const wrong = await sub.prepareExternalSubmission(x.r, opts(x, wl3)); assert.equal(wrong.state, 'refused'); assert.match((wrong as any).detail, /network/);
});
test('send: the disclosure is recorded BEFORE the request; the real signature appears in exactly one request (eth_sendTransaction params); the returned hash is stored; no retransmission, no new signature', SKIP, async () => {
  const x = await setup(); const wl = wallet(); const p = await prepared(x, wl); let seen = '';
  wl.sendBehaviour = (params) => { seen = `${x.ledger.disclosures.length}|${x.ledger.external[0]!.outcome}`; assert.equal(params.data, carrying(x)); assert.deepEqual(Object.keys(params).sort(), ['data', 'from', 'gas', 'to', 'value']); return `0x${'ab'.repeat(32)}`; };
  const res = await sub.submitViaExternalWallet(p, { ...opts(x, wl), ledger: x.ledger });
  assert.equal(res.state, 'submitted'); assert.equal(res.txHash, `0x${'ab'.repeat(32)}`); assert.equal(seen, '1|attempting'); assert.equal(res.retransmission, 'not-available'); assert.equal(res.requestsBunkerSignature, false);
  assert.deepEqual(x.ledger.disclosures.map((d) => d.method), ['external-wallet-send']); assert.equal(x.ledger.external[0]!.outcome, 'submitted'); assert.equal(x.ledger.outer.length, 0);
  assert.equal(wl.log.filter((c) => c.method === 'eth_sendTransaction').length, 1);
  // only the one send request contains the signature
  assert.deepEqual(wl.log.filter((c) => JSON.stringify(c).includes(x.r.signature.slice(2))).map((c) => c.method), ['eth_sendTransaction']);
  // a second request over an UNRESOLVED earlier one is refused (never a second transaction over an unknown one)
  const again = await sub.submitViaExternalWallet(p, { ...opts(x, wl), ledger: x.ledger }); assert.equal(again.state, 'refused'); assert.match(again.detail, /unresolved/);
  assert.equal(wl.log.filter((c) => c.method === 'eth_sendTransaction').length, 1);
  assert.equal(JSON.stringify(x.ledger.exportJson()).includes(x.r.signature.slice(2)), false);   // the exported ledger holds no signature; external attempts are not exported
});
test('final guard: an account change, a network change, a funding drop, a stale nonce or a newly delegated account between review and request all refuse; the wallet is never asked to send', SKIP, async () => {
  const x = await setup(); const wl = wallet(); const p = await prepared(x, wl); const sendCount = () => wl.log.filter((c) => c.method === 'eth_sendTransaction').length;
  const go = () => sub.submitViaExternalWallet(p, { ...opts(x, wl), ledger: x.ledger });
  wl.accounts = [K.F3]; let r = await go(); assert.equal(r.state, 'refused'); assert.match(r.detail, /conditions changed|account-changed/); wl.accounts = [WALLET];
  wl.chainId = '0x1'; r = await go(); assert.equal(r.state, 'refused'); assert.match(r.detail, /network/); wl.chainId = '0x539';
  x.st.balance = 1n; r = await go(); assert.equal(r.state, 'refused'); assert.match(r.detail, /funding/); x.st.balance = 10n ** 18n;
  x.st.code.set(WALLET.toLowerCase(), `0xef0100${'cd'.repeat(20)}`); r = await go(); assert.equal(r.state, 'refused'); assert.match(r.detail, /DELEGATED/); x.st.code.delete(WALLET.toLowerCase());
  x.w.nonce = 9n; r = await go(); assert.equal(r.state, 'refused'); assert.ok(r.failures!.some((f) => f.code === 'stale-nonce')); x.w.nonce = 7n;
  assert.equal(sendCount(), 0); assert.equal(x.ledger.disclosures.length, 0); assert.equal(x.ledger.external.length, 0);
  assert.equal((await go()).state, 'submitted'); assert.equal(sendCount(), 1);
});
test('wallet answers: 4001 is rejected-by-wallet (a wallet REPORT: disclosure stays, no hash, operation kept, no new signature); ANY other error, a timeout and a malformed answer are ambiguous (never "nothing was sent"); an unresolved attempt blocks another request', SKIP, async () => {
  const run = async (behave: (p: any) => unknown, t?: number) => { const x = await setup(); const wl = wallet(); wl.sendBehaviour = behave; const p = await prepared(x, wl); const r = await sub.submitViaExternalWallet(p, { ...opts(x, wl), ledger: x.ledger, ...(t ? { requestTimeoutMs: t } : {}) }); return { x, r, wl, p }; };
  const rej = await run(() => { throw Object.assign(new Error('User rejected the request.'), { code: 4001 }); }); assert.equal(rej.r.state, 'rejected-by-wallet'); assert.equal(rej.r.errorCode, 4001); assert.equal(rej.x.ledger.external[0]!.outcome, 'rejected-by-wallet');
  assert.equal(rej.r.txHash, undefined, 'no hash was returned'); assert.equal(rej.r.signatureDisclosedToWallet, true); assert.equal(rej.r.requestsBunkerSignature, false);
  assert.doesNotMatch(rej.r.detail, /nothing was sent|not sent/i); assert.match(rej.r.detail, /rejected/); assert.match(rej.r.detail, /no transaction hash/); assert.match(rej.r.detail, /already handed to the wallet/); assert.match(rej.r.detail, /may have been forwarded/); assert.match(rej.r.detail, /potentially exposed/); assert.match(rej.r.detail, /not proof that no transaction was broadcast/); assert.match(rej.r.detail, /signed operation is kept/); assert.match(rej.r.detail, /no new recovery signature/);
  // the disclosure recorded before the request is NOT cleared or downgraded by the rejection
  assert.equal(rej.x.ledger.disclosures.length, 1); assert.equal(rej.x.ledger.disclosures[0]!.method, 'external-wallet-send'); assert.equal(rej.x.ledger.disclosures[0]!.userOpHash, rej.p.op.userOpHash);
  for (const [name, f] of [['internal', () => { throw Object.assign(new Error('Internal JSON-RPC error.'), { code: -32603 }); }], ['disconnected', () => { throw Object.assign(new Error('disconnected'), { code: 4900 }); }], ['unauthorized', () => { throw Object.assign(new Error('nope'), { code: 4100 }); }], ['plain', () => { throw new Error('boom'); }], ['non-hash', () => 'ok'], ['object', () => ({ hash: 'x' })]] as const) {
    const a = await run(f); assert.equal(a.r.state, 'ambiguous', name); assert.equal(a.x.ledger.external[0]!.outcome, 'ambiguous'); assert.match(a.r.detail, /NOT|may or may not|does NOT prove/i);
    const second = await sub.submitViaExternalWallet(a.p, { ...opts(a.x, a.wl), ledger: a.x.ledger }); assert.equal(second.state, 'refused', name);   // unresolved: reconcile first
  }
  const slow = await run(() => new Promise(() => undefined), 40); assert.equal(slow.r.state, 'ambiguous'); assert.match(slow.r.detail, /did not answer/);
  // after a user rejection the user may simply try again
  const x = await setup(); const wl = wallet(); wl.sendBehaviour = () => { throw Object.assign(new Error('rejected'), { code: 4001 }); }; const p = await prepared(x, wl); await sub.submitViaExternalWallet(p, { ...opts(x, wl), ledger: x.ledger });
  const sigBefore = p.op.signature, hashBefore = p.op.userOpHash, dataBefore = p.request.data; let again: any;
  wl.sendBehaviour = (params: any) => { again = params; return `0x${'cd'.repeat(32)}`; }; assert.equal((await sub.submitViaExternalWallet(p, { ...opts(x, wl), ledger: x.ledger })).state, 'submitted');
  // the SAME signed operation (same hash, same signature bytes, same calldata) goes out again: no new Bunker signature exists or is requested; each request is a recorded disclosure
  assert.equal(p.op.signature, sigBefore); assert.equal(p.op.userOpHash, hashBefore); assert.equal(again.data, dataBefore); assert.equal(x.ledger.disclosures.length, 2);
});

// ---- reconciliation ------------------------------------------------------------------------------------------------------------------------
const reconcile = (x: X, o: Partial<Parameters<typeof sub.reconcileExternalSubmission>[0]> = {}) => sub.reconcileExternalSubmission({ reader: x.w.reader, op: x.r, ledger: x.ledger, ...o });
async function sent(x: X, hash: Hex, behave: 'hash' | 'error' = 'hash') {
  const wl = wallet(); wl.sendBehaviour = behave === 'hash' ? () => hash : () => { throw Object.assign(new Error('Internal JSON-RPC error.'), { code: -32603 }); };
  const p = await prepared(x, wl); const r = await sub.submitViaExternalWallet(p, { ...opts(x, wl), ledger: x.ledger }); return { wl, p, r };
}
const H1 = `0x${'11'.repeat(32)}` as Hex, H2 = `0x${'22'.repeat(32)}` as Hex, H3 = `0x${'33'.repeat(32)}` as Hex;
test('reconcile: pending (known to the node, carries this operation), included (verified sender, destination, value, calldata, receipt, event), reverted', SKIP, async () => {
  const x = await setup(); await sent(x, H1);
  x.st.txs.set(H1, { from: WALLET, to: ENTRYPOINT_V09, input: carrying(x), nonce: 5n });
  let r = await reconcile(x); assert.equal(r.state, 'pending'); assert.equal(r.fallback, 'wait'); assert.equal(x.ledger.external[0]!.observedNonce, 5n); assert.equal(r.exactRetransmissionClaimed, false); assert.equal(r.requestsBunkerSignature, false);
  x.w.chain.head = 1003n; x.st.txs.set(H1, { ...x.st.txs.get(H1)!, block: 1002n, event: true });
  r = await reconcile(x); assert.equal(r.state, 'included', r.detail); assert.equal(r.txHash, H1); assert.equal(r.verification!.senderIsSubmitter, true); assert.equal(r.verification!.destinationIsEntryPoint, true); assert.equal(r.verification!.valueIsZero, true); assert.equal(r.verification!.calldataCarriesOperation, true);
  assert.equal(r.verification!.event!.success, true); assert.equal(r.verification!.receipt!.blockStillCanonical, true); assert.equal(r.fallback, 'not-needed'); assert.deepEqual(r.completionHint, { txHash: H1 }); assert.equal(x.ledger.external[0]!.resolved, 'included'); assert.equal(r.replacedHash, undefined);
  const y = await setup(); await sent(y, H2); y.w.chain.head = 1003n; y.st.txs.set(H2, { from: WALLET, to: ENTRYPOINT_V09, input: carrying(y), nonce: 5n, block: 1002n, status: 0 });
  const rv = await reconcile(y); assert.equal(rv.state, 'reverted'); assert.equal(rv.fallback, 'allowed'); assert.equal(y.ledger.external[0]!.resolved, 'reverted');
  // once resolved, the user may try again (a revert did not execute the operation)
  assert.equal(y.ledger.external.filter((a) => !a.resolved).length, 0);
});
test('reconcile: a wallet-managed speed-up (another hash, same calldata) is found by the UserOperationEvent and reported as included under the NEW hash', SKIP, async () => {
  const x = await setup(); await sent(x, H1); x.w.chain.head = 1004n;
  x.st.txs.set(H3, { from: WALLET, to: ENTRYPOINT_V09, input: carrying(x), nonce: 5n, block: 1003n, event: true });   // H1 itself is unknown to the node
  const r = await reconcile(x); assert.equal(r.state, 'included'); assert.equal(r.txHash, H3); assert.equal(r.replacedHash, true); assert.match(r.detail, /replaced or sped up/); assert.deepEqual(r.candidates.map((c) => c.status), ['unknown', 'mined']);
});
test('reconcile: an included transaction by ANOTHER sender, with another beneficiary or another calldata shape is still reported with its problems; a different transaction under the wallet\'s hash is ambiguous, never a success', SKIP, async () => {
  const x = await setup(); await sent(x, H1); x.w.chain.head = 1004n;
  x.st.txs.set(H3, { from: K.F4, to: ENTRYPOINT_V09, input: carrying(x, K.F5), nonce: 1n, block: 1003n, event: true });
  const r = await reconcile(x); assert.equal(r.state, 'included'); assert.equal(r.verification!.senderIsSubmitter, false); assert.match(r.detail, /not the wallet account/); assert.equal(r.verification!.beneficiary, K.F5);
  const y = await setup(); await sent(y, H1); y.w.chain.head = 1004n;
  y.st.txs.set(H1, { from: WALLET, to: ENTRYPOINT_V09, input: encodeHandleOps([], WALLET), nonce: 5n, block: 1003n });   // the hash the wallet gave names something else
  const m = await reconcile(y); assert.equal(m.state, 'ambiguous'); assert.match(m.detail, /does NOT carry exactly this operation/); assert.equal(m.fallback, 'allowed-with-acknowledgement');
  const z = await setup(); await sent(z, H1); z.w.chain.head = 1004n; z.st.txs.set(H1, { from: WALLET, to: ENTRYPOINT_V09, input: carrying(z), nonce: 5n, block: 1003n, value: 1n });   // value non-zero, no event
  assert.equal((await reconcile(z)).state, 'ambiguous');
});
test('reconcile: replaced (the nonce was consumed by another transaction, e.g. a cancellation), dropped (unknown, nonce free), no-transaction-found (user rejection; an observation, not proof), ambiguous (error, nothing found) and the bounded scan finds a reverted transaction without any hash', SKIP, async () => {
  const x = await setup(); await sent(x, H1); x.w.chain.head = 1004n; x.st.latest = 6n;
  let r = await reconcile(x); assert.equal(r.state, 'replaced'); assert.equal(r.fallback, 'allowed'); assert.match(r.detail, /another transaction used the nonce/);
  const d = await setup(); await sent(d, H1); r = await reconcile(d); assert.equal(r.state, 'dropped'); assert.equal(r.fallback, 'allowed-with-acknowledgement'); assert.equal(d.ledger.external[0]!.resolved, undefined);   // dropped is NOT resolved: the wallet may still hold it
  const n = await setup(); const wl = wallet(); wl.sendBehaviour = () => { throw Object.assign(new Error('no'), { code: 4001 }); }; const p = await prepared(n, wl); await sub.submitViaExternalWallet(p, { ...opts(n, wl), ledger: n.ledger });
  r = await reconcile(n); assert.equal(r.state, 'no-transaction-found'); assert.equal(r.fallback, 'allowed'); assert.equal(n.ledger.external[0]!.resolved, 'no-transaction-found'); assert.match(r.detail, /no transaction for this operation was found on the chain so far/); assert.doesNotMatch(r.detail, /not sent/i); assert.equal(n.ledger.disclosures.length, 1); assert.equal(r.requestsBunkerSignature, false);
  const a = await setup(); await sent(a, H1, 'error'); a.w.chain.head = 1004n; r = await reconcile(a); assert.equal(r.state, 'ambiguous'); assert.equal(r.fallback, 'allowed-with-acknowledgement'); assert.equal(a.ledger.external[0]!.resolved, undefined); assert.ok(r.scan.method.includes('submitter handleOps scan'));
  a.st.latest = 6n; assert.equal((await reconcile(a)).state, 'ambiguous');   // a consumed nonce without a hash is NOT enough to say "replaced"
  // no hash at all: the bounded block scan finds a REVERTED handleOps of the submitter that carries exactly this operation
  a.st.txs.set(H2, { from: WALLET, to: ENTRYPOINT_V09, input: carrying(a), nonce: 5n, block: 1002n, status: 0 }); r = await reconcile(a); assert.equal(r.state, 'reverted'); assert.equal(r.txHash, H2);
  // ... and one that is MINED successfully is found by the event scan
  const b = await setup(); await sent(b, H1, 'error'); b.w.chain.head = 1004n; b.st.txs.set(H2, { from: WALLET, to: ENTRYPOINT_V09, input: carrying(b), nonce: 5n, block: 1002n, event: true }); r = await reconcile(b); assert.equal(r.state, 'included'); assert.equal(r.txHash, H2);
  // the scan is bounded and says so
  const c = await setup(); await sent(c, H1, 'error'); c.w.chain.head = 5000n; r = await reconcile(c, { maxBlockScan: 10, maxEventScanBlocks: 4000n }); assert.equal(r.scan.complete, false); assert.equal(r.state, 'ambiguous');
});
test('reconcile never touches a signer: the module imports no signing code, requests no signature, and the same ReadyOperation can still go to a bundler or a local key afterwards', SKIP, async () => {
  const x = await setup(); await sent(x, H1); x.st.latest = 6n; x.w.chain.head = 1004n; const r = await reconcile(x); assert.equal(r.state, 'replaced');
  // the SAME ReadyOperation is accepted by the bundler path after the reconciliation (no new Bunker signature anywhere)
  const calls: string[] = [];
  const { RpcClient } = await import('../src/rpc.ts');
  const bundler = new RpcClient({ endpoint: 'http://b.test', retries: 0, fetch: async (_u, init) => { const q = JSON.parse(init.body); calls.push(q.method); return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: q.id, result: x.r.userOpHash }) }; } });
  const res = await sub.submitToBundler(x.r, bundler, x.ledger, x.guard); assert.equal(res.state, 'accepted'); assert.deepEqual(calls, ['eth_sendUserOperation']);
  assert.deepEqual(x.ledger.disclosures.map((d) => d.method), ['external-wallet-send', 'bundler-send']);
});
test('exported constants: the disclosure caveat and the limits text', () => {
  assert.match(sub.EXTERNAL_WALLET_DISCLOSURE_TEXT, /own RPC provider or to a transaction-simulation or security service/); assert.match(sub.EXTERNAL_WALLET_DISCLOSURE_TEXT, /Nothing is sent to the wallet while the operation is being prepared/);
  assert.match(sub.EXTERNAL_WALLET_LIMITS_TEXT, /cannot re-send those exact bytes/); assert.match(sub.EXTERNAL_WALLET_LIMITS_TEXT, /NOT requested again/);
});

test('review: the maximum UserOperation fee is the exact amount authorized by the signature; the outer estimate is labelled an estimate; the request carries a gas suggestion and no fee fields', SKIP, async () => {
  const x = await setup(); const wl = wallet(); const p = await prepared(x, wl); const o = p.op.operation;
  assert.equal(p.review.maxUserOperationFee, (o.verificationGasLimit + o.callGasLimit + o.preVerificationGas) * o.maxFeePerGas); assert.equal(p.report.maxUserOperationFee, p.review.maxUserOperationFee);
  assert.deepEqual(Object.keys(p.request).sort().filter((k) => k !== 'gas'), ['data', 'from', 'to', 'value']); assert.equal(p.review.requestCarriesGas, true);
  const f = p.report.checks.find((c) => c.id === 'funding')!; assert.match(f.detail, /OUR ESTIMATE/); assert.match(f.detail, /does not constrain the wallet/); assert.match(f.detail, /chooses the actual outer fees/); assert.doesNotMatch(f.detail, /worst-case/i);
});
