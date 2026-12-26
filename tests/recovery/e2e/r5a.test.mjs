// R5a dev-chain tests against a REAL EntryPoint v0.9 (own geth bunker-geth-r5a, Prague, 127.0.0.1:9072, started with a minimum miner tip so that a low-tip transaction stays pending) and a REAL Rundler
// (bunker-rundler-r5a, 127.0.0.1:3072). EXTERNAL-WALLET submission: the "wallet" is a mock EIP-1193 provider that REALLY signs and sends the transaction to the chain (the harness may sign with test keys;
// the library under test never signs the outer transaction in this mode). Run:
//   BUNKER_REC_RPC=http://127.0.0.1:9072 BUNKER_REC_BUNDLER=http://127.0.0.1:3072 node --test --test-concurrency=1 r5a.test.mjs
// (container environment: BUNKER_GETH_MINER_GASPRICE=100000000 with tests/recovery/env/up.sh, then up-bundler.sh)
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createWalletClient, http, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import * as rc from '@bunker/recovery-core';
import * as plan from '@bunker/recovery-core/plan';
import * as sign from '@bunker/recovery-core/sign';
import * as art from '@bunker/recovery-core/artifact';
import * as rep from '@bunker/recovery-core/replacement';
import * as sub from '@bunker/recovery-core/submit';
import { ENTRY_POINT, RPC, CHAIN_ID, acct, artifact, createAccount, deploy, getAddress, keyState, nodeFetch, pub, saltOf, sendAuthorized, transfer } from './lib.mjs';

const BUNDLER = process.env.BUNKER_REC_BUNDLER ?? 'http://127.0.0.1:3046';
for (const n of ['indexedDB', 'localStorage', 'sessionStorage']) Object.defineProperty(globalThis, n, { configurable: true, get() { throw new Error(`storage API ${n} touched`); } });
const W = {};
const RUN = Date.now().toString(36);   // labels are unique per run: the chain keeps state between runs
const chainDef = defineChain({ id: CHAIN_ID, name: 'dev', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const walletOf = (pk) => createWalletClient({ account: privateKeyToAccount(pk), chain: chainDef, transport: http(RPC) });
const rpcClient = (url, retries = 0) => new rc.RpcClient({ endpoint: url, fetch: nodeFetch, retries, retryDelayMs: 10, timeoutMs: 8000 });
const reader = (url = RPC) => new rc.ChainReader(rpcClient(url, 1));
const pasted = (a) => ({ address: a, method: 'pasted', statedIndependentAccess: true });
const keyAccess = (pk) => { const k = rc.importRawKey(pk); return new rc.SingleKeyAccess('private-key', k.privateKey); };
const localSigner = (pk) => new sign.LocalSigner({ access: keyAccess(pk) });
const J = (x) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 45_000, step = 400) { const end = Date.now() + ms; let last; while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(step); } throw new Error(`timed out waiting (last: ${J(last)})`); }

before(async () => {
  assert.ok((await pub.getCode({ address: ENTRY_POINT }))?.length > 2, `no EntryPoint on ${RPC}`);
  W.impl = await deploy(artifact('SimpleBunkerModeAccount.sol', 'SimpleBunkerModeAccount'), [ENTRY_POINT]);
  W.factory = await deploy(artifact('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [W.impl]);
  W.genesis = (await reader().getBlock(0n)).hash;
});
async function contextOf(w) {
  const block = await w.reader.blockNumber();
  const identity = await rc.verifyChainIdentity(w.reader, { expectedChainId: CHAIN_ID, genesisHash: W.genesis, factory: W.factory, block }); assert.equal(identity.ok, true, J(identity.checks));
  const discovery = await rc.discoverAuthorities(w.reader, { account: w.account, factory: W.factory, pin: block });
  return { binding: { chainId: CHAIN_ID, genesisHash: W.genesis, entryPoint: ENTRY_POINT, account: w.account, factory: getAddress(W.factory) }, identity, discovery };
}
/** a fresh Bunker account (authorities A and B), a plan A -> R, SIGNED by A, prepared for submission. Nothing is submitted. */
async function recovery(label) {
  const A = acct(`r5a/${RUN}/${label}/a`), B = acct(`r5a/${RUN}/${label}/b`), R = acct(`r5a/${RUN}/${label}/r`);
  const { account } = await createAccount(W.factory, [A.address, B.address], saltOf(`r5a/${RUN}/${label}`)); await transfer(account, 10n ** 18n);
  const w = { account: getAddress(account), reader: reader() }; const ctx = await contextOf(w);
  const ref = plan.createSessionRef(rc.newSession(ctx.binding.account, ctx.binding.chainId, { genesisHash: ctx.binding.genesisHash, entryPoint: ctx.binding.entryPoint, factory: ctx.binding.factory }));
  const res = await plan.buildPlan({ reader: w.reader, context: ctx, session: ref.state, authenticator: { address: A.address, control: { kind: 'imported-key' } }, replacement: pasted(R.address), retirements: [B.address], controls: [{ address: R.address, kind: 'user-statement' }], gas: { schedule: plan.SCHEDULE_PRAGUE } });
  assert.equal(res.ok, true, J(res.refusals)); const p = res.plan;
  return { A, B, R, w, ctx, ref, p, authorities: [A.address, B.address, R.address] };
}
async function signAndPrepare(s) {
  const signed = await sign.signPlan(s.p, sign.userSelected(s.A.address), localSigner(s.A.pk), s.ref, { reader: s.w.reader, backups: new rep.BackupLedger() }); assert.equal(signed.status, 'signed', J(signed));
  const prep = await sub.prepareSubmission(art.serializeOperationArtifact(signed.signedOperation), { reader: s.w.reader, context: s.ctx.binding, session: s.ref }); assert.equal(prep.state, 'ready', J(prep.failures));
  s.ready = prep.ready; s.signature = prep.ready.signature; s.ledger = new sub.SubmissionLedger(s.ctx.binding, prep.ready.userOpHash); s.guard = { reader: s.w.reader, session: s.ref }; return s;
}
/** the mock EIP-1193 wallet: a funded plain account; `onSend` decides what happens to an eth_sendTransaction request (default: really sign and send it with ordinary fees) */
async function mockWallet(label, { fund = 10n ** 18n } = {}) {
  const key = acct(`r5a/${RUN}/wallet/${label}`); if (fund) await transfer(key.address, fund);
  const wc = walletOf(key.pk);
  const w = { key, address: getAddress(key.address), accounts: [getAddress(key.address)], chainId: '0x539', log: [], sendCalls: 0 };
  w.realSend = (tx, over = {}) => wc.sendTransaction({ to: tx.to, data: tx.data, value: BigInt(tx.value ?? '0x0'), gas: tx.gas ? BigInt(tx.gas) : undefined, maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, ...over });
  w.onSend = (tx) => w.realSend(tx);
  w.request = async ({ method, params }) => {
    w.log.push({ method, params });
    if (method === 'eth_accounts') return w.accounts; if (method === 'eth_chainId') return w.chainId;
    if (method === 'eth_sendTransaction') { w.sendCalls++; return w.onSend(params[0]); }
    throw new Error(`mock wallet: unsupported method ${method}`);
  };
  return w;
}
const opts = (s, wl, over = {}) => ({ provider: wl, reader: s.w.reader, guard: s.guard, authorities: s.authorities, schedule: plan.SCHEDULE_PRAGUE, ...over });
const prepareExt = async (s, wl, over = {}) => { const r = await sub.prepareExternalSubmission(s.ready, opts(s, wl, over)); assert.equal(r.state, 'prepared', J(r)); return r.prepared; };
const sendExt = (s, wl, prepared, over = {}) => sub.submitViaExternalWallet(prepared, { ...opts(s, wl, over), ledger: s.ledger });
const reconcile = (s, over = {}) => sub.reconcileExternalSubmission({ reader: s.w.reader, op: s.ready, ledger: s.ledger, ...over });
const untouched = async (s) => { assert.equal(await keyState(s.w.account, s.A.address), 1, 'the authenticator is still active'); assert.equal(await keyState(s.w.account, s.R.address), 0, 'the replacement is not active'); };
const executed = async (s) => { assert.equal(await keyState(s.w.account, s.A.address), 2); assert.equal(await keyState(s.w.account, s.R.address), 1); assert.equal(await keyState(s.w.account, s.B.address), 2); };
const completion = (s, txHash) => until(async () => { const c = await sub.verifyCompletion({ reader: s.w.reader, op: s.ready, requiredConfirmations: 1, hints: { txHash } }); return c.status === 'complete' ? c : null; });
const bundlerSubmit = async (s) => { const r = await sub.submitToBundler(s.ready, rpcClient(BUNDLER), s.ledger, s.guard); assert.equal(r.state, 'accepted', J(r)); };

test('SUCCESS: preflight before any signature sends no signature and only two read-only wallet queries; the exact request is reviewable; the wallet sends it; reconciliation verifies sender/destination/calldata/value/receipt/event; completion verified', async () => {
  const s = await recovery('success'); const wl = await mockWallet('success');
  // BEFORE any Bunker signature exists: preflight with the unsigned operation
  const pre = await sub.checkExternalSubmitter({ provider: wl, reader: s.w.reader, binding: s.ctx.binding, operation: s.p.operation, authorities: s.authorities, schedule: plan.SCHEDULE_PRAGUE });
  assert.equal(pre.ready, true, pre.problems.join()); assert.equal(pre.submitter, wl.address); assert.equal(pre.providerChainId, 1337n); assert.deepEqual(wl.log.map((c) => c.method), ['eth_accounts', 'eth_chainId']);
  await signAndPrepare(s);
  const prepared = await prepareExt(s, wl);
  assert.equal(prepared.request.from, wl.address); assert.equal(prepared.request.to, ENTRY_POINT); assert.equal(prepared.request.value, '0x0'); assert.equal(prepared.beneficiary, wl.address); assert.equal(prepared.review.calldataVerified, true);
  assert.equal(wl.sendCalls, 0); assert.ok(!J(wl.log).includes(s.signature.slice(2, 60)), 'the real signature has not reached the wallet before the request');
  await untouched(s);
  const sent = await sendExt(s, wl, prepared); assert.equal(sent.state, 'submitted', J(sent)); assert.equal(sent.retransmission, 'not-available'); assert.equal(wl.sendCalls, 1);
  assert.deepEqual(wl.log.filter((c) => J(c).includes(s.signature.slice(2))).map((c) => c.method), ['eth_sendTransaction']);   // the real signature: only the one request
  assert.deepEqual(s.ledger.disclosures.map((d) => d.method), ['external-wallet-send']);
  const r = await until(async () => { const x = await reconcile(s); return x.state === 'included' ? x : null; });
  assert.equal(r.txHash, sent.txHash); assert.equal(r.replacedHash, undefined); assert.equal(r.verification.senderIsSubmitter, true); assert.equal(r.verification.destinationIsEntryPoint, true); assert.equal(r.verification.valueIsZero, true); assert.equal(r.verification.calldataCarriesOperation, true);
  assert.equal(r.verification.event.success, true); assert.equal(r.verification.receipt.status, 'success'); assert.equal(r.verification.receipt.blockStillCanonical, true); assert.equal(r.verification.beneficiary, wl.address); assert.deepEqual(r.verification.problems, []);
  // the chain itself agrees with what the request said
  const tx = await pub.getTransaction({ hash: sent.txHash }); assert.equal(tx.from.toLowerCase(), wl.address.toLowerCase()); assert.equal(tx.to.toLowerCase(), ENTRY_POINT.toLowerCase()); assert.equal(tx.value, 0n); assert.equal(tx.input.toLowerCase(), prepared.request.data.toLowerCase());
  await executed(s); const done = await completion(s, sent.txHash); assert.equal(done.executionObservedAndKeyStatesVerified, true); assert.equal(done.exclusiveControlClaimed, false);
});
test('WRONG NETWORK: the wallet on another chain is reported (never switched); preflight and prepare refuse; the wallet receives no transaction request and no method other than eth_accounts / eth_chainId', async () => {
  const s = await recovery('wrongnet'); const wl = await mockWallet('wrongnet'); wl.chainId = '0xa4b1';
  const pre = await sub.checkExternalSubmitter({ provider: wl, reader: s.w.reader, binding: s.ctx.binding, operation: s.p.operation, authorities: s.authorities, schedule: plan.SCHEDULE_PRAGUE });
  assert.equal(pre.ready, false); assert.match(pre.problems.join(), /chain 42161.*target is chain 1337/);
  await signAndPrepare(s); const r = await sub.prepareExternalSubmission(s.ready, opts(s, wl)); assert.equal(r.state, 'refused'); assert.match(r.detail, /network/);
  assert.ok(wl.log.every((c) => c.method === 'eth_accounts' || c.method === 'eth_chainId')); assert.equal(wl.sendCalls, 0); await untouched(s);
  // the user switches the network IN THE WALLET; the same signed operation is then accepted
  wl.chainId = '0x539'; const p = await prepareExt(s, wl); assert.equal((await sendExt(s, wl, p)).state, 'submitted'); await until(async () => (await reconcile(s)).state === 'included'); await executed(s);
});
test('ACCOUNT CHANGED between preflight and send: refused, nothing requested, nothing on chain; switching back and sending works', async () => {
  const s = await recovery('acctchg'); const wl = await mockWallet('acctchg-1'); const other = await mockWallet('acctchg-2'); await signAndPrepare(s);
  const p = await prepareExt(s, wl); wl.accounts = [other.address];   // the user selects another account in the wallet
  const r = await sendExt(s, wl, p); assert.equal(r.state, 'refused', J(r)); assert.match(r.detail, /conditions changed|account-changed/); assert.equal(wl.sendCalls, 0); assert.equal(s.ledger.disclosures.length, 0); await untouched(s);
  assert.equal(await pub.getTransactionCount({ address: wl.address }), 0); assert.equal(await pub.getTransactionCount({ address: other.address }), 0);
  wl.accounts = [wl.address]; assert.equal((await sendExt(s, wl, p)).state, 'submitted'); await until(async () => (await reconcile(s)).state === 'included'); await executed(s);
});
test('DELEGATED SUBMITTER (a REAL EIP-7702 type-4 delegation) is refused at preflight, before any Bunker signature exists', async () => {
  const s = await recovery('deleg'); const wl = await mockWallet('deleg'); const dw = walletOf(wl.key.pk);
  const delegate = await deploy(artifact('SimpleBunkerModeAccount.sol', 'SimpleBunkerModeAccount'), [ENTRY_POINT]);
  const auth = await dw.signAuthorization({ contractAddress: delegate, chainId: CHAIN_ID, nonce: await pub.getTransactionCount({ address: wl.address }) });
  const t4 = await sendAuthorized([auth], wl.address); assert.equal(t4.type, 'eip7702'); assert.match((await pub.getCode({ address: wl.address })).toLowerCase(), /^0xef0100/);
  const pre = await sub.checkExternalSubmitter({ provider: wl, reader: s.w.reader, binding: s.ctx.binding, operation: s.p.operation, authorities: s.authorities, schedule: plan.SCHEDULE_PRAGUE });
  assert.equal(pre.ready, false); assert.match(pre.checks.find((c) => c.id === 'eoa-code').detail, /DELEGATED.*Reentrancy/); assert.equal(wl.sendCalls, 0);
  await signAndPrepare(s); const r = await sub.prepareExternalSubmission(s.ready, opts(s, wl)); assert.equal(r.state, 'refused'); assert.equal(wl.sendCalls, 0); await untouched(s);
});
test('INSUFFICIENT FUNDING: refused with an exact shortfall and a recommendation rounded UP; sending exactly the recommended amount makes the same wallet ready', async () => {
  const s = await recovery('poor'); const wl = await mockWallet('poor', { fund: 10n ** 12n });
  const input = { provider: wl, reader: s.w.reader, binding: s.ctx.binding, operation: s.p.operation, authorities: s.authorities, schedule: plan.SCHEDULE_PRAGUE };
  const pre = await sub.checkExternalSubmitter(input); assert.equal(pre.ready, false); assert.match(pre.problems.join(), /funding:/);
  assert.equal(pre.funding.shortfallWei, pre.worstCaseCost - pre.balance); assert.ok(pre.funding.recommendedWei >= pre.funding.shortfallWei); assert.ok(pre.funding.recommendedWei - pre.funding.shortfallWei < 10n ** 12n);
  assert.ok(rc.formatEtherCeil(pre.funding.shortfallWei, 6) === pre.funding.recommendedEth); assert.equal(wl.sendCalls, 0);
  await transfer(wl.address, pre.funding.recommendedWei);   // sending EXACTLY the displayed recommendation
  const again = await sub.checkExternalSubmitter(input); assert.equal(again.ready, true, again.problems.join());
});
test('USER REJECTION (4001): rejected-by-wallet (a report, not proof), nothing found on chain; reconcile says no-transaction-found and the bundler / a retry stay possible; no second Bunker signature is ever requested', async () => {
  const s = await recovery('reject'); const wl = await mockWallet('reject'); await signAndPrepare(s); const sigs = s.ready.signature;
  wl.onSend = async () => { throw Object.assign(new Error('User denied transaction signature.'), { code: 4001 }); };
  const p = await prepareExt(s, wl); const r = await sendExt(s, wl, p); assert.equal(r.state, 'rejected-by-wallet'); assert.equal(r.errorCode, 4001); assert.equal(r.txHash, undefined); assert.equal(r.signatureDisclosedToWallet, true); assert.match(r.detail, /may have been forwarded/); assert.match(r.detail, /not proof that no transaction was broadcast/); assert.equal(s.ledger.disclosures.length, 1); assert.equal(await pub.getTransactionCount({ address: wl.address }), 0); await untouched(s);
  const rc1 = await reconcile(s); assert.equal(rc1.state, 'no-transaction-found'); assert.match(rc1.detail, /no transaction for this operation was found on the chain so far/); assert.equal(rc1.fallback, 'allowed'); assert.equal(rc1.requestsBunkerSignature, false);
  // retry through the wallet with the SAME signed operation
  wl.onSend = (tx) => wl.realSend(tx); assert.equal((await sendExt(s, wl, p)).state, 'submitted'); await until(async () => (await reconcile(s)).state === 'included'); await executed(s); assert.equal(s.ready.signature, sigs);
});
test('AMBIGUOUS ERROR after the transaction WAS sent: the wallet answers with an error, the app does NOT assume nothing was sent, another request is refused, and reconciliation finds the transaction on the chain (no hash known)', async () => {
  const s = await recovery('ambig-sent'); const wl = await mockWallet('ambig-sent'); await signAndPrepare(s);
  let realHash; wl.onSend = async (tx) => { realHash = await wl.realSend(tx); throw Object.assign(new Error('Internal JSON-RPC error.'), { code: -32603 }); };
  const p = await prepareExt(s, wl); const r = await sendExt(s, wl, p); assert.equal(r.state, 'ambiguous'); assert.equal(r.txHash, undefined);
  const again = await sendExt(s, wl, p); assert.equal(again.state, 'refused'); assert.match(again.detail, /unresolved/); assert.equal(wl.sendCalls, 1);
  const found = await until(async () => { const x = await reconcile(s); return x.state === 'included' ? x : null; });
  assert.equal(found.txHash, realHash); assert.equal(found.verification.senderIsSubmitter, true); assert.equal(found.verification.calldataCarriesOperation, true); assert.equal(s.ledger.external[0].resolved, 'included'); await executed(s);
});
test('AMBIGUOUS ERROR where NOTHING was sent: reconcile stays ambiguous (never "not sent"); then the SAME signed operation goes through the real bundler (no new signature)', async () => {
  const s = await recovery('ambig-none'); const wl = await mockWallet('ambig-none'); await signAndPrepare(s);
  wl.onSend = async () => { throw new Error('connection to the wallet backend lost'); };
  const p = await prepareExt(s, wl); const r = await sendExt(s, wl, p); assert.equal(r.state, 'ambiguous');
  const rec = await reconcile(s); assert.equal(rec.state, 'ambiguous'); assert.equal(rec.fallback, 'allowed-with-acknowledgement'); assert.equal(rec.requestsBunkerSignature, false); assert.equal(rec.exactRetransmissionClaimed, false); await untouched(s);
  const sig = s.ready.signature; await bundlerSubmit(s);   // the same ReadyOperation, same signature
  const t = await until(async () => { const c = await sub.verifyCompletion({ reader: s.w.reader, op: s.ready, requiredConfirmations: 1 }); return c.status === 'complete' ? c : null; });
  assert.equal(s.ready.signature, sig); assert.equal(t.executionObservedAndKeyStatesVerified, true); assert.deepEqual(s.ledger.disclosures.map((d) => d.method), ['external-wallet-send', 'bundler-send']);
});
test('TRANSACTION REVERTED (real receipt, status 0): the wallet sends the transaction with too little gas; reconcile reports reverted with the verified transaction; the operation is NOT executed and goes through a local gas key with the same signed operation', async () => {
  const s = await recovery('revert'); const wl = await mockWallet('revert'); await signAndPrepare(s);
  wl.onSend = (tx) => wl.realSend({ ...tx, gas: '0x30000' });   // the wallet ignores the requested gas limit
  const p = await prepareExt(s, wl); const r = await sendExt(s, wl, p); assert.equal(r.state, 'submitted');
  const rec = await until(async () => { const x = await reconcile(s); return x.state === 'reverted' ? x : null; });
  assert.equal(rec.verification.receipt.status, 'reverted'); assert.equal(rec.verification.calldataCarriesOperation, true); assert.equal(rec.txHash, r.txHash); assert.equal(rec.fallback, 'allowed'); await untouched(s);
  // fall back to the existing local-key direct path with the SAME ReadyOperation (exact bytes held, no external wallet, no new Bunker signature)
  const eoa = sub.LocalOuterSigner.generate(); await transfer(eoa.address, 10n ** 18n); const lg = new sub.SubmissionLedger(s.ctx.binding, s.ready.userOpHash);
  const d = await sub.submitDirect(s.ready, eoa, rpcClient(RPC), s.w.reader, lg, s.guard, { schedule: plan.SCHEDULE_PRAGUE, authorities: s.authorities }); assert.equal(d.state, 'accepted', J(d)); eoa.dispose();
  await until(async () => (await keyState(s.w.account, s.A.address)) === 2); await executed(s);
});
test('REAL PENDING then a WALLET-MANAGED SPEED-UP (higher fee, same nonce, same calldata, new hash): pending is observed on the real node; the speed-up is found by the UserOperationEvent and reported as included under the new hash', async () => {
  const s = await recovery('speedup'); const wl = await mockWallet('speedup'); await signAndPrepare(s);
  wl.onSend = (tx) => wl.realSend(tx, { maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n });   // tip below the miner's minimum: accepted by the pool, never mined
  const p = await prepareExt(s, wl); const r = await sendExt(s, wl, p); assert.equal(r.state, 'submitted');
  await sleep(2500); const pend = await reconcile(s); assert.equal(pend.state, 'pending', J(pend)); assert.equal(pend.txHash, r.txHash); assert.equal(pend.fallback, 'wait'); assert.equal(pend.verification.calldataCarriesOperation, true); assert.equal(s.ledger.external[0].observedNonce, 0n); await untouched(s);
  // the wallet speeds the transaction up: same nonce and data, fees raised by far more than the 10% a node requires
  const faster = await wl.realSend({ to: ENTRY_POINT, data: p.request.data, value: '0x0', gas: p.request.gas }, { nonce: 0, maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
  assert.notEqual(faster, r.txHash);
  const inc = await until(async () => { const x = await reconcile(s); return x.state === 'included' ? x : null; });
  assert.equal(inc.txHash, faster); assert.equal(inc.replacedHash, true); assert.equal(inc.verification.calldataCarriesOperation, true); assert.equal(inc.verification.senderIsSubmitter, true); assert.equal(s.ledger.external[0].resolved, 'included');
  assert.equal(await pub.getTransaction({ hash: r.txHash }).then(() => 'known', () => 'unknown'), 'unknown', 'the replaced hash is unknown to the node'); await executed(s);
});
test('REAL PENDING then a WALLET CANCELLATION (a zero-value self transaction at the same nonce): reconcile says replaced (nonce consumed by another transaction; none carries the operation), the operation is not executed, and the same signed operation then goes through the bundler', async () => {
  const s = await recovery('cancel'); const wl = await mockWallet('cancel'); await signAndPrepare(s);
  wl.onSend = (tx) => wl.realSend(tx, { maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n });
  const p = await prepareExt(s, wl); const r = await sendExt(s, wl, p); assert.equal(r.state, 'submitted'); await sleep(1500); assert.equal((await reconcile(s)).state, 'pending');
  const cancel = await wl.realSend({ to: wl.address, data: '0x', value: '0x0', gas: '0x5208' }, { nonce: 0, maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
  await pub.waitForTransactionReceipt({ hash: cancel });
  const rec = await reconcile(s); assert.equal(rec.state, 'replaced', J(rec)); assert.equal(rec.fallback, 'allowed'); assert.equal(rec.requestsBunkerSignature, false); assert.equal(s.ledger.external[0].resolved, 'replaced'); await untouched(s);
  await bundlerSubmit(s); await until(async () => (await keyState(s.w.account, s.A.address)) === 2); await executed(s);
});
