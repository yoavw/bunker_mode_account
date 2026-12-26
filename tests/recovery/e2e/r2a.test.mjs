// R2a dev-chain scenarios (own geth, real EntryPoint v0.9 / factory / implementation): plans BUILT BY THE LIBRARY are executed by the HARNESS ONLY (the harness may sign with test keys
// and submits handleOps from a plain EOA; the library under test never submits) and the on-chain transitions are compared with the plan EXACTLY. The library signs through its own
// signers with test keys (local key/mnemonic) so that the whole path planning -> verification -> signing -> import is exercised against real contracts.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData } from 'viem';
import * as rc from '@bunker/recovery-core';
import * as plan from '@bunker/recovery-core/plan';
import * as sign from '@bunker/recovery-core/sign';
import * as art from '@bunker/recovery-core/artifact';
import * as rep from '@bunker/recovery-core/replacement';
import { ENTRY_POINT, RPC, CHAIN_ID, acct, artifact, createAccount, deploy, getAddress, head, keyState, nodeFetch, pub, rotateOnLane, saltOf, startProxy, submitOps, packOp, transfer } from './lib.mjs';

const W = {};
const MNEMONIC = 'test test test test test test test test test test test junk';
const mnemonic = new rc.MnemonicAccess(MNEMONIC);
const reader = (url = RPC) => new rc.ChainReader(new rc.RpcClient({ endpoint: url, fetch: nodeFetch, retries: 1, retryDelayMs: 10 }));
const id = (role, key) => ({ family: 0, chainId: CHAIN_ID, index: 0, role, key });
const pasted = (a) => ({ address: a, method: 'pasted', statedIndependentAccess: true });
const keyAccess = (pk) => { const k = rc.importRawKey(pk); return new rc.SingleKeyAccess('private-key', k.privateKey); };

before(async () => {
  assert.ok((await pub.getCode({ address: ENTRY_POINT }))?.length > 2, `no EntryPoint on ${RPC}`);
  W.impl = await deploy(artifact('SimpleBunkerModeAccount.sol', 'SimpleBunkerModeAccount'), [ENTRY_POINT]);
  W.factory = await deploy(artifact('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [W.impl]);
  W.genesis = (await reader().getBlock(0n)).hash;
});
/** a fresh account + the verified context the planner needs (chain identity incl. genesis hash and factory, discovery at one pinned block) */
async function world(label, keys, fund = 10n ** 18n) {
  const { account } = await createAccount(W.factory, keys, saltOf(`r2a/${label}`)); if (fund) await transfer(account, fund);
  return { account: getAddress(account), reader: reader() };
}
async function contextOf(w, r = w.reader) {
  const block = await head();
  const identity = await rc.verifyChainIdentity(r, { expectedChainId: CHAIN_ID, genesisHash: W.genesis, factory: W.factory, block });
  assert.equal(identity.ok, true, JSON.stringify(identity.checks));
  const discovery = await rc.discoverAuthorities(r, { account: w.account, factory: W.factory, pin: block });
  return { binding: { chainId: CHAIN_ID, genesisHash: W.genesis, entryPoint: ENTRY_POINT, account: w.account, factory: getAddress(W.factory) }, identity, discovery };
}
const newSession = (b) => rc.newSession(b.account, b.chainId, { genesisHash: b.genesisHash, entryPoint: b.entryPoint, factory: b.factory });
const stateOf = (w, a) => keyState(w.account, a);

test('a plan for an account with derived AND external authorities executes EXACTLY as planned: authenticator retired, replacement active, additions active, retirements retired, others untouched', async () => {
  const D0 = mnemonic.addressAt(id(1, 0)), D1 = mnemonic.addressAt(id(0, 0));            // derived (rotating key 0 and emergency key 0)
  const E1 = acct('r2a/1/e1'), E2 = acct('r2a/1/e2'), R = acct('r2a/1/r'), X = acct('r2a/1/x'), Z = acct('r2a/1/z');
  const w = await world('1', [D0, D1, E1.address, E2.address]);
  const ctx = await contextOf(w); const ref = plan.createSessionRef(newSession(ctx.binding));
  const res = await plan.buildPlan({ reader: w.reader, context: ctx, session: ref.state, authenticator: { address: D0, control: { kind: 'imported-key', detail: 'derived from the mnemonic' } },
    replacement: pasted(R.address), additions: [pasted(X.address)], retirements: [E1.address, D1], controls: [{ address: E2.address, kind: 'provider-listed' }], gas: { schedule: plan.SCHEDULE_PRAGUE } });
  assert.equal(res.ok, true, JSON.stringify(res.refusals)); const p = res.plan;
  assert.equal(p.operation.verificationGasLimit, 120_000n); assert.equal(p.gas.callGas.basis, 'state-override-simulation'); assert.equal(p.execution.status, 'succeeds');
  assert.equal(p.operation.nonce, await pub.readContract({ address: ENTRY_POINT, abi: [{ type: 'function', name: 'getNonce', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'uint192' }], outputs: [{ type: 'uint256' }] }], functionName: 'getNonce', args: [w.account, 0n] }));
  const verified = await plan.verifyPlan(p, w.reader, { requireFresh: true }); assert.equal(verified.ok, true, JSON.stringify(verified.failures)); assert.equal(plan.review(p, verified).readyForSigning, true);
  // the library signs (mnemonic-derived key, no network) ...
  const signed = await sign.signPlan(p, sign.userSelected(D0), new sign.LocalSigner({ mnemonic, path: rc.bunkerPathString(id(1, 0)) }), ref, { reader: w.reader, backups: new rep.BackupLedger() });
  assert.equal(signed.status, 'signed'); assert.equal(await rc.recoverSigner(p.userOpHash, signed.signature), D0);
  // ... and ONLY THE HARNESS submits
  const before = { d0: await stateOf(w, D0), d1: await stateOf(w, D1), e1: await stateOf(w, E1.address), e2: await stateOf(w, E2.address), r: await stateOf(w, R.address), x: await stateOf(w, X.address), z: await stateOf(w, Z.address) };
  assert.deepEqual(before, { d0: 1, d1: 1, e1: 1, e2: 1, r: 0, x: 0, z: 0 });
  const r = await submitOps([packOp(p.operation, signed.signature)]); assert.equal(r.ops[0].success, true); assert.equal(r.reverted, 0); assert.equal(r.ops[0].hash, p.userOpHash);
  assert.deepEqual({ d0: await stateOf(w, D0), d1: await stateOf(w, D1), e1: await stateOf(w, E1.address), e2: await stateOf(w, E2.address), r: await stateOf(w, R.address), x: await stateOf(w, X.address), z: await stateOf(w, Z.address) }, { d0: 2, d1: 2, e1: 2, e2: 1, r: 1, x: 1, z: 0 });
  const c = await plan.classifyExecution(p, w.reader, r.block); assert.equal(c.status, 'complete'); assert.equal(c.rotation, 'confirmed'); assert.equal(c.additional, 'confirmed');
  // rediscovery agrees with the plan's predicted final states for every enumerated authority
  const after = await rc.discoverAuthorities(w.reader, { account: w.account, factory: W.factory });
  const act = after.authorities.filter((a) => a.state === 1).map((a) => a.address.toLowerCase()).sort(); assert.deepEqual(act, p.lockout.activeAfter.map((a) => a.toLowerCase()).sort());
  for (const s of p.lockout.finalStates) assert.equal(after.authorities.find((a) => a.address.toLowerCase() === s.address)?.state ?? 0, s.state, s.address);
  assert.equal(rc.exposureReport(ref.state, D0).level, 'exposed');                                                      // the signing authority's exposure is recorded
});

test('state override of the gas simulation: the keys slot written by the library really is the contract\'s keys() storage (the override flips what keys() returns, nothing is persisted)', async () => {
  const K1 = acct('r2a/5/k'), Q = acct('r2a/5/q'); const w = await world('5', [K1.address]);
  const call = async (override) => (await nodeFetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: w.account, data: rc.encodeKeys(Q.address) }, 'latest', ...(override ? [override] : [])] }) }).then((r) => r.text().then(JSON.parse))).result;
  assert.equal(BigInt(await call()), 0n);
  const word = (n) => `0x${n.toString(16).padStart(64, '0')}`;
  assert.equal(BigInt(await call({ [w.account]: { stateDiff: { [plan.keysSlot(Q.address)]: word(1) } } })), 1n);
  assert.equal(BigInt(await call({ [w.account]: { stateDiff: { [plan.keysSlot(Q.address)]: word(2) } } })), 2n);
  assert.equal(BigInt(await call()), 0n);
});

// ---- an execution that reverts AFTER validation -----------------------------------------------------------------------------------------------------
test('execution reverts after validation (an addition authorized concurrently): the rotation happened, the additional changes did not; the classification says so and the CONTINUATION plan completes the intended changes', async () => {
  const A = acct('r2a/2/a'), B = acct('r2a/2/b'), C = acct('r2a/2/c'), Cn = acct('r2a/2/cn'), R1 = acct('r2a/2/r1'), R2 = acct('r2a/2/r2'), X = acct('r2a/2/x');
  const w = await world('2', [A.address, B.address, C.address]);
  const ctx = await contextOf(w); const ref = plan.createSessionRef(newSession(ctx.binding)); const ledger = new rep.BackupLedger();
  // plan 1 on lane 0: authenticator A -> R1, authorize X, retire B (the "compromised" authority)
  const res = await plan.buildPlan({ reader: w.reader, context: ctx, session: ref.state, authenticator: { address: A.address, control: { kind: 'imported-key' } }, replacement: pasted(R1.address), additions: [pasted(X.address)], retirements: [B.address], controls: [{ address: C.address, kind: 'provider-listed' }], gas: { schedule: plan.SCHEDULE_PRAGUE } });
  assert.equal(res.ok, true, JSON.stringify(res.refusals)); const p1 = res.plan; assert.equal(p1.execution.status, 'succeeds');         // the simulation passes: X is unused at planning time
  const s1 = await sign.signPlan(p1, sign.userSelected(A.address), new sign.LocalSigner({ access: keyAccess(A.pk) }), ref, { reader: w.reader, backups: ledger }); assert.equal(s1.status, 'signed');
  // a CONCURRENT operation on lane 1 (signed by C) authorizes X first
  const conc = await rotateOnLane({ account: w.account, signer: C, next: Cn.address, calls: [{ target: w.account, value: 0n, data: rc.encodeAddKeys([X.address]) }] }); assert.equal(conc.ops[0].success, true);
  assert.equal(await stateOf(w, X.address), 1);
  // the already-signed plan 1 now validates (lane 0 untouched, A active, R1 fresh) but its EXECUTION reverts (addKeys(X): X is no longer in state 0)
  const r1 = await submitOps([packOp(p1.operation, s1.signature)]); assert.equal(r1.ops[0].success, false); assert.equal(r1.reverted, 1);
  assert.deepEqual({ a: await stateOf(w, A.address), r1: await stateOf(w, R1.address), x: await stateOf(w, X.address), b: await stateOf(w, B.address) }, { a: 2, r1: 1, x: 1, b: 1 });   // rotation happened, retirement of B did not
  const c = await plan.classifyExecution(p1, w.reader, r1.block);
  assert.equal(c.rotation, 'confirmed'); assert.equal(c.status, 'incomplete'); assert.deepEqual(c.remainingRetirements, [getAddress(B.address)]); assert.ok(c.uncertainties.some((u) => /STILL BE ACTIVE/.test(u)));
  // the continuation: authenticated by the replacement R1, a NEW replacement R2, the missing retirement
  const cont = plan.continuationInput(p1, c); assert.equal(cont.authenticator.address, getAddress(R1.address)); assert.deepEqual(cont.retirements, [getAddress(B.address)]); assert.deepEqual(cont.alreadyActive, [getAddress(X.address)]);
  const ctx2 = await contextOf(w);
  const res2 = await plan.buildPlan({ reader: w.reader, context: ctx2, session: ref.state, authenticator: cont.authenticator, replacement: pasted(R2.address), additions: cont.additions, retirements: cont.retirements, controls: [{ address: X.address, kind: 'user-statement' }], gas: { schedule: plan.SCHEDULE_PRAGUE } });
  assert.equal(res2.ok, true, JSON.stringify(res2.refusals)); const p2 = res2.plan;
  const s2 = await sign.signPlan(p2, sign.userSelected(R1.address), new sign.LocalSigner({ access: keyAccess(R1.pk) }), ref, { reader: w.reader, backups: ledger }); assert.equal(s2.status, 'signed');
  const r2 = await submitOps([packOp(p2.operation, s2.signature)]); assert.equal(r2.ops[0].success, true);
  assert.deepEqual({ a: await stateOf(w, A.address), b: await stateOf(w, B.address), r1: await stateOf(w, R1.address), r2: await stateOf(w, R2.address), x: await stateOf(w, X.address), cn: await stateOf(w, Cn.address) }, { a: 2, b: 2, r1: 2, r2: 1, x: 1, cn: 1 });
  assert.equal((await plan.classifyExecution(p2, w.reader, r2.block)).status, 'complete');
  assert.equal(rc.exposureReport(ref.state, A.address).level, 'exposed'); assert.equal(rc.exposureReport(ref.state, R1.address).level, 'exposed');
  assert.ok(rc.reservations(ref.state).has(R2.address.toLowerCase()));
});

test('operation artifacts against the real chain: eligible before execution; wrong-signer, altered, unsigned and foreign artifacts are not eligible; after execution a stale artifact is `stale-nonce` but its signature is STILL recorded as exposure', async () => {
  const A = acct('r2a/3/a'), B = acct('r2a/3/b'), R = acct('r2a/3/r'), O = acct('r2a/3/other');
  const w = await world('3', [A.address, B.address]); const ctx = await contextOf(w); const ref = plan.createSessionRef(newSession(ctx.binding));
  const res = await plan.buildPlan({ reader: w.reader, context: ctx, session: ref.state, authenticator: { address: A.address, control: { kind: 'imported-key' } }, replacement: pasted(R.address), controls: [{ address: B.address, kind: 'provider-listed' }], gas: { schedule: plan.SCHEDULE_PRAGUE } });
  assert.ok(res.ok); const p = res.plan; const checker = art.checkerFromReader(w.reader, ctx.binding);
  const signed = await sign.signPlan(p, sign.userSelected(A.address), new sign.LocalSigner({ access: keyAccess(A.pk) }), ref, { reader: w.reader, backups: new rep.BackupLedger() }); assert.equal(signed.status, 'signed');
  const text = art.serializeOperationArtifact(signed.signedOperation);
  const imp = (input, session = newSession(ctx.binding), binding = ctx.binding) => art.importOperationArtifact(input, { session, context: binding, source: 'dev-chain', checker: art.checkerFromReader(w.reader, binding) });
  const ok = await imp(text); assert.equal(ok.submissionEligibility, 'eligible', JSON.stringify(ok.reasons)); assert.equal(ok.signatureValid, true); assert.equal(ok.exposureRecorded, true);
  // wrong signer: the harness signs the same hash with another key
  const raw = await sign.dummySignature(p.userOpHash);   // an ephemeral key's signature stands in for "somebody else"
  const wrong = await imp(art.buildOperationArtifact(p, { signature: raw.signature })); assert.equal(wrong.signatureValid, false); assert.notEqual(wrong.submissionEligibility, 'eligible'); assert.equal(wrong.submissionEligibility, 'shape-refused');
  // altered operation (one more unit of call gas) with the original signature
  const altered = JSON.parse(text); altered.operation.callGasLimit = `0x${(BigInt(altered.operation.callGasLimit) + 1n).toString(16)}`; const alt = await imp(JSON.stringify(altered)); assert.equal(alt.submissionEligibility, 'shape-refused'); assert.ok(alt.reasons.some((x) => x.code === 'hash-mismatch'));
  assert.equal((await imp(art.serializeOperationArtifact(art.buildOperationArtifact(p)))).submissionEligibility, 'shape-refused');                                   // unsigned package
  const foreignBinding = { ...ctx.binding, genesisHash: `0x${'0b'.repeat(32)}` }; const foreign = await imp(text, newSession(foreignBinding), foreignBinding); assert.equal(foreign.submissionEligibility, 'binding-mismatch'); assert.equal(foreign.foreign, true);
  // execute (HARNESS), then the same signed artifact is stale: nonce consumed, authenticator retired, replacement active
  const r = await submitOps([packOp(p.operation, signed.signature)]); assert.equal(r.ops[0].success, true);
  const stale = await imp(text); assert.equal(stale.submissionEligibility, 'stale-nonce'); assert.equal(stale.signatureValid, true); assert.equal(stale.exposureRecorded, true); assert.ok(stale.reasons.some((x) => x.code === 'authenticator-not-active')); assert.ok(stale.reasons.some((x) => x.code === 'replacement-not-fresh'));
  assert.equal(rc.exposureReport(stale.session, A.address).level, 'exposed'); assert.deepEqual(stale.session.observedRetired, []);
  void O;
});

test('a generated replacement end to end: the plan cannot be signed before the saved backup is verified; the backup decrypts to the replacement that became active on chain', async () => {
  const A = acct('r2a/4/a'), B = acct('r2a/4/b'); const w = await world('4', [A.address, B.address]); const ctx = await contextOf(w); const ref = plan.createSessionRef(newSession(ctx.binding)); const ledger = new rep.BackupLedger();
  const g = rep.GeneratedReplacement.create();
  const res = await plan.buildPlan({ reader: w.reader, context: ctx, session: ref.state, authenticator: { address: A.address, control: { kind: 'imported-key' } }, replacement: g.choice(ledger), controls: [{ address: B.address, kind: 'provider-listed' }], gas: { schedule: plan.SCHEDULE_PRAGUE } });
  assert.ok(res.ok); const p = res.plan; assert.equal(p.replacement.control.kind, 'generated-pending-backup');
  const signer = new sign.LocalSigner({ access: keyAccess(A.pk) });
  assert.equal((await sign.signPlan(p, sign.userSelected(A.address), signer, ref, { reader: w.reader, backups: ledger })).code, 'backup-unverified');
  const backup = g.exportKeystore('dev chain backup password', {}, { unsafeKdfN: 16384 });
  assert.equal((await rep.verifyBackup(backup.json, 'wrong password', g.address, { ledger, generated: g })).ok, false); assert.equal(g.released, false);
  assert.equal((await rep.verifyBackup(backup.json, 'dev chain backup password', g.address, { ledger, generated: g })).ok, true); assert.equal(g.released, true);
  const signed = await sign.signPlan(p, sign.userSelected(A.address), signer, ref, { reader: w.reader, backups: ledger }); assert.equal(signed.status, 'signed');
  assert.equal((await submitOps([packOp(p.operation, signed.signature)])).ops[0].success, true); assert.equal(await stateOf(w, g.address), 1);
  const restored = await rc.importKeystore(backup.json, 'dev chain backup password'); assert.equal(restored.address, g.address);
});

test('SPY on the dev chain: planning, verification, signing and import send only read methods to the RPC and never a signature; no submission method is ever used by the library', async () => {
  const A = acct('r2a/6/a'), B = acct('r2a/6/b'), R = acct('r2a/6/r'); const w = await world('6', [A.address, B.address]);
  const proxy = await startProxy(); const r = reader(proxy.url);
  try {
    const ctx = await contextOf(w, r); const ref = plan.createSessionRef(newSession(ctx.binding));
    const res = await plan.buildPlan({ reader: r, context: ctx, session: ref.state, authenticator: { address: A.address, control: { kind: 'imported-key' } }, replacement: pasted(R.address), controls: [{ address: B.address, kind: 'provider-listed' }], gas: { schedule: plan.SCHEDULE_PRAGUE } }); assert.ok(res.ok);
    const signed = await sign.signPlan(res.plan, sign.userSelected(A.address), new sign.LocalSigner({ access: keyAccess(A.pk) }), ref, { reader: r, backups: new rep.BackupLedger() }); assert.equal(signed.status, 'signed');
    await art.importOperationArtifact(signed.signedOperation, { session: ref.state, context: ctx.binding, source: 'spy', checker: art.checkerFromReader(r, ctx.binding) });
    const methods = new Set(proxy.log.map((x) => x.method)); for (const m of methods) assert.ok(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getStorageAt', 'eth_call', 'eth_getLogs', 'eth_estimateGas', 'eth_maxPriorityFeePerGas', 'eth_getBalance', 'eth_blockNumber'].includes(m), m);
    const body = JSON.stringify(proxy.log); assert.equal((body.match(/0x[0-9a-fA-F]{130}(?![0-9a-fA-F])/g) ?? []).length, 0); assert.ok(!body.includes(signed.signature.slice(2, 66)));
    assert.ok(![...methods].some((m) => /send|sign|raw/i.test(m)));
  } finally { await proxy.close(); }
});
