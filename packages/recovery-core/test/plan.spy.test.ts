// RPC-spy test (R2_SPEC section 11): across planning, verification, signing, export and import NO signature-bearing request ever leaves toward any RPC or bundler endpoint, except the
// DUMMY signature (an ephemeral throw-away key that is never an authority) in the optional bundler estimate; no submission method exists anywhere on the wire.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChainReader, RpcClient } from '../src/rpc.ts';
import type { FetchLike } from '../src/rpc.ts';
import { buildPlan } from '../src/plan/planner.ts';
import { verifyPlan } from '../src/plan/verify.ts';
import { signPlan, userSelected } from '../src/sign/flow.ts';
import { LocalSigner } from '../src/sign/local.ts';
import { exportForExternalSigning, importSignedOperation } from '../src/sign/offline.ts';
import { assertDummySignature, dummySignature, isRegisteredDummy, RealSignatureDisclosureError } from '../src/sign/dummy.ts';
import { bundlerEstimate } from '../src/plan/bundler.ts';
import { operationUserOpHash } from '../src/plan/operation.ts';
import { checkerFromReader } from '../src/artifact/operation.ts';
import { recoverSigner } from '../src/signature.ts';
import { createSessionRef } from '../src/plan/reserve.ts';
import { SCHEDULE_PRAGUE } from '../src/plan/gas.ts';
import { BackupLedger } from '../src/replacement/ledger.ts';
import { binding, baseInput, freshSession, K, makeWorld, SKIP } from './planworld.ts';
import { keyAccess } from './signworld.ts';
import type { Hex } from 'viem';

const SIG65 = /0x[0-9a-fA-F]{130}(?![0-9a-fA-F])/g;
const ALLOWED_RPC = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getStorageAt', 'eth_call', 'eth_getLogs', 'eth_estimateGas', 'eth_maxPriorityFeePerGas', 'eth_getBalance']);
function spied(w: ReturnType<typeof makeWorld>) {
  const log: { url: string; body: string }[] = [];
  const fetch: FetchLike = async (url, init) => { log.push({ url, body: init.body }); return w.chain.fetch(url, init); };
  return { log, reader: new ChainReader(new RpcClient({ endpoint: 'http://rpc.spy.test', fetch, retries: 0 })) };
}
function bundler(result: Record<string, string> | 'error') {
  const log: { method: string; params: any[] }[] = [];
  const fetch: FetchLike = async (_u, init) => { const r = JSON.parse(init.body); log.push({ method: r.method, params: r.params }); return { ok: true, status: 200, text: async () => JSON.stringify(result === 'error' ? { jsonrpc: '2.0', id: r.id, error: { code: -32500, message: 'AA23 reverted' } } : { jsonrpc: '2.0', id: r.id, result }) }; };
  return { log, client: new RpcClient({ endpoint: 'http://bundler.spy.test', fetch, retries: 0 }) };
}
const methodsOf = (log: { body: string }[]) => log.flatMap((l) => { const j = JSON.parse(l.body); return (Array.isArray(j) ? j : [j]).map((x: { method: string }) => x.method); });

test('the full flow (plan with a bundler estimate, verify, local signing, export, import): the chain RPC sees only read methods and NO 65-byte signature; the bundler sees only the dummy', SKIP, async () => {
  const w = makeWorld(); const rpc = spied(w); const bd = bundler({ callGasLimit: '0x7a120', verificationGasLimit: '0x1388', preVerificationGas: '0xea60' });
  const input = await baseInput(w, { reader: rpc.reader, gas: { schedule: SCHEDULE_PRAGUE, bundler: bd.client } });
  const planned = await buildPlan(input); assert.ok(planned.ok); if (!planned.ok) return; const plan = planned.plan;
  // raise-only: the bundler's larger callGas wins, its tiny verification gas does not lower the bound
  assert.equal(plan.operation.callGasLimit, 0x7a120n); assert.equal(plan.operation.verificationGasLimit, 120_000n); assert.ok(plan.operation.preVerificationGas >= 0xea60n);
  const ref = createSessionRef(freshSession()); const opts = { reader: rpc.reader, backups: new BackupLedger() };
  assert.ok((await verifyPlan(plan, rpc.reader, { requireFresh: true })).ok);
  const signed = await signPlan(plan, userSelected(K.A), new LocalSigner({ access: keyAccess() }), ref, opts); assert.equal(signed.status, 'signed'); if (signed.status !== 'signed') return;
  const p2 = await buildPlan(await baseInput(w, { reader: rpc.reader, session: freshSession(), additions: [{ address: K.F4, method: 'pasted', statedIndependentAccess: true }] })); assert.ok(p2.ok);
  if (p2.ok) { const ex = await exportForExternalSigning(p2.plan, userSelected(K.A), createSessionRef(freshSession()), opts); assert.equal(ex.status, 'exported'); }
  await importSignedOperation(ref, JSON.stringify(signed.signedOperation, (_k, v) => (typeof v === 'bigint' ? `0x${v.toString(16)}` : v)), { context: binding(), source: 'spy', checker: checkerFromReader(rpc.reader, binding()) });
  // chain RPC: read methods only, and no signature-shaped value at all
  const used = new Set(methodsOf(rpc.log)); for (const m of used) assert.ok(ALLOWED_RPC.has(m), `unexpected RPC method ${m}`);
  assert.ok(!methodsOf(rpc.log).some((m) => /send|sign|raw|userop/i.test(m)));
  for (const l of rpc.log) { assert.equal((l.body.match(SIG65) ?? []).length, 0, 'a 65-byte value left toward the chain RPC'); assert.ok(!l.body.includes(signed.signature.slice(2, 66)), 'the real signature (r) left toward the chain RPC'); }
  // bundler: exactly one estimation request, whose signature is the DUMMY of an ephemeral key (not the authenticator, not any authority)
  assert.equal(bd.log.length, 1); assert.equal(bd.log[0]!.method, 'eth_estimateUserOperationGas'); const wire = bd.log[0]!.params[0]; const sent = wire.signature as Hex;
  const sentHash = operationUserOpHash({ sender: wire.sender, nonce: BigInt(wire.nonce), callData: wire.callData, callGasLimit: BigInt(wire.callGasLimit), verificationGasLimit: BigInt(wire.verificationGasLimit), preVerificationGas: BigInt(wire.preVerificationGas), maxFeePerGas: BigInt(wire.maxFeePerGas), maxPriorityFeePerGas: BigInt(wire.maxPriorityFeePerGas) }, binding());
  const who = await recoverSigner(sentHash, sent); assert.ok(who && isRegisteredDummy(who)); assert.notEqual(who!.toLowerCase(), K.A.toLowerCase()); assert.notEqual(sent, signed.signature);
  assert.equal(JSON.stringify(bd.log).includes(signed.signature.slice(2, 66)), false);
});
test('the dummy-signature helper: ephemeral keys, registered, never an authority; a real signature is refused by the estimation transport', SKIP, async () => {
  const w = makeWorld(); const plan = (await buildPlan(await baseInput(w)) as { ok: true; plan: Awaited<ReturnType<typeof import('./planworld.ts').planOk>> }).plan;
  const a = await dummySignature(plan.userOpHash), b = await dummySignature(plan.userOpHash); assert.notEqual(a.address, b.address); assert.ok(isRegisteredDummy(a.address)); assert.equal(isRegisteredDummy(K.A), false);
  await assertDummySignature(plan.userOpHash, a.signature);
  const real = await signPlanOnce(plan.userOpHash); await assert.rejects(() => assertDummySignature(plan.userOpHash, real), RealSignatureDisclosureError); await assert.rejects(() => assertDummySignature(plan.userOpHash, '0x1234'), RealSignatureDisclosureError);
  // the bundler estimate function takes no signature at all: whatever it sends is a dummy
  const bd = bundler({ callGasLimit: '0x1', verificationGasLimit: '0x1', preVerificationGas: '0x1' }); await bundlerEstimate(bd.client, plan.operation, plan.binding); assert.ok(isRegisteredDummy((await recoverSigner(plan.userOpHash, bd.log[0]!.params[0].signature))!));
});
async function signPlanOnce(hash: Hex): Promise<Hex> { const { harnessSign } = await import('./signworld.ts'); const { KEYS } = await import('./planworld.ts'); const raw = await harnessSign(KEYS.A, hash); return (raw.slice(0, 130) + (parseInt(raw.slice(130), 16) + 4).toString(16)) as Hex; }
test('a failing bundler is not fatal and nothing real is sent: the local conservative values are used with a warning', SKIP, async () => {
  const w = makeWorld(); const bd = bundler('error'); const r = await buildPlan(await baseInput(w, { gas: { schedule: SCHEDULE_PRAGUE, bundler: bd.client } }));
  assert.ok(r.ok); if (r.ok) { assert.ok(r.plan.warnings.some((x) => /bundler estimate is unavailable/.test(x))); assert.equal(r.plan.operation.verificationGasLimit, 120_000n); }
  assert.equal(bd.log.length, 1);
});
