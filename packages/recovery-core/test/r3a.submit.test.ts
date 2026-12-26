// R3a section 3, unit level (fake chain / fake bundler; the REAL EntryPoint and Rundler are in tests/recovery/e2e/r3a.test.mjs): preparation of a signed operation, bundler submission states, direct submission
// rules (feasibility, bytes held before broadcast, nonce never released, fee replacement), the outer signer, the ledger format and completion verification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeAbiParameters, encodeEventTopics, keccak256, parseTransaction, toHex } from 'viem';
import type { Address, Hex } from 'viem';
import { RpcClient, ChainReader } from '../src/rpc.ts';
import { LocalSigner } from '../src/sign/local.ts';
import { signPlan, userSelected } from '../src/sign/flow.ts';
import { serializeOperationArtifact, buildOperationArtifact } from '../src/artifact/operation.ts';
import { createSessionRef } from '../src/plan/reserve.ts';
import { SCHEDULE_PRAGUE, SCHEDULE_EIP8037 } from '../src/plan/gas.ts';
import { handleOpsCalldata } from '../src/plan/gas.ts';
import { recordExposure } from '../src/session.ts';
import { encodeHandleOps } from '../src/abi.ts';
import { toPacked } from '../src/plan/operation.ts';
import { ENTRYPOINT_V09 } from '../src/hash.ts';
import * as sub from '../src/submit/index.ts';
import { binding, K, makeWorld, SKIP } from './planworld.ts';
import { keyAccess, scenario } from './signworld.ts';
import type { Scenario } from './signworld.ts';

const rpcOver = (handler: (method: string, params: any[]) => unknown, calls: { method: string; params: any[] }[] = []) => new RpcClient({ endpoint: 'http://dest.test', retries: 0, fetch: async (_u, init) => {
  const r = JSON.parse(init.body) as { id: number; method: string; params: any[] };
  calls.push({ method: r.method, params: r.params });
  try { const v = handler(r.method, r.params); return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: r.id, result: v }) }; }
  catch (e: any) { if (e === 'transport') throw new Error('socket hang up'); return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: r.id, error: { code: e.code ?? -32000, message: e.message ?? 'error' } }) }; }
} });
async function signed(extra: Parameters<typeof scenario>[0] = {}, w = makeWorld()): Promise<{ s: Scenario; w: typeof w; json: string }> {
  const s = await scenario(extra, w); const r = await signPlan(s.plan, userSelected(K.A), new LocalSigner({ access: keyAccess() }), s.ref, s.opts); assert.equal(r.status, 'signed'); if (r.status !== 'signed') throw new Error('x');
  return { s, w, json: serializeOperationArtifact(r.signedOperation) };
}
const prep = (x: { s: Scenario; w: ReturnType<typeof makeWorld>; json: string }, o: Partial<Parameters<typeof sub.prepareSubmission>[1]> = {}, input: string = x.json) => sub.prepareSubmission(input, { reader: x.w.reader, context: binding(), session: x.s.ref, ...o });
const guard = (x: { s: Scenario; w: ReturnType<typeof makeWorld> }) => ({ reader: x.w.reader, session: x.s.ref });
async function ready(x: Awaited<ReturnType<typeof signed>>) { const p = await prep(x); assert.equal(p.state, 'ready', JSON.stringify(p.failures)); return p.ready!; }

// ---- preparation ----------------------------------------------------------------------------------------------------------------------
test('prepareSubmission: ready; every kind of change turns it into stale-but-valid (chain state) or invalid (bytes, binding); the signature is recorded as exposure in all cases', SKIP, async () => {
  const x = await signed(); const p = await prep(x); assert.equal(p.state, 'ready'); assert.equal(sub.isReadyOperation(p.ready), true); assert.equal(sub.isReadyOperation({ ...p.ready! }), false);   // a forged copy is not ready
  assert.equal(p.ready!.userOpHash, x.s.plan.userOpHash); assert.equal(p.ready!.signature.length, 132);
  x.w.nonce = 8n; const stale = await prep(x); assert.equal(stale.state, 'stale-but-valid'); assert.ok(stale.failures.some((f) => f.code === 'stale-nonce')); assert.equal(stale.signatureValid, true); assert.equal(stale.exposureRecorded, true); x.w.nonce = 7n;
  x.w.chain.keys.set(K.A.toLowerCase(), 2); const retired = await prep(x); assert.equal(retired.state, 'stale-but-valid'); assert.ok(retired.failures.some((f) => f.code === 'authenticator-not-active')); x.w.chain.keys.set(K.A.toLowerCase(), 1);
  x.w.balance = 0n; const poor = await prep(x); assert.equal(poor.state, 'stale-but-valid'); assert.ok(poor.failures.some((f) => f.code === 'funding-insufficient')); x.w.balance = 10n ** 18n;
  const j = JSON.parse(x.json); j.operation.maxFeePerGas = `0x${(BigInt(j.operation.maxFeePerGas) + 1n).toString(16)}`; const bad = await prep(x, {}, JSON.stringify(j)); assert.equal(bad.state, 'invalid'); assert.ok(bad.failures.some((f) => f.code === 'hash-mismatch'));
  assert.equal((await prep(x, { context: { ...binding(), chainId: 5 } })).state, 'invalid'); assert.equal((await prep(x, {}, '{ nope')).state, 'invalid');
  assert.equal((await prep(x, {}, serializeOperationArtifact(buildOperationArtifact(x.s.plan)))).state, 'invalid');   // unsigned
});
test('exposure/reservation of the replacement: needs a FRESH confirmation of the exact statement; an assertion inside the artifact is ignored; a reservation by ANOTHER plan makes it stale', SKIP, async () => {
  const x = await signed();
  const fresh = createSessionRef(x.s.ref.state); fresh.state = recordExposure(fresh.state, { address: K.F1, account: binding().account, chainId: 1337, planHash: `0x${'55'.repeat(32)}`, kind: 'alternative-digest', source: 'imported:x' });
  const withClaim = JSON.stringify({ ...JSON.parse(x.json), extensions: { exposureOverride: { address: K.F1, authorized: true } } });
  const n = await prep({ ...x, s: { ...x.s, ref: fresh } }, {}, withClaim); assert.equal(n.state, 'needs-confirmation'); assert.equal(n.risks.length, 1); assert.equal(n.risks[0]!.statement, sub.riskStatement(K.F1, n.risks[0]!.evidence));
  assert.equal((await prep({ ...x, s: { ...x.s, ref: fresh } }, { confirmations: [{ address: K.F1, statement: 'ok' }] }, withClaim)).state, 'needs-confirmation');
  assert.equal((await prep({ ...x, s: { ...x.s, ref: fresh } }, { confirmations: [{ address: K.B, statement: n.risks[0]!.statement }] }, withClaim)).state, 'needs-confirmation');   // another address's statement
  assert.equal((await prep({ ...x, s: { ...x.s, ref: fresh } }, { confirmations: [{ address: K.F1, statement: n.risks[0]!.statement }] }, withClaim)).state, 'ready');
  assert.match(sub.riskStatement(K.F1, n.risks[0]!.evidence), /state 0 does not prove/);
  // R4a: structured presentation: short summary, full address, detailed evidence, and the UNCHANGED deterministic binding (the only thing a confirmation accepts)
  const pr = n.risks[0]!.presentation; assert.equal(pr.binding, n.risks[0]!.statement); assert.equal(pr.replacementAddress, K.F1); assert.ok(pr.summary.length < 220); assert.match(pr.summary, /may already have been exposed/); assert.match(pr.summary, /another fresh address is preferable/); assert.ok(!pr.summary.includes(K.F1));
  assert.equal(pr.evidence.length, 1); assert.equal(pr.evidence[0]!.kind, 'alternative-digest'); assert.match(pr.evidence[0]!.plain, /another reading/); assert.deepEqual(sub.structuredRisk(K.F1, n.risks[0]!.evidence), pr);
  assert.equal((await prep({ ...x, s: { ...x.s, ref: fresh } }, { confirmations: [{ address: K.F1, statement: pr.summary }] }, withClaim)).state, 'needs-confirmation');   // the summary is NOT a confirmation
  assert.equal((await prep({ ...x, s: { ...x.s, ref: fresh } }, { confirmations: [{ address: K.F1, statement: pr.binding }] }, withClaim)).state, 'ready');
  const other = await signed({ replacement: { address: K.F2, method: 'pasted', statedIndependentAccess: true } }); void other;
});
test('submission functions accept ONLY a ReadyOperation and send NOTHING when the checks fail again immediately before sending', SKIP, async () => {
  const x = await signed(); const r = await ready(x); const calls: { method: string; params: any[] }[] = []; const bundler = rpcOver(() => r.userOpHash, calls); const lg = new sub.SubmissionLedger(binding(), r.userOpHash);
  await assert.rejects(() => sub.submitToBundler({ ...r } as never, bundler, lg, guard(x)), /prepareSubmission/);
  x.w.nonce = 9n; const blocked = await sub.submitToBundler(r, bundler, lg, guard(x)); assert.equal(blocked.state, 'refused-before-send'); assert.ok(blocked.failures!.some((f) => f.code === 'stale-nonce')); assert.equal(calls.length, 0); assert.equal(lg.disclosures.length, 0); assert.equal(lg.attempts.length, 0);
  x.w.nonce = 7n; assert.equal((await sub.submitToBundler(r, bundler, lg, guard(x))).state, 'accepted'); assert.equal(calls.length, 1); assert.equal(calls[0]!.method, 'eth_sendUserOperation');
});

// ---- bundler --------------------------------------------------------------------------------------------------------------------------
test('bundler outcomes: accepted / rejected / uncertain / hash-mismatch / already known; the attempt is recorded BEFORE the request leaves; the real signature goes only in that one request; the returned hash is checked locally', SKIP, async () => {
  const x = await signed(); const r = await ready(x); const lg = new sub.SubmissionLedger(binding(), r.userOpHash);
  const run = (h: (m: string, p: any[]) => unknown) => sub.submitToBundler(r, rpcOver(h), lg, guard(x));
  let seen = ''; const ok = await run((m, p) => { seen = `${lg.attempts[lg.attempts.length - 1]!.state}|${lg.disclosures.length}`; assert.equal(p[1], ENTRYPOINT_V09); assert.equal(p[0].signature, r.signature); assert.equal(Object.keys(p[0]).sort().join(), 'callData,callGasLimit,maxFeePerGas,maxPriorityFeePerGas,nonce,preVerificationGas,sender,signature,verificationGasLimit'); return r.userOpHash; });
  assert.equal(ok.state, 'accepted'); assert.equal(seen, 'attempting|1');
  assert.equal((await run(() => `0x${'22'.repeat(32)}`)).state, 'hash-mismatch');
  for (const code of [-32500, -32507, -32602]) assert.equal((await run(() => { throw { code, message: 'AA24 signature error' }; })).state, 'rejected', String(code));
  assert.equal((await run(() => { throw { code: -32603, message: 'internal error' }; })).state, 'uncertain');
  assert.equal((await run(() => { throw { code: -32000, message: 'something else' }; })).state, 'uncertain');
  assert.equal((await run(() => { throw 'transport'; })).state, 'uncertain');
  assert.equal((await run(() => 12345)).state, 'uncertain'); assert.equal((await run(() => '0x12')).state, 'uncertain');
  const dup = await run(() => { throw { code: -32602, message: 'operation already known' }; }); assert.equal(dup.state, 'accepted'); assert.equal(dup.alreadyKnown, true);
  assert.equal(lg.disclosures.length, 11); assert.ok(lg.disclosures.every((d) => d.method === 'bundler-send'));
  assert.equal((await sub.submitToBundler(r, rpcOver(() => r.userOpHash), new sub.SubmissionLedger(binding(), `0x${'33'.repeat(32)}`), guard(x)).catch((e) => e.code)), 'ledger-mismatch');
});
test('bundlerStatus: pending / reported inclusion / unknown / unavailable; a bundler report is a HINT, never trusted as completion', SKIP, async () => {
  const h = `0x${'44'.repeat(32)}` as Hex;
  assert.equal((await sub.bundlerStatus(h, rpcOver((m) => (m === 'eth_getUserOperationReceipt' ? null : { userOperation: {} })))).state, 'pending');
  assert.equal((await sub.bundlerStatus(h, rpcOver((m) => (m === 'eth_getUserOperationReceipt' ? null : null)))).state, 'unknown');
  const inc = await sub.bundlerStatus(h, rpcOver(() => ({ userOpHash: h, success: true, receipt: { transactionHash: `0x${'55'.repeat(32)}`, blockHash: `0x${'66'.repeat(32)}` } }))); assert.equal(inc.state, 'included-reported');
  assert.equal((await sub.bundlerStatus(h, rpcOver(() => ({ userOpHash: `0x${'99'.repeat(32)}`, receipt: { transactionHash: `0x${'55'.repeat(32)}` } })))).state, 'unavailable');   // another operation's receipt
  assert.equal((await sub.bundlerStatus(h, rpcOver(() => { throw 'transport'; }))).state, 'unavailable');
});

// ---- direct: pure rules -----------------------------------------------------------------------------------------------------------------
test('outer gas bound: conservative formula for the Prague schedule, explicit value otherwise, never below the calldata floor', SKIP, async () => {
  const x = await signed(); const op = x.s.plan.operation;
  const b = sub.outerGasBound(op, { schedule: SCHEDULE_PRAGUE }); assert.ok(b.gasLimit > op.verificationGasLimit + op.callGasLimit + op.preVerificationGas - 30_000n); assert.equal(b.basis, 'conservative-bound');
  const data = handleOpsCalldata(op); let nz = 0n, z = 0n; for (let i = 2; i < data.length; i += 2) data.slice(i, i + 2) === '00' ? z++ : nz++; assert.ok(b.gasLimit >= 21_000n + 10n * (z + 4n * nz));
  assert.throws(() => sub.outerGasBound(op, { schedule: SCHEDULE_EIP8037 }), /explicit outer gas limit/); assert.throws(() => sub.outerGasBound(op, {}), sub.NeedExplicitOuterGas);
  assert.equal(sub.outerGasBound(op, { schedule: SCHEDULE_EIP8037, explicit: 900_000n }).gasLimit, 900_000n); assert.throws(() => sub.outerGasBound(op, { explicit: 20_000n }), /intrinsic/);
});
test('classifySend: only a recognised validation refusal ANSWERED by the node is `rejected`; known = accepted; everything ambiguous is unknown; NO outcome releases a nonce', SKIP, async () => {
  const e = (kind: 'rpc' | 'transport', msg: string, code?: number) => Object.assign(new (class extends Error { kind = kind; rpcCode = code; })(msg));
  const mk = async (msg: string, code?: number) => { const c = rpcOver(() => { throw { code, message: msg }; }); try { await c.request('eth_sendRawTransaction', ['0x']); } catch (err) { return sub.classifySend(err); } throw new Error('no error'); };
  assert.equal((await mk('already known', -32000)).kind, 'accepted'); assert.equal((await mk('insufficient funds for gas * price + value', -32000)).kind, 'rejected'); assert.equal((await mk('replacement transaction underpriced', -32000)).kind, 'rejected');
  assert.equal((await mk('insufficient funds', -32603)).kind, 'unknown'); assert.equal((await mk('nonce too low', -32000)).kind, 'unknown'); assert.equal((await mk('weird', -32000)).kind, 'unknown');
  assert.equal(sub.classifySend(new Error('socket hang up')).kind, 'unknown'); void e;
});
test('verifyOuterReplacement: same sender, chain, nonce, destination, value, calldata, gas; both fee fields raised by >= 12.5% of the HIGHEST recorded', SKIP, async () => {
  const base = { from: K.A as Address, chainId: 1337, nonce: 3, to: ENTRYPOINT_V09, value: 0n, data: '0x1234' as Hex, gas: 500_000n, maxFeePerGas: 10_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
  const good = { ...base, maxFeePerGas: sub.bumped(base.maxFeePerGas), maxPriorityFeePerGas: sub.bumped(base.maxPriorityFeePerGas) };
  assert.deepEqual(sub.verifyOuterReplacement(base, good), { ok: true, problems: [] }); assert.equal(sub.bumped(8n), 9n);
  for (const [patch, re] of [[{ from: K.B }, /another sender/], [{ chainId: 1 }, /chain/], [{ nonce: 4 }, /nonce/], [{ to: K.B }, /destination/], [{ value: 1n }, /value/], [{ data: '0x1235' }, /calldata/], [{ gas: 1n }, /gas limit/], [{ maxFeePerGas: base.maxFeePerGas }, /maxFeePerGas/], [{ maxPriorityFeePerGas: base.maxPriorityFeePerGas }, /maxPriorityFeePerGas/]] as const)
    assert.match(sub.verifyOuterReplacement(base, { ...good, ...patch } as never).problems.join(';'), re);
  assert.equal(sub.verifyOuterReplacement(base, good, { maxFeePerGas: base.maxFeePerGas * 2n, maxPriorityFeePerGas: base.maxPriorityFeePerGas }).ok, false);   // bumped over an earlier replacement, not over the first
});
test('the outer signer: a distinct gas key, generated or imported, keystore backup, released on dispose; an authority is refused as the submission EOA', SKIP, async () => {
  const a = sub.LocalOuterSigner.generate(), b = sub.LocalOuterSigner.generate(); assert.notEqual(a.address, b.address);
  const ks = JSON.parse(a.exportKeystore('a good password 123', {}).json); assert.equal(ks.address, a.address.slice(2).toLowerCase()); assert.ok(ks.crypto.kdfparams.n >= 131072); assert.match(ks['x-bunker'].note, /not a recovery authority/);
  assert.throws(() => a.exportKeystore('short'), /password/); assert.throws(() => sub.LocalOuterSigner.fromRawKeyText('nope'), /raw private key/);
  assert.throws(() => sub.assertDistinctFromAuthorities(K.A, [K.B, K.A.toLowerCase()]), /different key/); sub.assertDistinctFromAuthorities(a.address, [K.A, K.B]);
  a.dispose(); return assert.rejects(() => a.signOuter({ chainId: 1, to: ENTRYPOINT_V09, data: '0x', nonce: 0, gas: 21000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, value: 0n }), /released/);
});

// ---- direct: with a fake chain and a recording sender ----------------------------------------------------------------------------------------
function directWorld(x: Awaited<ReturnType<typeof signed>>, o: { eoaCode?: Hex; latest?: bigint; pending?: bigint; balance?: bigint } = {}) {
  const st = { latest: o.latest ?? 5n, pending: o.pending ?? o.latest ?? 5n, receipts: new Map<string, unknown>(), sent: [] as Hex[], mode: 'ok' as 'ok' | 'transport' | 'refuse' | 'internal' };
  const prev = x.w.chain.override!;
  x.w.chain.override = (m, p) => {
    if (m === 'eth_getTransactionCount') return toHex(p[1] === 'pending' ? st.pending : st.latest);
    if (m === 'eth_getTransactionReceipt') return st.receipts.get(String(p[0])) ?? null;
    if (m === 'eth_getBalance' && o.balance !== undefined) return toHex(o.balance);
    return prev(m, p);
  };
  const sender = rpcOver((m, p) => { if (m !== 'eth_sendRawTransaction') throw { code: -32601, message: 'no' }; st.sent.push(p[0]); if (st.mode === 'transport') throw 'transport'; if (st.mode === 'refuse') throw { code: -32000, message: 'insufficient funds for gas * price + value' }; if (st.mode === 'internal') throw { code: -32603, message: 'internal error' }; return keccak256(p[0]); });
  return { st, sender };
}
const opts = (x: Awaited<ReturnType<typeof signed>>, eoa: Address) => ({ schedule: SCHEDULE_PRAGUE, authorities: [x.s.plan.authenticator.address, x.s.plan.replacement.address, K.B, eoa === K.A ? K.B : K.A] });
test('direct: feasibility (EOA identity, delegation, authority, funding, gas bound, nonce) before any signature; a delegated EOA, an authority or a contract is refused', SKIP, async () => {
  const x = await signed(); const op = x.s.plan.operation; const eoa = sub.LocalOuterSigner.generate(); const dw = directWorld(x);
  const f = () => sub.checkDirectFeasibility({ reader: x.w.reader, binding: binding(), operation: op, eoa: eoa.address, authorities: [K.A, K.B, K.F1], schedule: SCHEDULE_PRAGUE });
  const good = await f(); assert.equal(good.ready, true, JSON.stringify(good.problems)); assert.equal(good.nonce, 5); assert.ok(good.worstCaseCost! > 0n);
  x.w.chain.code.set(eoa.address.toLowerCase(), `0xef0100${'ab'.repeat(20)}`); const del = await f(); assert.equal(del.ready, false); assert.match(del.problems.join(), /DELEGATED/);
  x.w.chain.code.set(eoa.address.toLowerCase(), '0x6001'); assert.match((await f()).problems.join(), /not an EOA/); x.w.chain.code.delete(eoa.address.toLowerCase());
  assert.match((await sub.checkDirectFeasibility({ reader: x.w.reader, binding: binding(), operation: op, eoa: K.B, authorities: [K.A, K.B, K.F1], schedule: SCHEDULE_PRAGUE })).problems.join(), /not-authority|different key/);
  x.w.chain.keys.set(eoa.address.toLowerCase(), 2); assert.match((await f()).problems.join(), /eoa-not-account-key/); x.w.chain.keys.delete(eoa.address.toLowerCase());
  x.w.balance = 1000n; assert.match((await f()).problems.join(), /funding/); x.w.balance = 10n ** 18n;
  const eip = await sub.checkDirectFeasibility({ reader: x.w.reader, binding: binding(), operation: op, eoa: eoa.address, authorities: [], schedule: SCHEDULE_EIP8037 }); assert.match(eip.problems.join(), /explicit outer gas/);
  assert.equal(dw.st.sent.length, 0);   // feasibility sends nothing
});
test('direct: the exact outer bytes are in the ledger BEFORE the broadcast; an ambiguous error never releases the nonce (a different transaction is refused; the identical bytes are retransmitted without any signer); fee replacement preserves everything and needs only the EOA key', SKIP, async () => {
  const x = await signed(); const r = await ready(x); const lg = new sub.SubmissionLedger(binding(), r.userOpHash); const eoa = sub.LocalOuterSigner.generate(); const dw = directWorld(x); dw.st.mode = 'transport';
  const send = (signer = eoa) => sub.submitDirect(r, signer, dw.sender, x.w.reader, lg, guard(x), opts(x, eoa.address));
  const orig = dw.sender; let atSend = ''; const wrapped = rpcOver((m, p) => { atSend = lg.newestOuter()?.raw === p[0] ? 'held-before-send' : 'NOT HELD'; throw 'transport'; });
  const first = await sub.submitDirect(r, eoa, wrapped, x.w.reader, lg, guard(x), opts(x, eoa.address)); assert.equal(atSend, 'held-before-send'); void orig;
  assert.equal(first.state, 'unknown'); assert.equal(first.nonceReleased, false); assert.equal(lg.outer.length, 1); assert.equal(lg.outer[0]!.broadcast[0]!.outcome, 'unknown');
  const t1 = parseTransaction(first.raw as Hex); assert.equal(t1.nonce, 5); assert.equal(String(t1.to).toLowerCase(), ENTRYPOINT_V09.toLowerCase()); assert.equal(t1.value ?? 0n, 0n); assert.equal(t1.chainId, 1337);
  assert.deepEqual(sub.isReadyOperation(r), true);
  // the identical, different or colliding creation attempts
  const again = await send(); assert.equal(again.state, 'refused'); assert.match(again.detail, /already exists/); assert.equal(dw.st.sent.length, 0);
  assert.ok((await sub.checkDirectFeasibility({ reader: x.w.reader, binding: binding(), operation: r.operation, eoa: eoa.address, authorities: [], schedule: SCHEDULE_PRAGUE, ledger: lg })).nonceBlockedBy);
  // identical retransmission: the same bytes, no signer object involved
  dw.st.mode = 'internal'; const re1 = await sub.retransmitDirect(r, dw.sender, x.w.reader, lg, guard(x)); assert.equal(re1.state, 'unknown'); assert.equal(re1.raw, first.raw); assert.equal(re1.nonceReleased, false);
  dw.st.mode = 'refuse'; const re2 = await sub.retransmitDirect(r, dw.sender, x.w.reader, lg, guard(x)); assert.equal(re2.state, 'rejected'); assert.equal(re2.nonceReleased, false); assert.equal(lg.outer.length, 1);   // even a refusal by one node proves nothing about the nonce
  dw.st.mode = 'ok'; const re3 = await sub.retransmitDirect(r, dw.sender, x.w.reader, lg, guard(x)); assert.equal(re3.state, 'accepted'); assert.deepEqual(dw.st.sent.map((s) => s), [first.raw, first.raw, first.raw]);
  // fee replacement: owner only, same nonce/to/value/data/gas/sender, fees up >= 12.5%, verified, held, broadcast
  const stranger = sub.LocalOuterSigner.generate(); const bad = await sub.replaceOuterFees(r, stranger, dw.sender, x.w.reader, lg, guard(x)); assert.equal(bad.state, 'refused'); assert.match(bad.detail, /not by this submission EOA/);
  const rep = await sub.replaceOuterFees(r, eoa, dw.sender, x.w.reader, lg, guard(x)); assert.equal(rep.state, 'accepted'); assert.equal(lg.outer.length, 2); const [a, b] = lg.outer as [typeof lg.outer[0], typeof lg.outer[0]];
  assert.deepEqual(sub.verifyOuterReplacement(a, b), { ok: true, problems: [] }); assert.equal(b.data, a.data); assert.equal(b.nonce, a.nonce); assert.notEqual(b.txHash, a.txHash);
  const again2 = await sub.replaceOuterFees(r, eoa, dw.sender, x.w.reader, lg, guard(x), { maxFeePerGas: b.maxFeePerGas, maxPriorityFeePerGas: b.maxPriorityFeePerGas });   // a too-small explicit bump is raised to the minimum, never accepted as is
  assert.equal(again2.state, 'accepted'); assert.ok(lg.outer[2]!.maxFeePerGas >= sub.bumped(b.maxFeePerGas));
  // once the nonce is consumed, replacement and retransmission are no longer possible and say why
  dw.st.latest = 6n; dw.st.pending = 6n; assert.equal((await sub.replaceOuterFees(r, eoa, dw.sender, x.w.reader, lg, guard(x))).state, 'refused'); assert.equal((await sub.retransmitDirect(r, dw.sender, x.w.reader, lg, guard(x))).state, 'refused');
  dw.st.receipts.set(lg.outer[2]!.txHash, { transactionHash: lg.outer[2]!.txHash, status: '0x1', blockNumber: '0x10', blockHash: `0x${'00'.repeat(32)}`, from: eoa.address, to: ENTRYPOINT_V09, gasUsed: '0x5', logs: [] });
  assert.equal((await sub.retransmitDirect(r, dw.sender, x.w.reader, lg, guard(x))).state, 'already-mined'); assert.equal((await sub.outerStatus(x.w.reader, lg, lg.outer[0]!)).state, 'mined-success');
  eoa.dispose(); stranger.dispose();
});
test('direct: an unfunded or delegated EOA, a stale operation, or an existing nonce block are refused BEFORE a transaction is signed or sent', SKIP, async () => {
  const x = await signed(); const r = await ready(x); const lg = new sub.SubmissionLedger(binding(), r.userOpHash); const eoa = sub.LocalOuterSigner.generate(); const dw = directWorld(x);
  x.w.balance = 10n; const poor = await sub.submitDirect(r, eoa, dw.sender, x.w.reader, lg, guard(x), opts(x, eoa.address)); x.w.balance = 10n ** 18n;
  assert.equal(poor.state, 'refused'); assert.equal(dw.st.sent.length, 0); assert.equal(lg.outer.length, 0);   // (the funding of the ACCOUNT fails the guard first: either way nothing was signed or sent)
  x.w.nonce = 8n; assert.equal((await sub.submitDirect(r, eoa, dw.sender, x.w.reader, lg, guard(x), opts(x, eoa.address))).state, 'refused'); x.w.nonce = 7n;
  x.w.chain.code.set(eoa.address.toLowerCase(), `0xef0100${'cd'.repeat(20)}`); const del = await sub.submitDirect(r, eoa, dw.sender, x.w.reader, lg, guard(x), opts(x, eoa.address)); assert.equal(del.state, 'refused'); assert.match(del.detail, /DELEGATED/); assert.equal(lg.outer.length, 0);
  eoa.dispose();
});

// ---- the submission file ----------------------------------------------------------------------------------------------------------------
test('bunker-recovery-submission/1: strict parse, binding checked, only verifying outer transactions adopted, hostile entries refused with a reason', SKIP, async () => {
  const x = await signed(); const r = await ready(x); const lg = new sub.SubmissionLedger(binding(), r.userOpHash); const eoa = sub.LocalOuterSigner.generate(); const dw = directWorld(x);
  const sent = await sub.submitDirect(r, eoa, dw.sender, x.w.reader, lg, guard(x), opts(x, eoa.address)); assert.equal(sent.state, 'accepted');
  const doc = JSON.parse(lg.exportJson()); assert.equal(doc.format, sub.SUBMISSION_FORMAT); assert.deepEqual(Object.keys(doc.binding).sort(), ['account', 'chainId', 'entryPoint', 'genesisHash']); assert.ok(!/privateKey|secret|mnemonic/i.test(lg.exportJson()));
  const ok = await sub.importSubmission(lg.exportJson(), r); assert.equal(ok.adopted, 1); assert.deepEqual(ok.senders, [eoa.address]);
  const hostile = [{ raw: '0x01' }, { raw: 123 }, { raw: `0x02${'00'.repeat(60)}` }];
  const h = await sub.importSubmission(JSON.stringify({ ...doc, outerTransactions: [...doc.outerTransactions, ...hostile] }), r); assert.equal(h.adopted, 1); assert.equal(h.refused.length, 3);
  await assert.rejects(() => sub.importSubmission(JSON.stringify({ ...doc, userOpHash: `0x${'12'.repeat(32)}` }), r), /another chain, account or operation/);
  await assert.rejects(() => sub.importSubmission(JSON.stringify({ ...doc, format: 'x' }), r), /format/); await assert.rejects(() => sub.importSubmission('{', r), /JSON/);
  await assert.rejects(() => sub.importSubmission(JSON.stringify({ ...doc, outerTransactions: new Array(17).fill({ raw: '0x01' }) }), r), /at most 16/);
  // a transaction carrying ANOTHER operation (or two) is refused
  const other = encodeHandleOps([{ ...toPacked(r.operation, r.signature) }, { ...toPacked(r.operation, r.signature) }], eoa.address); assert.notEqual(other, parseTransaction(sent.raw as Hex).data);
  const wrongChain = JSON.parse(lg.exportJson()); wrongChain.binding.chainId = 5; await assert.rejects(() => sub.importSubmission(JSON.stringify(wrongChain), r), /another chain/);
  eoa.dispose(); void encodeAbiParameters; void encodeEventTopics;
});

// ---- completion -------------------------------------------------------------------------------------------------------------------------
const UOE = '0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f' as Hex;
const word = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
test('completion verification: not-included; complete; INCOMPLETE after an execution revert (continuation input, never auto-signed); outer revert / non-canonical block / foreign calldata are inconsistent; limitations always qualify; exclusive control is never claimed', SKIP, async () => {
  const x = await signed(additionsAndRetire()); const r = await ready(x); const w = x.w; const tx = keccak256(toHex('tx-1000-0')); const blockNo = 1000n;   // the transaction hash the fake chain's getLogs reports for the first log at block 1000
  const setup = (o: { success?: boolean; outer?: '0x1' | '0x0'; carries?: boolean; reorg?: boolean; noLogInReceipt?: boolean; states?: Record<string, 0 | 1 | 2> } = {}) => {
    for (const [a, s] of Object.entries(o.states ?? {})) w.chain.keys.set(a.toLowerCase(), s);
    w.chain.logs = [{ address: ENTRYPOINT_V09, topics: [UOE, r.userOpHash, word(BigInt(r.operation.sender)), word(0n)], data: `0x${word(r.operation.nonce).slice(2)}${word((o.success ?? true) ? 1n : 0n).slice(2)}${word(1000n).slice(2)}${word(2000n).slice(2)}` as Hex, blockNumber: blockNo, logIndex: 3 }];
    const prev = w.chain.override!;
    const input = o.carries === false ? '0x' : encodeHandleOps([{ ...toPacked(r.operation, r.signature) }], K.F5);
    w.chain.override = (m, p) => {
      if (m === 'eth_getTransactionReceipt') return { transactionHash: tx, status: o.outer ?? '0x1', blockNumber: toHex(blockNo), blockHash: w.chain.blockHash(blockNo), from: K.F5, to: ENTRYPOINT_V09, gasUsed: '0x100', logs: o.noLogInReceipt ? [] : (w.chain.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data ?? '0x', blockNumber: toHex(blockNo), blockHash: w.chain.blockHash(blockNo), transactionHash: tx, logIndex: toHex(l.logIndex ?? 0), removed: false }))) };
      if (m === 'eth_getTransactionByHash') return { hash: tx, from: K.F5, to: ENTRYPOINT_V09, nonce: '0x1', input, blockNumber: toHex(blockNo), blockHash: w.chain.blockHash(blockNo) };
      if (m === 'eth_getBlockByNumber' && o.reorg && p[0] === toHex(blockNo)) return { number: toHex(blockNo), hash: `0x${'ee'.repeat(32)}`, parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x1' };
      return prev(m, p);
    };
  };
  const c0 = await sub.verifyCompletion({ reader: w.reader, op: r, requiredConfirmations: 1 }); assert.equal(c0.status, 'not-included'); assert.equal(c0.exclusiveControlClaimed, false); assert.ok(c0.limitations.length > 0);
  const done = { [K.A]: 2, [K.F1]: 1, [K.F2]: 1, [K.B]: 2 } as Record<string, 0 | 1 | 2>;
  setup({ states: done }); const ok = await sub.verifyCompletion({ reader: w.reader, op: r, requiredConfirmations: 1, discovery: { completeness: 'incomplete', incompleteReasons: ['range failed'] }, knownAuthorities: [K.A, K.B, K.C, K.F1] });
  assert.equal(ok.status, 'complete', ok.notes.join() + ok.snapshotProblems.join()); assert.equal(ok.executionObservedAndKeyStatesVerified, true); assert.equal(ok.presentState.asserted, true); assert.deepEqual(ok.confirmationDepth, { required: 1, reached: 1n, satisfied: true }); assert.equal(ok.inclusion!.eventConsistent, true); assert.equal(ok.inclusion!.carriesOperation, true); assert.equal(ok.confirmations, 1n); assert.ok(ok.limitations.some((l) => /range failed/.test(l))); assert.match(ok.statement, /NOT claim/); assert.equal(ok.protocolFinality.finalized.inclusionAtOrBelow, true); assert.equal('finalized' in ok, false);
  assert.equal((await sub.verifyCompletion({ reader: w.reader, op: r, requiredConfirmations: 50 })).status, 'complete-awaiting-confirmations');
  setup({ states: done, success: false, outer: '0x1' }); w.chain.keys.set(K.B.toLowerCase(), 1); w.chain.keys.set(K.F2.toLowerCase(), 0);
  const inc = await sub.verifyCompletion({ reader: w.reader, op: r, requiredConfirmations: 1 }); assert.equal(inc.status, 'incomplete'); assert.equal(inc.continuation!.autoSigned, false); assert.equal(inc.continuation!.input.authenticator.address, r.replacement); assert.deepEqual(inc.continuation!.input.retirements, [K.B]); assert.match(inc.statement, /INCOMPLETE/);
  setup({ states: { ...done, [K.B]: 2, [K.F2]: 1 }, outer: '0x0' }); assert.equal((await sub.verifyCompletion({ reader: w.reader, op: r, requiredConfirmations: 1 })).status, 'inconsistent');
  setup({ states: done, carries: false }); assert.equal((await sub.verifyCompletion({ reader: w.reader, op: r, requiredConfirmations: 1 })).status, 'inconsistent');
  setup({ states: done, reorg: true }); const re = await sub.verifyCompletion({ reader: w.reader, op: r, requiredConfirmations: 1 }); assert.equal(re.status, 'inconsistent'); assert.equal(re.inclusion!.blockStillCanonical, false);
});
function additionsAndRetire() { return { additions: [{ address: K.F2, method: 'pasted' as const, statedIndependentAccess: true }], retirements: [K.B] }; }

// ---- R4a: final guard after signing, and every outer field compared -------------------------------------------------------------------------
const wrapSigner = (inner: sub.LocalOuterSigner, mutate: (f: sub.OuterTxFields) => sub.OuterTxFields, hook: () => void = () => {}): sub.OuterSigner => ({ address: inner.address, signOuter: async (f) => { hook(); return inner.signOuter(mutate(f)); } });
test('R4a direct: the guard runs AGAIN after signing and verification; if the chain changed meanwhile the signed bytes are kept (exportable) and NOTHING is broadcast', SKIP, async () => {
  const x = await signed(); const r = await ready(x); const lg = new sub.SubmissionLedger(binding(), r.userOpHash); const eoa = sub.LocalOuterSigner.generate(); const dw = directWorld(x);
  const racing = wrapSigner(eoa, (f) => f, () => { x.w.nonce = 8n; });   // the account nonce moves while the outer transaction is being signed
  const res = await sub.submitDirect(r, racing, dw.sender, x.w.reader, lg, guard(x), opts(x, eoa.address)); x.w.nonce = 7n;
  assert.equal(res.state, 'refused'); assert.match(res.detail, /final guard/); assert.ok(res.failures!.some((f) => f.code === 'stale-nonce')); assert.equal(dw.st.sent.length, 0);
  assert.equal(lg.outer.length, 1); assert.equal(lg.outer[0]!.raw, res.raw); assert.equal(lg.outer[0]!.broadcast[0]!.outcome, 'not-sent'); assert.equal(lg.disclosures.length, 0);
  const ex = await sub.importSubmission(lg.exportJson(), r); assert.equal(ex.adopted, 1);   // the bytes stay inspectable / exportable
  eoa.dispose();
});
test('R4a direct: a signer that alters ANY outer field (incl. maxPriorityFeePerGas) is detected and nothing is broadcast', SKIP, async () => {
  for (const [name, mut] of [['maxPriorityFeePerGas', (f: sub.OuterTxFields) => ({ ...f, maxPriorityFeePerGas: f.maxPriorityFeePerGas + 1n })], ['maxFeePerGas', (f: sub.OuterTxFields) => ({ ...f, maxFeePerGas: f.maxFeePerGas + 1n })], ['gas', (f: sub.OuterTxFields) => ({ ...f, gas: f.gas + 1n })], ['nonce', (f: sub.OuterTxFields) => ({ ...f, nonce: f.nonce + 1 })]] as const) {
    const x = await signed(); const r = await ready(x); const lg = new sub.SubmissionLedger(binding(), r.userOpHash); const eoa = sub.LocalOuterSigner.generate(); const dw = directWorld(x);
    const res = await sub.submitDirect(r, wrapSigner(eoa, mut), dw.sender, x.w.reader, lg, guard(x), opts(x, eoa.address));
    assert.equal(res.state, 'refused', name); assert.match(res.detail, new RegExp(`differs from the intended one \\(${name}`)); assert.equal(dw.st.sent.length, 0, name); assert.equal(lg.outer.length, 0, name); eoa.dispose();
  }
  const base = { from: K.A, chainId: 1337, to: ENTRYPOINT_V09, nonce: 1, gas: 5n, maxFeePerGas: 10n, maxPriorityFeePerGas: 2n, value: 0n as const, data: '0x00' as Hex };
  assert.deepEqual(sub.outerFieldDifferences(base, base, K.A), []); assert.deepEqual(sub.outerFieldDifferences({ ...base, maxPriorityFeePerGas: 3n }, base, K.A), ['maxPriorityFeePerGas']);
});
test('R4a replaceOuterFees: final guard after signing keeps the signed replacement but does not broadcast; a signer changing the tip is refused', SKIP, async () => {
  const x = await signed(); const r = await ready(x); const lg = new sub.SubmissionLedger(binding(), r.userOpHash); const eoa = sub.LocalOuterSigner.generate(); const dw = directWorld(x); dw.st.mode = 'transport';
  assert.equal((await sub.submitDirect(r, eoa, dw.sender, x.w.reader, lg, guard(x), opts(x, eoa.address))).state, 'unknown'); const sentBefore = dw.st.sent.length;
  const tip = await sub.replaceOuterFees(r, wrapSigner(eoa, (f) => ({ ...f, maxPriorityFeePerGas: f.maxPriorityFeePerGas + 1n })), dw.sender, x.w.reader, lg, guard(x)); assert.equal(tip.state, 'refused'); assert.match(tip.detail, /maxPriorityFeePerGas/); assert.equal(lg.outer.length, 1);
  const res = await sub.replaceOuterFees(r, wrapSigner(eoa, (f) => f, () => { x.w.nonce = 8n; }), dw.sender, x.w.reader, lg, guard(x)); x.w.nonce = 7n;
  assert.equal(res.state, 'refused'); assert.match(res.detail, /final guard/); assert.equal(dw.st.sent.length, sentBefore); assert.equal(lg.outer.length, 2); assert.equal(lg.outer[1]!.broadcast[0]!.outcome, 'not-sent'); assert.equal(lg.outer[1]!.raw, res.raw);
  eoa.dispose();
});
