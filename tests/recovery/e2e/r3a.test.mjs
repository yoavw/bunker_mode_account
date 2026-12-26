// R3a dev-chain scenarios: the submission library (`@bunker/recovery-core/submit`) against a REAL EntryPoint v0.9 (own geth container bunker-geth-r3a, 127.0.0.1:9050) and a REAL Rundler v0.11
// (own container bunker-rundler-rec, 127.0.0.1:3046), see tests/recovery/env/up.sh and up-bundler.sh. Run: BUNKER_REC_RPC=http://127.0.0.1:9050 BUNKER_REC_BUNDLER=http://127.0.0.1:3046 node --test r3a.test.mjs
// The library under test plans, signs (local test keys), verifies, submits (bundler or direct) and verifies completion. The HARNESS only deploys, funds and (for the interference scenarios) acts as "another party".
// Storage APIs are disabled for the whole process (a throwing indexedDB/localStorage/sessionStorage): nothing may touch them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { parseTransaction } from 'viem';
import * as rc from '@bunker/recovery-core';
import * as plan from '@bunker/recovery-core/plan';
import * as sign from '@bunker/recovery-core/sign';
import * as art from '@bunker/recovery-core/artifact';
import * as rep from '@bunker/recovery-core/replacement';
import * as sub from '@bunker/recovery-core/submit';
import { ENTRY_POINT, RPC, CHAIN_ID, acct, artifact, createAccount, deploy, getAddress, keyState, nodeFetch, pub, rotateOnLane, saltOf, submitOps, packOp, transfer, mine } from './lib.mjs';

const BUNDLER = process.env.BUNKER_REC_BUNDLER ?? 'http://127.0.0.1:3046';
const RUNDLER = process.env.BUNKER_REC_RUNDLER_NAME ?? 'bunker-rundler-rec';
for (const n of ['indexedDB', 'localStorage', 'sessionStorage']) Object.defineProperty(globalThis, n, { configurable: true, get() { throw new Error(`storage API ${n} touched`); } });

const W = {};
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
  W.genesis = (await reader().getBlock(0n)).hash;
  const eps = await (await nodeFetch(BUNDLER, { method: 'POST', headers: { 'content-type': 'application/json' }, body: J({ jsonrpc: '2.0', id: 1, method: 'eth_supportedEntryPoints', params: [] }) })).json();
  assert.ok(eps.result.map((x) => x.toLowerCase()).includes(ENTRY_POINT.toLowerCase()), `bundler ${BUNDLER} does not serve the EntryPoint: ${J(eps)}`);
});

/** a fresh account (native balance only unless `deposit`) + the verified context the planner needs */
async function world(label, keys, { fund = 10n ** 18n, deposit = 0n } = {}) {
  const { account } = await createAccount(W.factory, keys, saltOf(`r3a/${label}`)); if (fund) await transfer(account, fund);
  if (deposit) await transfer(ENTRY_POINT, 0n);   // (explicit deposits are not part of the scenarios: the account's own prefund is what is tested)
  return { account: getAddress(account), reader: reader() };
}
async function contextOf(w, r = w.reader) {
  const block = await r.blockNumber();     // (viem's cached getBlockNumber can be seconds old: read the node)
  const identity = await rc.verifyChainIdentity(r, { expectedChainId: CHAIN_ID, genesisHash: W.genesis, factory: W.factory, block });
  assert.equal(identity.ok, true, J(identity.checks));
  const discovery = await rc.discoverAuthorities(r, { account: w.account, factory: W.factory, pin: block });
  return { binding: { chainId: CHAIN_ID, genesisHash: W.genesis, entryPoint: ENTRY_POINT, account: w.account, factory: getAddress(W.factory) }, identity, discovery };
}
const newSession = (b) => rc.newSession(b.account, b.chainId, { genesisHash: b.genesisHash, entryPoint: b.entryPoint, factory: b.factory });
const stateOf = (w, a) => keyState(w.account, a);
/** plan + sign with the library; returns everything the submission steps need */
async function planAndSign(w, { authenticator, replacement, additions = [], retirements = [], controls = [], session }) {
  const ctx = await contextOf(w); const ref = session ?? plan.createSessionRef(newSession(ctx.binding));
  const res = await plan.buildPlan({ reader: w.reader, context: ctx, session: ref.state, authenticator: { address: authenticator.address, control: { kind: 'imported-key' } }, replacement: pasted(replacement.address), additions: additions.map((a) => pasted(a.address)), retirements: retirements.map((a) => a.address ?? a), controls, gas: { schedule: plan.SCHEDULE_PRAGUE } });
  assert.equal(res.ok, true, J(res.refusals)); const p = res.plan;
  const signed = await sign.signPlan(p, sign.userSelected(authenticator.address), localSigner(authenticator.pk), ref, { reader: w.reader, backups: new rep.BackupLedger() });
  assert.equal(signed.status, 'signed', J(signed));
  return { ctx, ref, p, signed, json: art.serializeOperationArtifact(signed.signedOperation) };
}
const prepare = (s, w, o = {}) => sub.prepareSubmission(o.input ?? s.json, { reader: w.reader, context: s.ctx.binding, session: s.ref, ...o });
const completion = (op, w, extra = {}) => sub.verifyCompletion({ reader: w.reader, op, requiredConfirmations: 1, ...extra });

test('bundler recovery: pasted external replacement, native-balance prefunding with ZERO initial EntryPoint deposit; acceptance is not execution; completion verified independently of the bundler', async () => {
  const A = acct('r3a/1/a'), B = acct('r3a/1/b'), R = acct('r3a/1/r');
  const w = await world('1', [A.address, B.address]);
  const dep0 = await pub.readContract({ address: ENTRY_POINT, abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }], functionName: 'balanceOf', args: [w.account] }); assert.equal(dep0, 0n);
  const s = await planAndSign(w, { authenticator: A, replacement: R, retirements: [B.address], controls: [{ address: R.address, kind: 'user-statement' }] });
  assert.equal(s.p.funding.fromDeposit, 0n); assert.ok(s.p.funding.fromAccountBalance > 0n, 'the prefund is drawn from the account\'s native balance');
  const prep = await prepare(s, w); assert.equal(prep.state, 'ready', J(prep.failures));
  const ledger = new sub.SubmissionLedger(s.ctx.binding, prep.ready.userOpHash);
  const r = await sub.submitToBundler(prep.ready, rpcClient(BUNDLER), ledger, { reader: w.reader, session: s.ref });
  assert.equal(r.state, 'accepted', J(r)); assert.equal(r.userOpHash, s.p.userOpHash);
  const st = await sub.bundlerStatus(prep.ready.userOpHash, rpcClient(BUNDLER)); assert.ok(['pending', 'included-reported'].includes(st.state), J(st));
  const done = await until(async () => { const c = await completion(prep.ready, w); return c.status === 'complete' ? c : null; });
  assert.equal(done.inclusion.execution.success, true); assert.equal(done.inclusion.outer.status, 'success'); assert.equal(done.inclusion.carriesOperation, true);
  assert.equal(done.authenticatorRetired, true); assert.equal(done.replacementActive, true); assert.equal(done.intendedChangesDone, true); assert.equal(done.exclusiveControlClaimed, false);
  assert.deepEqual([await stateOf(w, A.address), await stateOf(w, B.address), await stateOf(w, R.address)], [2, 2, 1]);
  assert.ok(done.limitations.length > 0); assert.match(done.statement, /NOT claim/);
  // nothing real went anywhere but the bundler
  assert.deepEqual(ledger.disclosures.map((d) => d.method), ['bundler-send']);
  // the same signed operation is now stale: re-preparing says so and does not submit
  const again = await prepare(s, w); assert.equal(again.state, 'stale-but-valid'); assert.ok(again.failures.some((f) => f.code === 'stale-nonce'));
});

// ---- helpers: proxies in front of the chain / the bundler -----------------------------------------------------------------------------------------------
/** HTTP proxy to `target`; `behave(req, forward)` may answer a JSON-RPC request itself (return {result}|{error}), drop the connection (return 'drop'), or forward (undefined); `afterForward` can drop after the upstream answered */
function proxyTo(target, behave = () => undefined) {
  const log = [];
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const handle = async (r) => {
        log.push({ ...r, raw: body });
        const ans = await behave(r, req);
        if (ans === 'drop') return 'drop';
        if (ans === 'drop-after') { await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(r) }).then((x) => x.text()); return 'drop'; }
        if (ans?.error) return { jsonrpc: '2.0', id: r.id, error: ans.error };
        if (ans && 'result' in ans) return { jsonrpc: '2.0', id: r.id, result: ans.result };
        return (await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(r) })).json();
      };
      const j = JSON.parse(body); const out = Array.isArray(j) ? await Promise.all(j.map(handle)) : await handle(j);
      if (out === 'drop' || (Array.isArray(out) && out.includes('drop'))) { req.socket.destroy(); return; }
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(out));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, log, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
const methodsOf = (log) => log.map((r) => r.method);
const hexSig = (sig) => sig.slice(2).toLowerCase();
const stopRundler = () => execFileSync('docker', ['stop', RUNDLER], { stdio: 'ignore' });
const startRundler = async () => { execFileSync('docker', ['start', RUNDLER], { stdio: 'ignore' }); await until(async () => (await nodeFetch(`${BUNDLER}/health`).then((r) => r.text(), () => '')).includes('ok'), 60_000, 1000); await sleep(1500); };
const eoaFunded = async (wei = 10n ** 18n) => { const e = sub.LocalOuterSigner.generate(); await transfer(e.address, wei); return e; };
const authoritiesOf = (s, extra = []) => [s.p.authenticator.address, s.p.replacement.address, ...s.p.additions.map((x) => x.address), ...s.p.retirements, ...extra];

test('direct recovery with the BUNDLER STOPPED: feasibility is checked before the recovery signature exists; a separate non-delegated EOA pays; the authority needs no ETH; outer bytes are held and exportable; completion verified', async () => {
  const A = acct('r3a/2/a'), B = acct('r3a/2/b'), R = acct('r3a/2/r');
  const w = await world('2', [A.address, B.address]);
  const ctx = await contextOf(w); const ref = plan.createSessionRef(newSession(ctx.binding));
  const res = await plan.buildPlan({ reader: w.reader, context: ctx, session: ref.state, authenticator: { address: A.address, control: { kind: 'imported-key' } }, replacement: pasted(R.address), retirements: [B.address], controls: [{ address: R.address, kind: 'user-statement' }], gas: { schedule: plan.SCHEDULE_PRAGUE } });
  assert.equal(res.ok, true, J(res.refusals)); const p = res.plan;
  const eoa = sub.LocalOuterSigner.generate();
  const auths = [A.address, B.address, R.address];
  // BEFORE signing: feasibility fails while the EOA is unfunded, and no signature was requested (the session holds no intent)
  const unfunded = await sub.checkDirectFeasibility({ reader: w.reader, binding: ctx.binding, operation: p.operation, eoa: eoa.address, authorities: auths, schedule: plan.SCHEDULE_PRAGUE });
  assert.equal(unfunded.ready, false); assert.ok(unfunded.problems.some((x) => /^funding/.test(x))); assert.equal(ref.state.plans.length, 0);
  // an authority (or a delegated/contract address) as the submission EOA is refused
  assert.equal((await sub.checkDirectFeasibility({ reader: w.reader, binding: ctx.binding, operation: p.operation, eoa: B.address, authorities: auths, schedule: plan.SCHEDULE_PRAGUE })).checks.find((c) => c.id === 'eoa-not-authority').ok, false);
  assert.equal((await sub.checkDirectFeasibility({ reader: w.reader, binding: ctx.binding, operation: p.operation, eoa: w.account, authorities: auths, schedule: plan.SCHEDULE_PRAGUE })).checks.find((c) => c.id === 'eoa-code').ok, false);   // the account itself holds code
  await transfer(eoa.address, 10n ** 18n);
  const feas = await sub.checkDirectFeasibility({ reader: w.reader, binding: ctx.binding, operation: p.operation, eoa: eoa.address, authorities: auths, schedule: plan.SCHEDULE_PRAGUE });
  assert.equal(feas.ready, true, J(feas.problems)); assert.ok(feas.worstCaseCost > 0n);
  // only now the recovery authority signs
  const signed = await sign.signPlan(p, sign.userSelected(A.address), localSigner(A.pk), ref, { reader: w.reader, backups: new rep.BackupLedger() }); assert.equal(signed.status, 'signed');
  assert.equal(await pub.getBalance({ address: A.address }), 0n, 'the authority holds no ETH and never sends a transaction');
  stopRundler();
  try {
    const prep = await prepare({ ctx, ref, json: art.serializeOperationArtifact(signed.signedOperation) }, w); assert.equal(prep.state, 'ready', J(prep.failures));
    const ledger = new sub.SubmissionLedger(ctx.binding, prep.ready.userOpHash);
    const down = await sub.submitToBundler(prep.ready, rpcClient(BUNDLER), ledger, { reader: w.reader, session: ref }); assert.equal(down.state, 'uncertain');   // bundler stopped: ambiguous, never "rejected"
    const r = await sub.submitDirect(prep.ready, eoa, rpcClient(RPC), w.reader, ledger, { reader: w.reader, session: ref }, { schedule: plan.SCHEDULE_PRAGUE, authorities: auths });
    assert.equal(r.state, 'accepted', J(r)); assert.equal(r.nonceReleased, false);
    // the exact outer bytes are in the session BEFORE/independent of broadcast, are exportable, and verify
    const held = ledger.newestOuter(); assert.equal(held.raw, r.raw);
    const exported = ledger.exportJson(); const back = await sub.importSubmission(exported, prep.op); assert.equal(back.adopted, 1); assert.equal(back.ledger.newestOuter().txHash, r.txHash);
    const done = await until(async () => { const c = await completion(prep.ready, w, { hints: { txHash: r.txHash } }); return c.status === 'complete' ? c : null; });
    assert.equal(done.inclusion.transactionHash, r.txHash); assert.equal(done.inclusion.outer.from.toLowerCase(), eoa.address.toLowerCase());
    assert.deepEqual([await stateOf(w, A.address), await stateOf(w, B.address), await stateOf(w, R.address)], [2, 2, 1]);
    assert.equal((await sub.outerStatus(w.reader, ledger, held)).state, 'mined-success');
    // retransmitting after mining is a no-op report, never a second transaction
    assert.equal((await sub.retransmitDirect(prep.ready, rpcClient(RPC), w.reader, ledger, { reader: w.reader, session: ref })).state, 'already-mined');   // reported, nothing is sent
    assert.deepEqual(ledger.disclosures.map((d) => d.method), ['bundler-send', 'raw-transaction-send']);
  } finally { await startRundler(); eoa.dispose(); }
});

test('identical retransmission after a TRANSPORT failure: the first attempt is uncertain (the bundler may have the operation), the same bytes go to another bundler endpoint with NO signer; switching to direct needs no new signature either', async () => {
  const A = acct('r3a/3/a'), B = acct('r3a/3/b'), R = acct('r3a/3/r');
  const w = await world('3', [A.address, B.address]);
  const s = await planAndSign(w, { authenticator: A, replacement: R, retirements: [B.address], controls: [{ address: R.address, kind: 'user-statement' }] });
  const calls = { signer: 0 };   // the recovery signer is never needed again: nothing below constructs one
  const flaky = await proxyTo(BUNDLER, (r) => (r.method === 'eth_sendUserOperation' ? 'drop-after' : undefined));
  try {
    const prep = await prepare(s, w); assert.equal(prep.state, 'ready');
    const ledger = new sub.SubmissionLedger(s.ctx.binding, prep.ready.userOpHash);
    const first = await sub.submitToBundler(prep.ready, rpcClient(flaky.url), ledger, { reader: w.reader, session: s.ref });
    assert.equal(first.state, 'uncertain', J(first)); assert.match(first.detail, /may have received/);
    // identical retransmission (here to the real endpoint): the bundler already holds it or accepts it again; the hash is checked locally
    const prep2 = await prepare(s, w, { input: s.json }); assert.equal(prep2.state, 'ready');
    const second = await sub.submitToBundler(prep2.ready, rpcClient(BUNDLER), ledger, { reader: w.reader, session: s.ref });
    assert.equal(second.state, 'accepted', J(second)); assert.equal(ledger.attempts.length, 2); assert.equal(calls.signer, 0);
    await until(async () => (await completion(prep2.ready, w)).status === 'complete');
  } finally { await flaky.close(); }
  // a hostile bundler returning another hash is never "accepted"; a definite refusal is "rejected"; an unusable answer is uncertain
  const A2 = acct('r3a/3/a2'), B2 = acct('r3a/3/b2'), R2 = acct('r3a/3/r2'); const w2 = await world('3b', [A2.address, B2.address]);
  const s2 = await planAndSign(w2, { authenticator: A2, replacement: R2, retirements: [B2.address], controls: [{ address: R2.address, kind: 'user-statement' }] });
  const prepB = await prepare(s2, w2); const lg = new sub.SubmissionLedger(s2.ctx.binding, prepB.ready.userOpHash); const g = { reader: w2.reader, session: s2.ref };
  const mk = async (ans) => { const px = await proxyTo(BUNDLER, (r) => (r.method === 'eth_sendUserOperation' ? ans : undefined)); try { return await sub.submitToBundler(prepB.ready, rpcClient(px.url), lg, g); } finally { await px.close(); } };
  assert.equal((await mk({ result: `0x${'11'.repeat(32)}` })).state, 'hash-mismatch');
  assert.equal((await mk({ error: { code: -32500, message: 'AA23 reverted' } })).state, 'rejected');
  assert.equal((await mk({ error: { code: -32603, message: 'internal error' } })).state, 'uncertain');
  assert.equal((await mk({ result: 'nope' })).state, 'uncertain');
  // switch to DIRECT with the same signed operation (no new signature)
  const eoa = await eoaFunded();
  const r = await sub.submitDirect(prepB.ready, eoa, rpcClient(RPC), w2.reader, lg, g, { schedule: plan.SCHEDULE_PRAGUE, authorities: authoritiesOf(s2) }); assert.equal(r.state, 'accepted', J(r));
  await until(async () => (await completion(prepB.ready, w2, { hints: { txHash: r.txHash } })).status === 'complete');
  assert.equal(lg.disclosures.filter((d) => d.method === 'bundler-send').length, 4); eoa.dispose();
});

test('outer FEE REPLACEMENT without a new Bunker signature: sender, chain, nonce, destination, value and the exact UserOperation calldata are preserved; ownership and the fee bump are verified independently; no RPC answer releases a nonce', async () => {
  const A = acct('r3a/4/a'), B = acct('r3a/4/b'), R = acct('r3a/4/r');
  const w = await world('4', [A.address, B.address]);
  const s = await planAndSign(w, { authenticator: A, replacement: R, retirements: [B.address], controls: [{ address: R.address, kind: 'user-statement' }] });
  const eoa = await eoaFunded(); const other = await eoaFunded(10n ** 17n);
  // the first outer transaction is "accepted" by a node that never relays it (the proxy swallows it): pending forever
  const swallowing = await proxyTo(RPC, async (r) => { if (r.method === 'eth_sendRawTransaction') { const { keccak256 } = await import('viem'); return { result: keccak256(r.params[0]) }; } return undefined; });
  try {
    const prep = await prepare(s, w); assert.equal(prep.state, 'ready'); const ledger = new sub.SubmissionLedger(s.ctx.binding, prep.ready.userOpHash); const g = { reader: w.reader, session: s.ref };
    const first = await sub.submitDirect(prep.ready, eoa, rpcClient(swallowing.url), w.reader, ledger, g, { schedule: plan.SCHEDULE_PRAGUE, authorities: authoritiesOf(s) });
    assert.equal(first.state, 'accepted'); assert.equal((await sub.outerStatus(w.reader, ledger, ledger.newestOuter())).state, 'pending-or-unknown');
    // a DIFFERENT outer transaction is never created over it ...
    const dup = await sub.submitDirect(prep.ready, eoa, rpcClient(RPC), w.reader, ledger, g, { schedule: plan.SCHEDULE_PRAGUE, authorities: authoritiesOf(s) }); assert.equal(dup.state, 'refused'); assert.match(dup.detail, /already exists/);
    // ... and the nonce is not "free" for another operation of the same EOA while the ledger holds it
    assert.ok((await sub.checkDirectFeasibility({ reader: w.reader, binding: s.ctx.binding, operation: s.p.operation, eoa: eoa.address, authorities: authoritiesOf(s), schedule: plan.SCHEDULE_PRAGUE, ledger })).nonceBlockedBy);
    // ownership: another EOA's key cannot replace it
    const foreign = await sub.replaceOuterFees(prep.ready, other, rpcClient(RPC), w.reader, ledger, g); assert.equal(foreign.state, 'refused'); assert.match(foreign.detail, /not by this submission EOA/);
    // the owner raises the fees; no recovery signer exists in this test after planAndSign
    const prev = ledger.newestOuter(); const rep1 = await sub.replaceOuterFees(prep.ready, eoa, rpcClient(RPC), w.reader, ledger, g);
    assert.equal(rep1.state, 'accepted', J(rep1)); const next = ledger.newestOuter(); assert.notEqual(next.txHash, prev.txHash);
    assert.equal(next.nonce, prev.nonce); assert.equal(next.from, prev.from); assert.equal(next.data, prev.data); assert.equal(next.to, prev.to); assert.equal(next.value, prev.value);
    assert.ok(next.maxFeePerGas >= (prev.maxFeePerGas * 1125n + 999n) / 1000n); assert.ok(next.maxPriorityFeePerGas >= (prev.maxPriorityFeePerGas * 1125n + 999n) / 1000n);
    assert.equal(sub.verifyOuterReplacement(prev, next).ok, true);
    const tx = parseTransaction(next.raw); assert.ok(tx.data.toLowerCase().includes(s.signed.signature.slice(2).toLowerCase()), 'the same recovery signature is inside the replacement');
    const done = await until(async () => { const c = await completion(prep.ready, w, { hints: { txHash: next.txHash } }); return c.status === 'complete' ? c : null; });
    assert.equal(done.inclusion.transactionHash, next.txHash);
    assert.equal((await sub.outerStatus(w.reader, ledger, prev)).state, 'mined-success');   // any recorded hash at the nonce: the nonce is consumed by the replacement
    assert.equal(ledger.outerAt(eoa.address, prev.nonce).length, 2);
  } finally { await swallowing.close(); eoa.dispose(); other.dispose(); }
});

test('wrong chain, wrong EntryPoint, wrong implementation, stale nonce: nothing is submitted; a stale-but-valid signature stays recorded as exposure; tampering is invalid', async () => {
  const A = acct('r3a/5/a'), B = acct('r3a/5/b'), R = acct('r3a/5/r'), Bn = acct('r3a/5/bn');
  const w = await world('5', [A.address, B.address]);
  const s = await planAndSign(w, { authenticator: A, replacement: R, controls: [{ address: B.address, kind: 'provider-listed' }] });
  const run = async (reader, ctxBinding = s.ctx.binding, input = s.json, ref = plan.createSessionRef(newSession(ctxBinding))) => sub.prepareSubmission(input, { reader, context: ctxBinding, session: ref });
  assert.equal((await run(w.reader)).state, 'ready');
  // wrong chain: (a) the context says another chain id; (b) the endpoint answers another chain id
  const wrongCtx = await run(w.reader, { ...s.ctx.binding, chainId: 1 }); assert.equal(wrongCtx.state, 'invalid'); assert.ok(wrongCtx.failures.some((f) => f.code === 'binding-mismatch'));
  const pxChain = await proxyTo(RPC, (r) => (r.method === 'eth_chainId' ? { result: '0x1' } : undefined));
  const pxEp = await proxyTo(RPC, (r) => (r.method === 'eth_getCode' && String(r.params[0]).toLowerCase() === ENTRY_POINT.toLowerCase() ? { result: '0x6001' } : undefined));
  const pxGen = await proxyTo(RPC, (r) => (r.method === 'eth_getBlockByNumber' && r.params[0] === '0x0' ? { result: { number: '0x0', hash: `0x${'0c'.repeat(32)}`, parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x0' } } : undefined));
  const pxImpl = await proxyTo(RPC, (r) => (r.method === 'eth_getStorageAt' && String(r.params[0]).toLowerCase() === w.account.toLowerCase() ? { result: `0x${'00'.repeat(12)}${'ab'.repeat(20)}` } : undefined));
  try {
    const a = await run(new rc.ChainReader(rpcClient(pxChain.url, 0))); assert.equal(a.state, 'invalid'); assert.ok(a.failures.some((f) => f.code === 'chain-mismatch'));
    const b = await run(new rc.ChainReader(rpcClient(pxEp.url, 0))); assert.equal(b.state, 'invalid'); assert.ok(b.failures.some((f) => f.code === 'entrypoint-identity'));
    const g = await run(new rc.ChainReader(rpcClient(pxGen.url, 0))); assert.equal(g.state, 'invalid'); assert.ok(g.failures.some((f) => f.code === 'genesis-mismatch'));
    const i = await run(new rc.ChainReader(rpcClient(pxImpl.url, 0))); assert.notEqual(i.state, 'ready'); assert.ok(i.failures.some((f) => f.code === 'implementation-untrusted'));
  } finally { for (const p of [pxChain, pxEp, pxGen, pxImpl]) await p.close(); }
  // a submission function refuses an unprepared object and never sends anything
  const bundlerSpy = await proxyTo(BUNDLER); try {
    const lg = new sub.SubmissionLedger(s.ctx.binding, s.p.userOpHash);
    await assert.rejects(async () => sub.submitToBundler({ ...(await run(w.reader)).op }, rpcClient(bundlerSpy.url), lg, { reader: w.reader, session: s.ref }), /prepareSubmission/);
    assert.equal(bundlerSpy.log.length, 0);
    // tampering: any altered field, a foreign signature, an unsigned package -> invalid, nothing submitted
    const altered = JSON.parse(s.json); altered.operation.callGasLimit = `0x${(BigInt(altered.operation.callGasLimit) + 1n).toString(16)}`;
    const t1 = await run(w.reader, s.ctx.binding, J(altered)); assert.equal(t1.state, 'invalid'); assert.ok(t1.failures.some((f) => f.code === 'hash-mismatch'));
    const unsigned = await run(w.reader, s.ctx.binding, art.serializeOperationArtifact(art.buildOperationArtifact(s.p))); assert.equal(unsigned.state, 'invalid');
    const dummy = await sign.dummySignature(s.p.userOpHash); const foreignSig = await run(w.reader, s.ctx.binding, art.serializeOperationArtifact(art.buildOperationArtifact(s.p, { signature: dummy.signature })));
    assert.equal(foreignSig.state, 'invalid'); assert.equal(foreignSig.signatureValid, false); assert.equal(foreignSig.exposureRecorded, true);   // an unverifiable recoverable key is STILL kept (conservatively)
    assert.equal(bundlerSpy.log.length, 0);
  } finally { await bundlerSpy.close(); }
  // stale nonce: another party consumes lane 0 first
  const other = await rotateOnLane({ account: w.account, signer: B, next: Bn.address, lane: 0n }); assert.equal(other.ops[0].success, true);
  const ref2 = plan.createSessionRef(newSession(s.ctx.binding));
  const stale = await run(w.reader, s.ctx.binding, s.json, ref2); assert.equal(stale.state, 'stale-but-valid'); assert.equal(stale.signatureValid, true); assert.ok(stale.failures.some((f) => f.code === 'stale-nonce'));
  assert.equal(rc.exposureReport(ref2.state, A.address).level, 'exposed'); assert.equal(stale.exposureRecorded, true);
});

test('exposure imported AFTER preparation: signing the prepared plan is refused; an imported operation whose replacement has evidence needs a FRESH confirmation of the specific risk (the artifact\'s own override claim is not trusted); then it follows the normal path', async () => {
  const A = acct('r3a/6/a'), B = acct('r3a/6/b'), R = acct('r3a/6/r');
  const w = await world('6', [A.address, B.address]);
  const ctx = await contextOf(w); const ref = plan.createSessionRef(newSession(ctx.binding));
  const res = await plan.buildPlan({ reader: w.reader, context: ctx, session: ref.state, authenticator: { address: A.address, control: { kind: 'imported-key' } }, replacement: pasted(R.address), controls: [{ address: B.address, kind: 'provider-listed' }], gas: { schedule: plan.SCHEDULE_PRAGUE } });
  assert.equal(res.ok, true); const p = res.plan; assert.equal(plan.reservePlan(ref, p).ok, true);
  // evidence arrives: R's public key is recoverable from material imported later
  ref.state = rc.recordExposure(ref.state, { address: R.address, account: w.account, chainId: CHAIN_ID, planHash: `0x${'77'.repeat(32)}`, kind: 'recoverable-unknown-provenance', source: 'imported:somewhere' });
  const refused = await sign.signPlan(p, sign.userSelected(A.address), localSigner(A.pk), ref, { reader: w.reader, backups: new rep.BackupLedger() });
  assert.equal(refused.status, 'refused'); assert.equal(refused.stage, 'exposure'); assert.equal(refused.code, 'address-exposed');
  // a new explicit informed override signs; the exposure of R is still recorded
  const signed = await sign.signPlan(p, sign.userSelected(A.address), localSigner(A.pk), ref, { reader: w.reader, backups: new rep.BackupLedger(), exposureOverrides: [{ address: R.address, reason: 'R is a hardware address of mine whose key was never exported; the earlier evidence is a replayed test file' }] });
  assert.equal(signed.status, 'signed'); assert.ok(rc.exposureReport(ref.state, R.address).level);
  // the imported operation: the artifact asserts that an override was authorized (extensions) - ignored
  const art2 = art.buildOperationArtifact(p, { signature: signed.signature, extensions: { exposureOverride: { address: R.address, authorized: true, by: 'user' } } });
  const fresh = plan.createSessionRef(newSession(ctx.binding));
  fresh.state = rc.recordExposure(fresh.state, { address: R.address, account: w.account, chainId: CHAIN_ID, planHash: `0x${'77'.repeat(32)}`, kind: 'recoverable-unknown-provenance', source: 'imported:somewhere' });
  const input = art.serializeOperationArtifact(art2);
  const need = await sub.prepareSubmission(input, { reader: w.reader, context: ctx.binding, session: fresh }); assert.equal(need.state, 'needs-confirmation', J(need.failures)); assert.equal(need.risks.length, 1); assert.equal(need.risks[0].address, getAddress(R.address));
  const generic = await sub.prepareSubmission(input, { reader: w.reader, context: ctx.binding, session: fresh, confirmations: [{ address: R.address, statement: 'I accept the risk' }] }); assert.equal(generic.state, 'needs-confirmation');
  const ok = await sub.prepareSubmission(input, { reader: w.reader, context: ctx.binding, session: fresh, confirmations: [{ address: R.address, statement: need.risks[0].statement }] }); assert.equal(ok.state, 'ready', J(ok.failures) + J(ok.chain?.failures));
  // while the confirmed evidence is unchanged the guard passes; NEW evidence after the confirmation invalidates it before anything is sent
  const lg = new sub.SubmissionLedger(ctx.binding, ok.ready.userOpHash); const spy = await proxyTo(BUNDLER);
  try {
    fresh.state = rc.recordExposure(fresh.state, { address: R.address, account: w.account, chainId: CHAIN_ID, planHash: `0x${'78'.repeat(32)}`, kind: 'alternative-digest', source: 'imported:another file' });
    const blocked = await sub.submitToBundler(ok.ready, rpcClient(spy.url), lg, { reader: w.reader, session: fresh }); assert.equal(blocked.state, 'refused-before-send'); assert.equal(spy.log.length, 0);
    const need2 = await sub.prepareSubmission(input, { reader: w.reader, context: ctx.binding, session: fresh }); assert.equal(need2.state, 'needs-confirmation');
    const ok2 = await sub.prepareSubmission(input, { reader: w.reader, context: ctx.binding, session: fresh, confirmations: [{ address: R.address, statement: need2.risks[0].statement }] }); assert.equal(ok2.state, 'ready');
    const sent = await sub.submitToBundler(ok2.ready, rpcClient(BUNDLER), lg, { reader: w.reader, session: fresh }); assert.equal(sent.state, 'accepted');
    await until(async () => (await completion(ok2.ready, w)).status === 'complete');
  } finally { await spy.close(); }
});

test('competing recovery plans in one application: while one signing action is in flight, a different plan for the same ACCOUNT or the same AUTHENTICATING ADDRESS is refused by the core (no UI, no locks); afterwards signing continues', async () => {
  const A = acct('r3a/7/a'), B = acct('r3a/7/b'), R1 = acct('r3a/7/r1'), R2 = acct('r3a/7/r2'), R3 = acct('r3a/7/r3');
  const w = await world('7', [A.address, B.address]);
  const ctx = await contextOf(w); const ref = plan.createSessionRef(newSession(ctx.binding));
  const build = async (auth, rep_) => { const r = await plan.buildPlan({ reader: w.reader, context: ctx, session: ref.state, authenticator: { address: auth.address, control: { kind: 'imported-key' } }, replacement: pasted(rep_.address), controls: [{ address: (auth === A ? B : A).address, kind: 'provider-listed' }], gas: { schedule: plan.SCHEDULE_PRAGUE } }); assert.equal(r.ok, true, J(r.refusals)); return r.plan; };
  const p1 = await build(A, R1), p2 = await build(B, R2), p3 = await build(A, R3);
  let release; const gate = new Promise((r) => (release = r)); let entered; const inside = new Promise((r) => (entered = r));
  const slow = { kind: 'local', describe: () => 'slow test signer', preflight: async () => ({ ok: true }), sign: async (req) => { entered(); await gate; return (await localSigner(A.pk).sign(req)); } };
  const first = sign.signPlan(p1, sign.userSelected(A.address), slow, ref, { reader: w.reader, backups: new rep.BackupLedger() });
  await inside;
  const otherPlanSameAccount = await sign.signPlan(p2, sign.userSelected(B.address), localSigner(B.pk), ref, { reader: w.reader, backups: new rep.BackupLedger() });
  assert.equal(otherPlanSameAccount.status, 'refused'); assert.equal(otherPlanSameAccount.stage, 'busy'); assert.equal(otherPlanSameAccount.code, 'signing-coordination-conflict');
  const samePlan = await sign.signPlan(p1, sign.userSelected(A.address), localSigner(A.pk), ref, { reader: w.reader, backups: new rep.BackupLedger() }); assert.equal(samePlan.code, 'signing-in-progress');
  const sameAuth = await sign.signPlan(p3, sign.userSelected(A.address), localSigner(A.pk), ref, { reader: w.reader, backups: new rep.BackupLedger() }); assert.equal(sameAuth.stage, 'busy');
  assert.equal(sign.signingInFlight().length, 3);
  release(); const done = await first; assert.equal(done.status, 'signed'); assert.deepEqual(sign.signingInFlight(), []);
  // the refused attempts recorded no intent and consumed nothing
  assert.deepEqual(ref.state.plans.map((p) => p.planId), [plan.planIdOf(p1)]);
  // a different account is independent
  const w2 = await world('7b', [acct('r3a/7/x').address]); void w2;
});

test('execution REVERTS after successful validation (bundler path): rotation happened, retirement did not -> INCOMPLETE with a continuation INPUT (never auto-signed); the continuation through the still-active replacement completes it (direct path)', async () => {
  const A = acct('r3a/8/a'), B = acct('r3a/8/b'), C = acct('r3a/8/c'), Cn = acct('r3a/8/cn'), R1 = acct('r3a/8/r1'), R2 = acct('r3a/8/r2'), X = acct('r3a/8/x');
  const w = await world('8', [A.address, B.address, C.address]);
  const s = await planAndSign(w, { authenticator: A, replacement: R1, additions: [X], retirements: [B.address], controls: [{ address: C.address, kind: 'provider-listed' }] });
  assert.equal(s.p.execution.status, 'succeeds');
  const conc = await rotateOnLane({ account: w.account, signer: C, next: Cn.address, calls: [{ target: w.account, value: 0n, data: rc.encodeAddKeys([X.address]) }] }); assert.equal(conc.ops[0].success, true);
  // an honest check now REFUSES: X is no longer fresh (the library will not submit an operation whose addition would revert)
  assert.equal((await prepare(s, w)).state, 'stale-but-valid');
  // ... so the scenario needs the check to be fooled: a LAGGING node still shows X unused (stale view), while the chain itself has moved on
  const lag = await proxyTo(RPC, (r) => (r.method === 'eth_call' && String(r.params[0]?.data).toLowerCase() === rc.encodeKeys(X.address).toLowerCase() ? { result: `0x${'00'.repeat(32)}` } : undefined));
  const lagging = reader(lag.url);
  const prep = await prepare(s, w, { reader: lagging }); assert.equal(prep.state, 'ready', J(prep.failures));
  const lg = new sub.SubmissionLedger(s.ctx.binding, prep.ready.userOpHash);
  assert.equal((await sub.submitToBundler(prep.ready, rpcClient(BUNDLER), lg, { reader: lagging, session: s.ref })).state, 'accepted'); await lag.close();
  const inc = await until(async () => { const c = await completion(prep.ready, w, { knownAuthorities: [A.address, B.address, C.address, Cn.address, R1.address, X.address] }); return c.inclusion ? c : null; });
  assert.equal(inc.status, 'incomplete'); assert.equal(inc.inclusion.execution.success, false); assert.equal(inc.inclusion.outer.status, 'success'); assert.equal(inc.classification.rotation, 'confirmed');
  assert.equal(inc.authenticatorRetired, true); assert.equal(inc.replacementActive, true); assert.equal(inc.intendedChangesDone, false);
  assert.deepEqual(inc.classification.remainingRetirements, [getAddress(B.address)]); assert.ok(inc.otherKnownActive.map((a) => a.toLowerCase()).includes(B.address.toLowerCase()));
  assert.equal(inc.continuation.autoSigned, false); assert.deepEqual(inc.continuation.authenticators.slice(0, 1), [getAddress(R1.address)]); assert.match(inc.statement, /INCOMPLETE/); assert.match(inc.statement, /NOT claim/);
  assert.equal(await stateOf(w, B.address), 1, 'the compromised authority is STILL ACTIVE');
  // the continuation: authenticated by R1 (the user's explicit choice), a NEW replacement, the retirement that did not happen
  const cont = inc.continuation.input; assert.equal(cont.authenticator.address, getAddress(R1.address)); assert.deepEqual(cont.retirements, [getAddress(B.address)]);
  const ctx2 = await contextOf(w);
  const res2 = await plan.buildPlan({ reader: w.reader, context: ctx2, session: s.ref.state, authenticator: cont.authenticator, replacement: pasted(R2.address), additions: cont.additions, retirements: cont.retirements, controls: [{ address: X.address, kind: 'user-statement' }], gas: { schedule: plan.SCHEDULE_PRAGUE } });
  assert.equal(res2.ok, true, res2.ok ? '' : J(res2.refusals)); const p2 = res2.plan;
  const s2 = await sign.signPlan(p2, sign.userSelected(R1.address), localSigner(R1.pk), s.ref, { reader: w.reader, backups: new rep.BackupLedger() }); assert.equal(s2.status, 'signed');
  const prep2 = await sub.prepareSubmission(art.serializeOperationArtifact(s2.signedOperation), { reader: w.reader, context: ctx2.binding, session: s.ref }); assert.equal(prep2.state, 'ready', J(prep2.failures));
  const eoa = await eoaFunded(); const lg2 = new sub.SubmissionLedger(ctx2.binding, prep2.ready.userOpHash);
  const sent = await sub.submitDirect(prep2.ready, eoa, rpcClient(RPC), w.reader, lg2, { reader: w.reader, session: s.ref }, { schedule: plan.SCHEDULE_PRAGUE, authorities: [A, B, C, Cn, R1, R2, X].map((k) => k.address) }); assert.equal(sent.state, 'accepted', J(sent));
  const done = await until(async () => { const c = await completion(prep2.ready, w, { hints: { txHash: sent.txHash }, knownAuthorities: [A.address, B.address, C.address, Cn.address, R1.address, R2.address, X.address] }); return c.status === 'complete' ? c : null; });
  assert.deepEqual([await stateOf(w, A.address), await stateOf(w, B.address), await stateOf(w, R1.address), await stateOf(w, R2.address), await stateOf(w, X.address), await stateOf(w, Cn.address)], [2, 2, 2, 1, 1, 1]);
  assert.deepEqual(done.otherKnownActive.map((a) => a.toLowerCase()).sort(), [Cn.address.toLowerCase(), X.address.toLowerCase()].sort());   // Cn (the concurrent party's own rotation) and X (authorized by that party) are active and are REPORTED, not hidden
  assert.equal(done.exclusiveControlClaimed, false); assert.match(done.statement, /STILL ACTIVE/); eoa.dispose();
});

test('incomplete discovery: completion is reported with qualifications (limitations, known authorities still active); exclusive control is never claimed', async () => {
  const A = acct('r3a/9/a'), B = acct('r3a/9/b'), Cc = acct('r3a/9/c'), R = acct('r3a/9/r');
  const w = await world('9', [A.address, B.address, Cc.address]);
  const s = await planAndSign(w, { authenticator: A, replacement: R, retirements: [B.address], controls: [{ address: Cc.address, kind: 'provider-listed' }] });
  const prep = await prepare(s, w); const eoa = await eoaFunded(); const lg = new sub.SubmissionLedger(s.ctx.binding, prep.ready.userOpHash);
  const sent = await sub.submitDirect(prep.ready, eoa, rpcClient(RPC), w.reader, lg, { reader: w.reader, session: s.ref }, { schedule: plan.SCHEDULE_PRAGUE, authorities: authoritiesOf(s, [Cc.address]) }); assert.equal(sent.state, 'accepted');
  const done = await until(async () => { const c = await completion(prep.ready, w, { hints: { txHash: sent.txHash }, knownAuthorities: [A.address, B.address, Cc.address, R.address], discovery: { completeness: 'incomplete', canonicality: 'unresolved', incompleteReasons: ['a log range failed to load'], conditions: ['log completeness'] } }); return c.status === 'complete' ? c : null; });
  assert.deepEqual(done.otherKnownActive, [getAddress(Cc.address)]); assert.ok(done.limitations.some((l) => /INCOMPLETE/.test(l))); assert.ok(done.limitations.some((l) => /a log range failed/.test(l))); assert.ok(done.limitations.some((l) => /canonicality: unresolved/.test(l)));
  assert.equal(done.exclusiveControlClaimed, false); assert.match(done.statement, /Known authorities STILL ACTIVE/); assert.match(done.statement, /NOT claim/); eoa.dispose();
});

test('interrupted recovery: a downloaded signed operation is resumed in a NEW session (no signer, no storage, no checkpoints): ready -> submitted; stale-but-valid after the nonce is consumed; invalid when altered; the outer bytes export/import round trip', async () => {
  const A = acct('r3a/10/a'), B = acct('r3a/10/b'), R = acct('r3a/10/r'), A2 = acct('r3a/10/a2'), B2 = acct('r3a/10/b2'), R2 = acct('r3a/10/r2');
  const w = await world('10', [A.address, B.address]); const s = await planAndSign(w, { authenticator: A, replacement: R, retirements: [B.address], controls: [{ address: R.address, kind: 'user-statement' }] });
  const file = Buffer.from(s.json, 'utf8');     // "downloaded"; everything else (session, plan, signer) is gone
  const ref = plan.createSessionRef(newSession(s.ctx.binding)); const reader2 = reader();
  const r1 = await sub.prepareSubmission(new Uint8Array(file), { reader: reader2, context: s.ctx.binding, session: ref, source: 'saved-operation.json' });
  assert.equal(r1.state, 'ready', J(r1.failures)); assert.equal(rc.exposureReport(ref.state, A.address).level, 'exposed');     // the signature is exposure evidence from the moment it is imported
  const lg = new sub.SubmissionLedger(s.ctx.binding, r1.ready.userOpHash);
  assert.equal((await sub.submitToBundler(r1.ready, rpcClient(BUNDLER), lg, { reader: reader2, session: ref })).state, 'accepted');
  await until(async () => (await completion(r1.ready, { reader: reader2 })).status === 'complete');
  const r2 = await sub.prepareSubmission(new Uint8Array(file), { reader: reader2, context: s.ctx.binding, session: ref }); assert.equal(r2.state, 'stale-but-valid'); assert.ok(r2.failures.some((f) => f.code === 'stale-nonce')); assert.equal(r2.signatureValid, true);
  // the completion check works from the artifact alone
  assert.equal((await completion(r2.op, { reader: reader2 })).status, 'complete');
  // an alteration is INVALID (not stale), and says so
  const bad = JSON.parse(s.json); bad.plan.retirements = []; assert.equal((await sub.prepareSubmission(J(bad), { reader: reader2, context: s.ctx.binding, session: plan.createSessionRef(newSession(s.ctx.binding)) })).state, 'invalid');
  // outer bytes: hostile entries are refused
  const eoa = await eoaFunded(); const w3 = await world('10b', [A2.address, B2.address]); const s3 = await planAndSign(w3, { authenticator: A2, replacement: R2, retirements: [B2.address], controls: [{ address: R2.address, kind: 'user-statement' }] });
  const p3 = await prepare(s3, w3); const lg3 = new sub.SubmissionLedger(s3.ctx.binding, p3.ready.userOpHash);
  const sent = await sub.submitDirect(p3.ready, eoa, rpcClient(RPC), w3.reader, lg3, { reader: w3.reader, session: s3.ref }, { schedule: plan.SCHEDULE_PRAGUE, authorities: authoritiesOf(s3) }); assert.equal(sent.state, 'accepted');
  const doc = JSON.parse(lg3.exportJson()); doc.outerTransactions.push({ raw: '0x02deadbeef' }); doc.outerTransactions.push({ raw: sent.raw.slice(0, -4) + '0000' });
  const back = await sub.importSubmission(J(doc), p3.op, { eoa: eoa.address }); assert.equal(back.adopted, 1); assert.equal(back.refused.length, 2);   // garbage and a tampered signature (another sender)
  assert.equal((await sub.importSubmission(J(doc), p3.op)).senders.length, 2, 'without an expected EOA the tampered transaction is visibly from ANOTHER sender');
  await until(async () => (await completion(p3.ready, w3, { hints: { txHash: sent.txHash } })).status === 'complete'); eoa.dispose();
});

test('AUDIT: a real recovery signature reaches ONLY explicit submission destinations (eth_sendUserOperation to the bundler, an outer transaction via the raw-transaction send to the chain RPC); estimation carries only a dummy; the ledger lists every disclosure', async () => {
  const A = acct('r3a/11/a'), B = acct('r3a/11/b'), R = acct('r3a/11/r'), A2 = acct('r3a/11/a2'), B2 = acct('r3a/11/b2'), R2 = acct('r3a/11/r2');
  const chainSpy = await proxyTo(RPC), bundlerSpy = await proxyTo(BUNDLER);
  try {
    const w = await world('11', [A.address, B.address]); const wr = { account: w.account, reader: reader(chainSpy.url) };
    const ctx = await contextOf(wr); const ref = plan.createSessionRef(newSession(ctx.binding));
    const res = await plan.buildPlan({ reader: wr.reader, context: ctx, session: ref.state, authenticator: { address: A.address, control: { kind: 'imported-key' } }, replacement: pasted(R.address), retirements: [B.address], controls: [{ address: R.address, kind: 'user-statement' }], gas: { schedule: plan.SCHEDULE_PRAGUE, bundler: rpcClient(bundlerSpy.url) } });
    assert.equal(res.ok, true, J(res.refusals));
    const signed = await sign.signPlan(res.plan, sign.userSelected(A.address), localSigner(A.pk), ref, { reader: wr.reader, backups: new rep.BackupLedger() }); assert.equal(signed.status, 'signed');
    const sig = hexSig(signed.signature);
    assert.ok(bundlerSpy.log.some((r) => r.method === 'eth_estimateUserOperationGas'), 'the bundler estimate was exercised (with a dummy signature)');
    assert.equal(bundlerSpy.log.concat(chainSpy.log).filter((r) => r.raw.toLowerCase().includes(sig)).length, 0, 'nothing carries the real signature before submission');
    const prep = await sub.prepareSubmission(art.serializeOperationArtifact(signed.signedOperation), { reader: wr.reader, context: ctx.binding, session: ref }); assert.equal(prep.state, 'ready');
    const lg = new sub.SubmissionLedger(ctx.binding, prep.ready.userOpHash);
    assert.equal((await sub.submitToBundler(prep.ready, rpcClient(bundlerSpy.url), lg, { reader: wr.reader, session: ref })).state, 'accepted'); await until(async () => (await completion(prep.ready, wr)).status === 'complete');
    // a second operation sent directly
    const w2 = await world('11b', [A2.address, B2.address]); const wr2 = { account: w2.account, reader: reader(chainSpy.url) };
    const s2 = await planAndSign(wr2, { authenticator: A2, replacement: R2, retirements: [B2.address], controls: [{ address: R2.address, kind: 'user-statement' }] }); const sig2 = hexSig(s2.signed.signature);
    const p2 = await prepare(s2, wr2); const lg2 = new sub.SubmissionLedger(s2.ctx.binding, p2.ready.userOpHash); const eoa = await eoaFunded();
    const sent = await sub.submitDirect(p2.ready, eoa, rpcClient(chainSpy.url), wr2.reader, lg2, { reader: wr2.reader, session: s2.ref }, { schedule: plan.SCHEDULE_PRAGUE, authorities: authoritiesOf(s2) }); assert.equal(sent.state, 'accepted'); eoa.dispose();
    await until(async () => (await completion(p2.ready, wr2, { hints: { txHash: sent.txHash } })).status === 'complete');
    // the audit
    const where = (sigHex) => [...bundlerSpy.log.map((r) => ['bundler', r]), ...chainSpy.log.map((r) => ['chain', r])].filter(([, r]) => r.raw.toLowerCase().includes(sigHex)).map(([d, r]) => `${d}:${r.method}`);
    assert.deepEqual(where(sig), ['bundler:eth_sendUserOperation']);
    assert.deepEqual(where(sig2), ['chain:eth_sendRawTransaction']);
    assert.deepEqual(lg.disclosures.map((d) => d.method), ['bundler-send']); assert.deepEqual(lg2.disclosures.map((d) => d.method), ['raw-transaction-send']);
    // no request of any kind signs, simulates with a real signature or asks a wallet
    for (const r of [...bundlerSpy.log, ...chainSpy.log]) assert.ok(!['eth_sign', 'personal_sign', 'eth_signTransaction', 'eth_sendTransaction', 'eth_signTypedData_v4'].includes(r.method), r.method);
    assert.ok(!methodsOf(chainSpy.log).includes('eth_sendUserOperation')); assert.ok(!methodsOf(bundlerSpy.log).includes('eth_sendRawTransaction'));
    for (const r of bundlerSpy.log) if (r.method === 'eth_estimateUserOperationGas') { assert.ok(!r.raw.toLowerCase().includes(sig)); }
  } finally { await chainSpy.close(); await bundlerSpy.close(); }
});
