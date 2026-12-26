// R4a dev-chain tests against a REAL EntryPoint v0.9 (own geth bunker-geth-r4a, Prague enabled, 127.0.0.1:9060) and a REAL Rundler (bunker-rundler-r4a, 127.0.0.1:3060).
// Run: BUNKER_REC_RPC=http://127.0.0.1:9060 BUNKER_REC_BUNDLER=http://127.0.0.1:3060 BUNKER_REC_RUNDLER_NAME=bunker-rundler-r4a node --test --test-concurrency=1 r4a.test.mjs
// Contents: (1) a REAL EIP-7702 delegated EOA against EntryPoint v0.9.handleOps (observed behaviour, recorded as observed), and the separation of the authenticator constraint from the submission-EOA constraint;
//           (2) completion verification on the real chain: separate execution / depth / finality fields, RPC switching, implementation upgraded after inclusion;
//           (3) an UNSIGNED operation resumed in a fresh session (new RPC client, new session, nothing carried over), explicitly authorized, signed, submitted by the real bundler and verified.
// THE HARNESS MAY SIGN (test keys, throw-away dev chain); the library under test is exercised through its public subpaths. Storage APIs are disabled for the whole process.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createWalletClient, http, defineChain, toFunctionSelector } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import * as rc from '@bunker/recovery-core';
import * as plan from '@bunker/recovery-core/plan';
import * as sign from '@bunker/recovery-core/sign';
import * as art from '@bunker/recovery-core/artifact';
import * as rep from '@bunker/recovery-core/replacement';
import * as sub from '@bunker/recovery-core/submit';
import { ENTRY_POINT, RPC, CHAIN_ID, acct, artifact, createAccount, deploy, getAddress, handleOpsData, keyState, nodeFetch, pub, rotate, saltOf, sendAuthorized, signedRotateOp, startProxy, transfer, upgradeCall } from './lib.mjs';

const BUNDLER = process.env.BUNKER_REC_BUNDLER ?? 'http://127.0.0.1:3046';
for (const n of ['indexedDB', 'localStorage', 'sessionStorage']) Object.defineProperty(globalThis, n, { configurable: true, get() { throw new Error(`storage API ${n} touched`); } });
const W = {};
const chainDef = defineChain({ id: CHAIN_ID, name: 'dev', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const walletOf = (pk) => createWalletClient({ account: privateKeyToAccount(pk), chain: chainDef, transport: http(RPC) });
const rpcClient = (url, retries = 0) => new rc.RpcClient({ endpoint: url, fetch: nodeFetch, retries, retryDelayMs: 10, timeoutMs: 8000 });
const reader = (url = RPC) => new rc.ChainReader(rpcClient(url, 1));
const pasted = (a) => ({ address: a, method: 'pasted', statedIndependentAccess: true });
const keyAccess = (pk) => { const k = rc.importRawKey(pk); return new rc.SingleKeyAccess('private-key', k.privateKey); };
const localSigner = (pk) => new sign.LocalSigner({ access: keyAccess(pk) });
const J = (x) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 45_000, step = 500) { const end = Date.now() + ms; let last; while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(step); } throw new Error(`timed out waiting (last: ${J(last)})`); }

before(async () => {
  assert.ok((await pub.getCode({ address: ENTRY_POINT }))?.length > 2, `no EntryPoint on ${RPC}`);
  W.impl = await deploy(artifact('SimpleBunkerModeAccount.sol', 'SimpleBunkerModeAccount'), [ENTRY_POINT]);
  W.factory = await deploy(artifact('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [W.impl]);
  W.otherImpl = await deploy(artifact('SimpleBunkerModeAccount.sol', 'SimpleBunkerModeAccount'), ['0x00000000000000000000000000000000000000e1']);   // a UUPS implementation with ANOTHER EntryPoint immutable: not a recognized build
  W.genesis = (await reader().getBlock(0n)).hash;
});
async function world(label, keys, { fund = 10n ** 18n } = {}) {
  const { account } = await createAccount(W.factory, keys, saltOf(`r4a/${label}`)); if (fund) await transfer(account, fund);
  return { account: getAddress(account), reader: reader() };
}
async function contextOf(w, r = w.reader) {
  const block = await r.blockNumber();
  const identity = await rc.verifyChainIdentity(r, { expectedChainId: CHAIN_ID, genesisHash: W.genesis, factory: W.factory, block }); assert.equal(identity.ok, true, J(identity.checks));
  const discovery = await rc.discoverAuthorities(r, { account: w.account, factory: W.factory, pin: block });
  return { binding: { chainId: CHAIN_ID, genesisHash: W.genesis, entryPoint: ENTRY_POINT, account: w.account, factory: getAddress(W.factory) }, identity, discovery };
}
const newSession = (b) => rc.newSession(b.account, b.chainId, { genesisHash: b.genesisHash, entryPoint: b.entryPoint, factory: b.factory });
async function buildPlan(w, { authenticator, replacement, additions = [], retirements = [], controls = [], ref }) {
  const ctx = await contextOf(w); ref ??= plan.createSessionRef(newSession(ctx.binding));
  const res = await plan.buildPlan({ reader: w.reader, context: ctx, session: ref.state, authenticator: { address: authenticator.address, control: { kind: 'imported-key' } }, replacement: pasted(replacement.address), additions: additions.map((a) => pasted(a.address)), retirements: retirements.map((a) => a.address ?? a), controls, gas: { schedule: plan.SCHEDULE_PRAGUE } });
  assert.equal(res.ok, true, J(res.refusals)); return { ctx, ref, p: res.plan };
}
const authoritiesOf = (s, extra = []) => [s.p.authenticator.address, s.p.replacement.address, ...s.p.additions.map((x) => x.address), ...s.p.retirements, ...extra];
const eoaFunded = async (wei = 10n ** 18n) => { const e = sub.LocalOuterSigner.generate(); await transfer(e.address, wei); return e; };
/** plan + sign + prepare + direct submission by a fresh plain EOA; returns the pieces the completion tests need */
async function recoverDirect(label, { A, R, B }) {
  const w = await world(label, [A.address, B.address]); const s = await buildPlan(w, { authenticator: A, replacement: R, retirements: [B.address], controls: [{ address: R.address, kind: 'user-statement' }] });
  const signed = await sign.signPlan(s.p, sign.userSelected(A.address), localSigner(A.pk), s.ref, { reader: w.reader, backups: new rep.BackupLedger() }); assert.equal(signed.status, 'signed', J(signed));
  const prep = await sub.prepareSubmission(art.serializeOperationArtifact(signed.signedOperation), { reader: w.reader, context: s.ctx.binding, session: s.ref }); assert.equal(prep.state, 'ready', J(prep.failures));
  const eoa = await eoaFunded(); const ledger = new sub.SubmissionLedger(s.ctx.binding, prep.ready.userOpHash);
  const r = await sub.submitDirect(prep.ready, eoa, rpcClient(RPC), w.reader, ledger, { reader: w.reader, session: s.ref }, { schedule: plan.SCHEDULE_PRAGUE, authorities: authoritiesOf(s) }); assert.equal(r.state, 'accepted', J(r)); eoa.dispose();
  const done = await until(async () => { const c = await sub.verifyCompletion({ reader: w.reader, op: prep.ready, requiredConfirmations: 1, hints: { txHash: r.txHash } }); return c.status === 'complete' ? c : null; });
  return { w, s, prep, tx: r.txHash, done };
}

// ---- (1) a REAL EIP-7702 delegated EOA against EntryPoint v0.9 --------------------------------------------------------------------------------------------
const REENTRANCY = toFunctionSelector('Reentrancy()');
test('EIP-7702 on the real chain: an EOA delegated by a type-4 transaction CANNOT submit handleOps to EntryPoint v0.9 (observed: the transaction is mined and REVERTS with Reentrancy(), nothing executes); after the delegation is cleared the same operation succeeds from the same EOA', async () => {
  const A = acct('r4a/7702/a'), R = acct('r4a/7702/r'), D = acct('r4a/7702/delegated');
  const w = await world('7702', [A.address]); await transfer(D.address, 10n ** 18n);
  const dw = walletOf(D.pk);
  // 1. delegate D to a contract with a type-4 (EIP-7702 set-code) transaction, sent by a sponsor
  const delegate = await deploy(artifact('SimpleBunkerModeAccount.sol', 'SimpleBunkerModeAccount'), [ENTRY_POINT]);
  const auth = await dw.signAuthorization({ contractAddress: delegate, chainId: CHAIN_ID, nonce: await pub.getTransactionCount({ address: D.address }) });
  const t4 = await sendAuthorized([auth], D.address);
  assert.equal(t4.status, 'success'); assert.equal(t4.type, 'eip7702');
  assert.equal((await pub.getCode({ address: D.address })).toLowerCase(), `0xef0100${delegate.slice(2).toLowerCase()}`, 'the EOA now holds the 7702 delegation designator');
  // 2. a valid, signed operation of a real Bunker account, submitted from the DELEGATED EOA
  const { op } = await signedRotateOp({ account: w.account, signer: A, next: R.address });
  const data = handleOpsData([op], D.address);
  const callErr = await pub.call({ account: D.address, to: ENTRY_POINT, data, gas: 2_000_000n }).then(() => null, (e) => e);
  assert.ok(callErr, 'eth_call from the delegated EOA reverts'); assert.match(J(callErr.cause?.data ?? callErr.cause?.cause?.data ?? callErr.details ?? callErr.message).toLowerCase(), new RegExp(REENTRANCY.slice(2)), `revert data carries the Reentrancy() selector ${REENTRANCY}`);
  const mined = await pub.waitForTransactionReceipt({ hash: await dw.sendTransaction({ to: ENTRY_POINT, data, gas: 2_000_000n }) });
  assert.equal(mined.status, 'reverted', 'observed: the EntryPoint refuses a delegated caller'); assert.equal(mined.logs.length, 0);
  assert.equal(await keyState(w.account, A.address), 1, 'nothing executed: the authenticator is still active'); assert.equal(await keyState(w.account, R.address), 0);
  // 3. the library refuses the delegated EOA BEFORE signing/sending (feasibility), independent of this observation
  const ctx = await contextOf(w); const s = await buildPlan(w, { authenticator: A, replacement: R, controls: [{ address: R.address, kind: 'user-statement' }] });
  const feas = await sub.checkDirectFeasibility({ reader: w.reader, binding: ctx.binding, operation: s.p.operation, eoa: D.address, authorities: authoritiesOf(s), schedule: plan.SCHEDULE_PRAGUE });
  assert.equal(feas.ready, false); assert.match(feas.checks.find((c) => c.id === 'eoa-code').detail, /DELEGATED/);
  // 4. control: clear the delegation (authorization to the zero address) and the SAME operation goes through from the SAME EOA
  const clear = await dw.signAuthorization({ contractAddress: '0x0000000000000000000000000000000000000000', chainId: CHAIN_ID, nonce: await pub.getTransactionCount({ address: D.address }) });
  assert.equal((await sendAuthorized([clear], D.address)).status, 'success');
  assert.equal(await pub.getCode({ address: D.address }), undefined, 'the delegation is cleared');
  const ok = await pub.waitForTransactionReceipt({ hash: await dw.sendTransaction({ to: ENTRY_POINT, data, gas: 2_000_000n }) });
  assert.equal(ok.status, 'success'); assert.equal(await keyState(w.account, A.address), 2); assert.equal(await keyState(w.account, R.address), 1);
});
test('separate constraints: a recovery AUTHENTICATOR may be an EIP-7702-delegated EOA (the account only recovers its ECDSA signature: no code check applies), while the SUBMISSION EOA must not be', async () => {
  const D = acct('r4a/7702b/delegated'), R = acct('r4a/7702b/r'), B = acct('r4a/7702b/b'); await transfer(D.address, 10n ** 18n);
  const dw = walletOf(D.pk);
  const delegate = await deploy(artifact('SimpleBunkerModeAccount.sol', 'SimpleBunkerModeAccount'), [ENTRY_POINT]);
  const auth = await dw.signAuthorization({ contractAddress: delegate, chainId: CHAIN_ID, nonce: await pub.getTransactionCount({ address: D.address }) });
  await sendAuthorized([auth], D.address);
  assert.match(await pub.getCode({ address: D.address }), /^0xef0100/);
  const w = await world('7702b', [D.address, B.address]); const s = await buildPlan(w, { authenticator: D, replacement: R, retirements: [B.address], controls: [{ address: R.address, kind: 'user-statement' }] });   // the planner does not refuse a delegated authenticator
  const signed = await sign.signPlan(s.p, sign.userSelected(D.address), localSigner(D.pk), s.ref, { reader: w.reader, backups: new rep.BackupLedger() }); assert.equal(signed.status, 'signed', J(signed));
  const prep = await sub.prepareSubmission(art.serializeOperationArtifact(signed.signedOperation), { reader: w.reader, context: s.ctx.binding, session: s.ref }); assert.equal(prep.state, 'ready', J(prep.failures));
  const ledger = new sub.SubmissionLedger(s.ctx.binding, prep.ready.userOpHash); const guard = { reader: w.reader, session: s.ref };
  // the delegated authenticator as the SUBMISSION EOA: refused (it is also a recovery authority, and delegated)
  const asEoa = sub.LocalOuterSigner.fromPrivateKey(Uint8Array.from(Buffer.from(D.pk.slice(2), 'hex'))); const refused = await sub.submitDirect(prep.ready, asEoa, rpcClient(RPC), w.reader, ledger, guard, { schedule: plan.SCHEDULE_PRAGUE, authorities: authoritiesOf(s) });
  assert.equal(refused.state, 'refused'); assert.equal(ledger.outer.length, 0); asEoa.dispose();
  // a plain, separate EOA submits; the delegated authenticator's signature is valid on chain
  const eoa = await eoaFunded(); const r = await sub.submitDirect(prep.ready, eoa, rpcClient(RPC), w.reader, ledger, guard, { schedule: plan.SCHEDULE_PRAGUE, authorities: authoritiesOf(s) }); assert.equal(r.state, 'accepted', J(r)); eoa.dispose();
  const done = await until(async () => { const c = await sub.verifyCompletion({ reader: w.reader, op: prep.ready, requiredConfirmations: 1, hints: { txHash: r.txHash } }); return c.status === 'complete' ? c : null; });
  assert.equal(done.executionObservedAndKeyStatesVerified, true); assert.equal(await keyState(w.account, D.address), 2); assert.equal(await keyState(w.account, R.address), 1);
});

// ---- (2) completion on the real chain ---------------------------------------------------------------------------------------------------------------------
test('completion: execution/key states, confirmation depth and protocol finality are SEPARATE fields; the depth is not finality; exclusive control is never claimed', async () => {
  const A = acct('r4a/c1/a'), B = acct('r4a/c1/b'), R = acct('r4a/c1/r');
  const x = await recoverDirect('c1', { A, B, R });
  assert.equal(x.done.executionObservedAndKeyStatesVerified, true); assert.equal(x.done.presentState.asserted, true); assert.equal(x.done.presentState.implementation.classification, 'trusted-current'); assert.equal(x.done.exclusiveControlClaimed, false);
  assert.equal(x.done.confirmationDepth.required, 1); assert.ok(x.done.confirmationDepth.reached >= 1n); assert.equal(x.done.confirmationDepth.satisfied, true);
  assert.equal(x.done.inclusion.eventConsistent, true); assert.equal(x.done.inclusion.blockStillCanonical, true); assert.deepEqual(x.done.snapshotProblems, []);
  console.log(`  observed on geth --dev: protocolFinality = ${J(x.done.protocolFinality)}`);
  // a depth requirement higher than the chain offers: states verified, depth NOT satisfied (and not called finality)
  const wait = await sub.verifyCompletion({ reader: x.w.reader, op: x.prep.ready, requiredConfirmations: 1_000_000, hints: { txHash: x.tx } });
  assert.equal(wait.status, 'complete-awaiting-confirmations'); assert.equal(wait.executionObservedAndKeyStatesVerified, true); assert.equal(wait.confirmationDepth.satisfied, false);
  assert.match(wait.statement, /not finality/);
});
test('completion regressions on the real chain: RPC switching (another chain id / genesis) and an implementation upgraded AFTER inclusion', async () => {
  const A = acct('r4a/c2/a'), B = acct('r4a/c2/b'), R = acct('r4a/c2/r'), R2 = acct('r4a/c2/r2');
  const x = await recoverDirect('c2', { A, B, R });
  // (a) the endpoint presents another chain id / another genesis: nothing is read as this account's history
  for (const [name, lie] of [['chain id', (r) => (r.method === 'eth_chainId' ? { result: '0x5' } : undefined)], ['genesis', (r) => (r.method === 'eth_getBlockByNumber' && r.params[0] === '0x0' ? { result: { number: '0x0', hash: `0x${'77'.repeat(32)}`, parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x0' } } : undefined)]]) {
    const proxy = await startProxy(lie); try {
      const c = await sub.verifyCompletion({ reader: reader(proxy.url), op: x.prep.ready, requiredConfirmations: 1, hints: { txHash: x.tx } });
      assert.equal(c.status, 'inconsistent', name); assert.equal(c.inclusion, undefined, name); assert.equal(c.executionObservedAndKeyStatesVerified, false, name);
    } finally { await proxy.close(); }
  }
  // (b) the replacement upgrades the account to an UNRECOGNIZED implementation (still UUPS) after inclusion
  await rotate({ account: x.w.account, signer: R, next: R2.address, calls: [upgradeCall(x.w.account, W.otherImpl)] });
  const c = await sub.verifyCompletion({ reader: x.w.reader, op: x.prep.ready, requiredConfirmations: 1, hints: { txHash: x.tx } });
  assert.equal(c.status, 'implementation-unknown-or-changed'); assert.equal(c.executionObservedAndKeyStatesVerified, false); assert.equal(c.presentState.asserted, false); assert.equal(c.presentState.changedSinceInclusion, true);
  assert.equal(c.inclusion.execution.success, true, 'the historical inclusion and success are still reported'); assert.equal(c.authenticatorRetired, false, 'but the present state is not asserted');
  assert.match(c.statement, /INCLUDED and executed successfully/); assert.equal(c.exclusiveControlClaimed, false);
});

// ---- (3) resuming an UNSIGNED operation in a fresh session --------------------------------------------------------------------------------------------
test('resume an UNSIGNED operation after a restart: new RPC client, new session, only the file; verified, explicit authorization required, signed, submitted to the real bundler, completion verified', async () => {
  const A = acct('r4a/r1/a'), B = acct('r4a/r1/b'), R = acct('r4a/r1/r');
  const w = await world('r1', [A.address, B.address]); const s = await buildPlan(w, { authenticator: A, replacement: R, retirements: [B.address], controls: [{ address: R.address, kind: 'user-statement' }] });
  const ex = await sign.exportForExternalSigning(s.p, sign.userSelected(A.address), s.ref, { reader: w.reader, backups: new rep.BackupLedger() }); assert.equal(ex.status, 'exported', J(ex)); const file = ex.json;
  // ---- "restart": nothing of the first session survives except the file text ----
  const reader2 = reader(); const ctx2 = await contextOf({ account: w.account }, reader2); const session2 = plan.createSessionRef(newSession(ctx2.binding));
  const r = await sign.resumeUnsignedOperation(file, { reader: reader2, context: ctx2.binding, session: session2 });
  assert.equal(r.state, 'resumed', J(r.review)); assert.equal(r.review.verdict, 'reviewable'); assert.equal(r.review.contents.userOpHash, s.p.userOpHash);
  for (const id of ['genesis-hash', 'entrypoint-runtime', 'chain-id', 'authenticator-active', 'nonce', 'implementation', 'funding']) assert.ok(r.review.chain.checks.some((c) => c.id === id && c.ok), `check ${id}`);
  assert.deepEqual(r.review.operation.retirements, [getAddress(B.address)]);
  // no authorization: no signer is touched
  let touched = 0; const inner = localSigner(A.pk); const watched = { kind: 'local', describe: () => 'watched', preflight: (q) => { touched++; return inner.preflight(q); }, sign: (q) => { touched++; return inner.sign(q); } };
  const no = await sign.signResumedOperation(r.resumed, { authority: sign.userSelected(A.address), statement: 'yes' }, watched, session2, { reader: reader2 }); assert.equal(no.status, 'refused'); assert.equal(touched, 0);
  const signed = await sign.signResumedOperation(r.resumed, { authority: sign.userSelected(A.address), statement: r.review.authorizationStatement }, watched, session2, { reader: reader2, backups: new rep.BackupLedger() }); assert.equal(signed.status, 'signed', J(signed)); assert.equal(touched, 2);
  // a THIRD session submits the signed result through the real bundler
  const reader3 = reader(); const session3 = plan.createSessionRef(newSession(ctx2.binding));
  const prep = await sub.prepareSubmission(art.serializeOperationArtifact(signed.signedOperation), { reader: reader3, context: ctx2.binding, session: session3 }); assert.equal(prep.state, 'ready', J(prep.failures));
  const ledger = new sub.SubmissionLedger(ctx2.binding, prep.ready.userOpHash);
  const sent = await sub.submitToBundler(prep.ready, rpcClient(BUNDLER), ledger, { reader: reader3, session: session3 }); assert.equal(sent.state, 'accepted', J(sent));
  const done = await until(async () => { const c = await sub.verifyCompletion({ reader: reader3, op: prep.ready, requiredConfirmations: 1 }); return c.status === 'complete' ? c : null; });
  assert.equal(done.executionObservedAndKeyStatesVerified, true); assert.deepEqual([await keyState(w.account, A.address), await keyState(w.account, B.address), await keyState(w.account, R.address)], [2, 2, 1]);
  // an unsigned file resumed AFTER the chain moved on is stale and reaches no signer
  const late = await sign.resumeUnsignedOperation(file, { reader: reader3, context: ctx2.binding, session: plan.createSessionRef(newSession(ctx2.binding)) });
  assert.equal(late.state, 'refused'); assert.equal(late.review.verdict, 'stale'); assert.ok(late.review.failures.some((f) => f.code === 'stale-nonce'));
});
