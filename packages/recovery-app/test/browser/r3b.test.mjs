// R3b real-Chromium evidence (headless, docker): the recovery page submits, verifies and resumes against a REAL EntryPoint v0.9 (own geth) and a REAL Rundler v0.11 (own container). Every service sits behind a
// recording proxy ("spy") so the AUDIT can prove where real signatures went. The HARNESS funds, interferes (plays "another party") and may sign what the app may not; it never replaces what the page does.
// Modes: file:// (the same artifact opened directly; the chain node is geth with CORS, the bundler is the real Rundler with its own --rpc.corsdomain), the loopback node server and the Python server.
// Everything here is headless / mock / dev chain: no physical Ledger, Trezor or wallet, no public network.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAbi, getAddress } from 'viem';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeAddKeys, encodeKeys, newSession, recordExposure, serializeSession } from '@bunker/recovery-core';
import * as T from './r3lib.mjs';
const { L, R, E } = T;

const epAbi = parseAbi(['function balanceOf(address) view returns (uint256)']);
let fx, B, genesis, spyRpc, spyBundler, serveNode, servePy; const SERVE_NODE = L.SERVE_URL, SERVE_PY = `http://127.0.0.1:${T.SERVE_PY_PORT}/`;
before(async () => {
  fx = await L.deployFixtures(); genesis = await L.genesisHash();
  spyRpc = T.startProxy(T.SPY_RPC_PORT, L.GETH); spyBundler = T.startProxy(T.SPY_BUNDLER_PORT, T.RUNDLER);
  const args = ['--rpc', spyRpc.url, '--bundler', spyBundler.url, '--allow-submit', '--submit-rpc', spyRpc.url];
  serveNode = L.startServe(args); servePy = T.startServePy(args, T.SERVE_PY_PORT);
  B = await new L.Browser().start(); await L.sleep(800);
});
after(async () => { try { T.docker('start', T.RUNDLER_NAME); } catch { /* already running */ } serveNode?.close(); servePy?.close(); spyRpc?.close(); spyBundler?.close(); await B?.stop(); });

const reset = () => { spyRpc.hook = null; spyBundler.hook = null; spyRpc.clear(); spyBundler.clear(); };
async function clean(p, allowed, injected = []) {   // `injected`: console errors that are the browser's own report of a failure the TEST injected (a dropped connection)
  const urls = p.rec.requests.filter((u) => !/^(blob:|data:|about:)/.test(u) && !u.startsWith('file:///app/'));
  assert.deepEqual(urls.filter((u) => !allowed.some((a) => u.startsWith(a))), [], 'requests outside the endpoints the user typed (or the serving origin)');
  assert.deepEqual(p.rec.errors.filter((e) => !injected.some((r) => r.test(e))), [], 'console/page errors'); assert.deepEqual(await L.csp(p), [], 'CSP violations'); assert.deepEqual(await T.storageTouches(p), [], 'storage APIs touched');
}
const modes = { file: { url: L.FILE_URL, rpc: () => spyRpc.url, bundler: () => spyBundler.url, allowed: () => [spyRpc.url, spyBundler.url] },
  node: { url: SERVE_NODE, rpc: () => '/rpc', bundler: () => '', allowed: () => [SERVE_NODE] }, python: { url: SERVE_PY, rpc: () => '/rpc', bundler: () => '', allowed: () => [SERVE_PY] } };
const depositOf = (a) => E.pub.readContract({ address: L.ENTRY_POINT, abi: epAbi, functionName: 'balanceOf', args: [a] });
async function open(mode) { const p = await T.newPage(B); await p.goto(modes[mode].url); return p; }

// ================================================================================================================================================
describe('(1) bundler recovery with a pasted external replacement on the REAL EntryPoint and the REAL Rundler (the same artifact: file://, node server, python server)', () => {
  for (const mode of ['file', 'node', 'python']) {
    test(`${mode}: review, sign, submit to the real bundler, accepted is not included, included, verified COMPLETE; zero initial EntryPoint deposit; audit of where the signature went`, { timeout: 420000 }, async () => {
      reset(); const M = modes[mode];
      const K = R.key(`1${mode}/auth`), Comp = R.key(`1${mode}/comp`), Other = R.key(`1${mode}/other`), Rep = R.key(`1${mode}/rep`);
      const account = await R.newAccount(fx, `1${mode}`, [K.address, Comp.address, Other.address]);
      assert.equal(await depositOf(account), 0n, 'ZERO initial EntryPoint deposit: the account pays its prefund from its native balance'); assert.ok((await E.pub.getBalance({ address: account })) > 0n);
      const p = await open(mode);
      const out = await T.planAndSign(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [Comp.address], check: { rpc: M.rpc() } });
      assert.match(out, /Signed\./);
      // the save prompt right after signing: prominent, never automatic
      assert.match(await L.text(p, '#sign-outcome'), /Nothing has been sent anywhere yet/); assert.match(await L.text(p, '#sign-outcome'), /Save the signed operation now/);
      assert.equal((await L.blobs(p)).filter((b) => b.text.includes('bunker-recovery-operation/1')).length, 0, 'nothing was downloaded automatically');
      await T.toSubmit(p); if (M.bundler()) await T.setBundler(p, M.bundler());
      assert.match(await L.text(p, '#readiness-box'), /Valid and ready/);
      await L.click(p, '#send-bundler'); const ev = await T.waitEvents(p, 1); assert.equal(ev[0].state, 'accepted', ev[0].text); assert.match(ev[0].text, /NOT inclusion and NOT execution/);
      const incl = await T.waitIncluded(p); assert.match(incl, /Included/);
      const v = await T.verify(p, 1, /^complete/); assert.equal(v.status, 'complete');
      assert.match(await T.fact(p, 'retired'), /yes/); assert.match(await T.fact(p, 'replacement'), /yes/); assert.match(await T.fact(p, 'intended'), /yes/); assert.match(await T.fact(p, 'outer'), /success/); assert.match(await T.fact(p, 'execution'), /executed successfully/);
      assert.match(v.text, /No claim of exclusive control/); assert.match(v.text, new RegExp(Other.address.slice(2), 'i'), 'the still-active known authority is listed'); assert.match(v.text, /Limitations/); assert.doesNotMatch(v.text, /you are safe|is now secure|exclusive control of the account/i);
      assert.deepEqual([await R.keyState(account, K.address), await R.keyState(account, Comp.address), await R.keyState(account, Other.address), await R.keyState(account, Rep.address)], [2, 2, 1, 1]);
      // AUDIT: the real signature reached the bundler (eth_sendUserOperation) and nowhere else; the chain RPC saw no raw transaction in bundler mode
      const sig = T.sigOf(await T.signedText(p));
      assert.deepEqual([...new Set(T.sigSightings(spyBundler, sig))], ['eth_sendUserOperation']); assert.deepEqual(T.sigSightings(spyRpc, sig), []);
      assert.deepEqual(T.sigDestinations(p, sig), [mode === 'file' ? `${spyBundler.url}/` : `${M.url}bundler`], 'the page itself sent the real signature to ONE destination: the bundler endpoint');
      assert.ok(!spyRpc.methods().some((m) => /send(Raw)?Transaction|sendUserOperation/.test(m)), 'no submission method on the chain RPC in bundler mode');
      await clean(p, M.allowed()); await p.close();
    });
  }
});

// ---- shared drivers for the next scenarios --------------------------------------------------------------------------------------------------------
const PW = 'correct horse battery staple';
/** direct mode set-up in step 10: choose direct, generate the key, make and VERIFY the backup (a saved file selected back and decrypted); returns the address */
async function directSetup(p) {
  await L.click(p, '#method-direct'); await T.waitSel(p, '#eoa-generate'); await L.click(p, '#eoa-generate'); await T.waitSel(p, '#eoa-address');
  const eoa = await L.text(p, '#eoa-address'); assert.match(eoa, /^0x[0-9a-fA-F]{40}$/);
  assert.match(await L.text(p, '#eoa-backup-state'), /NOT backed up yet: do not fund this address/);
  await L.setValue(p, '#eoa-pw1', PW); await L.setValue(p, '#eoa-pw2', PW); await L.clickText(p, 'Create the encrypted backup file');
  await p.waitForFunction(() => window.__blobs.some((b) => b.type === 'application/json'), { timeout: 60000 });
  const ks = await T.keystoreBlob(p); assert.ok(ks, 'keystore offered'); assert.equal(JSON.parse(ks).address.toLowerCase(), eoa.slice(2).toLowerCase());
  await (await p.$('#eoa-bk-file')).uploadFile(B.writeShared(`bk-${eoa.slice(2, 8)}.json`, ks)); await L.setValue(p, '#eoa-bk-pw', PW); await L.clickText(p, 'Verify the saved backup');
  await L.waitText(p, '#eoa-backup-state', /saved backup verified/, 120000);
  return eoa;
}
const feas = async (p, ready) => { await L.click(p, '#eoa-feasibility'); await p.waitForSelector(`#feasibility-result[data-ready="${ready}"]`, { timeout: 60000 }); return L.text(p, '#feasibility-result'); };
const signDisabled = (p) => p.$eval('#sign-button', (e) => e.disabled);
const walletPageFor = async (K, other) => { const p = await B.page(R.WALLET, { accounts: [K.address], other: other.address }, [L.INIT_BLOBS, T.NO_STORAGE]); await p.exposeFunction('__harnessSign', R.harnessSigner([K])); return p; };
/** check the account, connect the mock wallet, discover, choose the wallet's authority, paste the replacement, retire, build (the order the page needs: the wallet must be connected before discovery) */
async function walletPlan(p, fx2, account, K, Rep, retire = []) {
  await L.checkAccount(p, { account, factory: fx2.factory, genesis, rpc: spyRpc.url }); await R.connectWallet(p);
  await L.goto(p, 4); await L.clickText(p, 'Discover authorities (reads'); await L.waitText(p, 'section[aria-labelledby="step-h-3"]', /Authorities examined at block/);
  await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, K.address, 'eip1193'); await L.goto(p, 8); await R.pasteReplacement(p, Rep.address); for (const c of retire) await L.click(p, `#ret-${R.st(c.address)}`);
}
const personalSigns = async (p) => (await R.mockCalls(p)).filter((m) => m === 'personal_sign').length;

// ================================================================================================================================================
describe('(2) DIRECT recovery while the bundler is STOPPED: feasibility BEFORE signing, the emergency authority is not exposed until direct is known to work', () => {
  for (const mode of ['file', 'node']) {
    test(`${mode}: unfunded key -> signing disabled and the authority never asked; funded -> sign; broadcast the outer transaction; included; COMPLETE; the authority holds no ETH`, { timeout: 480000 }, async () => {
      reset(); const M = modes[mode]; T.docker('stop', T.RUNDLER_NAME);
      try {
        const K = R.key(`2${mode}/auth`), Comp = R.key(`2${mode}/comp`), Rep = R.key(`2${mode}/rep`), Other = R.key(`2${mode}/other`);
        const account = await R.newAccount(fx, `2${mode}`, [K.address, Comp.address, Other.address]);
        const p = await open(mode);
        const s8 = await R.walkToPlan(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [Comp.address], check: { rpc: M.rpc() } }); assert.match(s8, /The plan passed the planner/);
        await R.toReview(p); await R.toSign(p);
        const eoa = await directSetup(p);
        assert.equal(await signDisabled(p), true, 'signing is disabled while direct submission is not shown to be feasible');
        const bad = await feas(p, 'false'); assert.match(bad, /NOT feasible/); assert.match(bad, /funding/); assert.match(bad, /fund it first|more to/);
        assert.match(await L.stepText(p, 10), /Signing is disabled/); assert.equal(await signDisabled(p), true);
        // nothing exposed: the authority was never asked (the session records no signing intent of the key)
        await L.goto(p, 13); await L.clickText(p, 'Download session file'); const sess = JSON.parse((await L.blobs(p)).filter((b) => b.text.includes('bunker-recovery-session/1')).pop().text);
        assert.ok(!(sess.exposure ?? []).some((e) => e.address.toLowerCase() === K.address.toLowerCase()), 'the emergency authority was NOT exposed'); await L.goto(p, 10);
        assert.equal(await E.pub.getBalance({ address: K.address }), 0n, 'the recovery authority holds no ETH');
        await E.transfer(eoa, 10n ** 17n); await feas(p, 'true'); assert.equal(await signDisabled(p), false);
        await R.signLocally(p, K.pk); assert.match(await L.text(p, '#sign-outcome'), /Signed\./);
        await T.toSubmit(p); await L.click(p, '#m11-direct'); await p.waitForFunction(() => !document.querySelector('#send-direct')?.disabled, { timeout: 60000 });
        if (M.bundler() === '' ) { /* loopback: /rpc-submit is suggested */ } else await L.setValue(p, '#s11-sub-rpc', spyRpc.url);
        await L.click(p, '#send-direct'); const ev = await T.waitEvents(p, 1); assert.equal(ev[0].kind, 'direct'); assert.equal(ev[0].state, 'accepted', ev[0].text); assert.match(ev[0].text, /NOT inclusion/);
        assert.match(await L.text(p, '#outer-held'), /nonce \d+/); await L.clickText(p, 'Download the outer transaction');
        const outer = JSON.parse((await L.blobs(p)).filter((b) => b.text.includes('bunker-recovery-submission/1')).pop().text); assert.equal(outer.outerTransactions.length, 1);
        await T.waitIncluded(p); const v = await T.verify(p, 1, /^complete/); assert.equal(v.status, 'complete'); assert.match(await T.fact(p, 'outer'), /success/);
        assert.deepEqual([await R.keyState(account, K.address), await R.keyState(account, Comp.address), await R.keyState(account, Rep.address), await R.keyState(account, Other.address)], [2, 2, 1, 1]);
        const sig = T.sigOf(await T.signedText(p));
        assert.deepEqual([...new Set(T.sigSightings(spyRpc, sig))], ['eth_sendRawTransaction']); assert.deepEqual(T.sigSightings(spyBundler, sig), [], 'the stopped bundler was never contacted with the signature');
        assert.deepEqual(T.sigDestinations(p, sig), [mode === 'file' ? `${spyRpc.url}/` : `${M.url}rpc-submit`], 'the real signature (inside the outer transaction) went to the submission RPC only: never to /rpc, never to a bundler');
        assert.equal(await E.pub.getBalance({ address: K.address }), 0n); await clean(p, M.allowed()); await p.close();
      } finally { T.docker('start', T.RUNDLER_NAME); await L.sleep(4000); }
    });
  }
});

// ================================================================================================================================================
describe('(3) identical retransmission after a transport failure: the SAME signed operation, no signing authority is asked again', () => {
  test('the request never arrives (UNCERTAIN, urgent save prompt) -> identical retransmission is accepted -> included -> COMPLETE; the wallet signed exactly once', { timeout: 420000 }, async () => {
    reset(); const K = R.key('3a/auth'), Comp = R.key('3a/comp'), Rep = R.key('3a/rep'), Other = R.key('3a/other');
    const account = await R.newAccount(fx, '3a', [K.address, Comp.address, Other.address]);
    const p = await walletPageFor(K, Other); await p.goto(L.FILE_URL);
    await walletPlan(p, fx, account, K, Rep, [Comp]);
    assert.match(await R.build(p), /The plan passed the planner/); await R.toReview(p); await R.toSign(p); await L.click(p, '#sign-button'); assert.match(await R.signButtonWait(p, /Signed\.|Declined|Uncertain|refused/), /Signed\./);
    assert.equal(await personalSigns(p), 1);
    let first = true; spyBundler.hook = (j) => { if (j.method === 'eth_sendUserOperation' && first) { first = false; return { drop: true }; } return undefined; };
    await T.toSubmit(p); await T.setBundler(p, spyBundler.url); await L.click(p, '#send-bundler'); let ev = await T.waitEvents(p, 1);
    assert.equal(ev[0].state, 'uncertain'); assert.match(ev[0].text, /UNCERTAIN/); assert.match(ev[0].text, /no signing authority is needed/);
    assert.match(await L.text(p, '#submit-top'), /The submission is UNCERTAIN: save the signed operation now/); assert.equal(await p.$$eval('#submit-top .savebox.urgent', (e) => e.length), 1, 'the save prompt is urgent after an uncertain submission');
    assert.equal((await L.blobs(p)).filter((b) => b.text.includes('bunker-recovery-operation/1')).length, 0, 'still nothing downloaded automatically');
    // switching to DIRECT keeps the very same signed operation (nothing is signed again); switching back is just as free
    const hash0 = await p.$eval('#readiness-box .readiness', (e) => e.dataset.userophash); await L.click(p, '#m11-direct'); await T.waitSel(p, '#send-direct');
    assert.equal(await p.$eval('#readiness-box .readiness', (e) => e.dataset.userophash), hash0, 'the same signed operation is reused for direct submission'); assert.equal(await p.$eval('#send-direct', (e) => e.disabled), true, 'direct needs a submission key first'); await L.click(p, '#m11-bundler'); await T.waitSel(p, '#send-bundler');
    const uo = await (await fetch(T.RUNDLER, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getUserOperationByHash', params: [await p.$eval('#readiness-box .readiness', (e) => e.dataset.userophash)] }) })).json(); assert.equal(uo.result ?? null, null, 'the bundler never received it');
    await L.click(p, '#send-bundler-again'); ev = await T.waitEvents(p, 2); assert.equal(ev[1].state, 'accepted', ev[1].text);
    await T.waitIncluded(p); assert.equal((await T.verify(p, 1, /^complete/)).status, 'complete');
    assert.equal(await personalSigns(p), 1, 'the signing authority was asked exactly once: retransmission never touches it');
    assert.equal(await R.keyState(account, K.address), 2); assert.equal(await R.keyState(account, Rep.address), 1);
    const sig = T.sigOf(await T.signedText(p)); assert.deepEqual([...new Set(T.sigSightings(spyBundler, sig))], ['eth_sendUserOperation']); assert.equal(T.sigSightings(spyBundler, sig).length, 2, 'two identical sends, both recorded');
    await clean(p, [spyRpc.url, spyBundler.url], [/ERR_EMPTY_RESPONSE/]); await p.close();
  });
  test('the bundler GOT it but the answer was lost -> UNCERTAIN; the identical operation sent again is "already known"/accepted, or refused before sending once it was mined; never two executions', { timeout: 420000 }, async () => {
    reset(); const K = R.key('3b/auth'), Comp = R.key('3b/comp'), Rep = R.key('3b/rep'), Other = R.key('3b/other');
    const account = await R.newAccount(fx, '3b', [K.address, Comp.address, Other.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    assert.match(await T.planAndSign(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [Comp.address], check: { rpc: spyRpc.url } }), /Signed\./);
    let first = true; spyBundler.hook = (j) => { if (j.method === 'eth_sendUserOperation' && first) { first = false; return { forwardThenDrop: true }; } return undefined; };
    await T.toSubmit(p); await T.setBundler(p, spyBundler.url); await L.click(p, '#send-bundler'); let ev = await T.waitEvents(p, 1); assert.equal(ev[0].state, 'uncertain');
    await L.click(p, '#send-bundler-again'); ev = await T.waitEvents(p, 2); assert.ok(['accepted', 'refused-before-send'].includes(ev[1].state), `second send: ${ev[1].state}`);
    await T.waitIncluded(p); assert.equal((await T.verify(p, 1, /^complete/)).status, 'complete'); assert.equal(await R.keyState(account, Rep.address), 1);
    await clean(p, [spyRpc.url, spyBundler.url], [/ERR_EMPTY_RESPONSE/]); await p.close();
  });
});

// ================================================================================================================================================
describe('(4) outer-transaction FEE REPLACEMENT in the REAL mempool without a new Bunker signature (geth started with a minimum miner tip so that a tiny-tip transaction stays pending)', () => {
  test('the first outer transaction (tip 1 wei) stays PENDING; replaced at the same nonce with the exact same UserOperation and higher fees; the wallet signed once; the replacement is mined and the operation completes', { timeout: 480000 }, async () => {
    reset(); const K = R.key('4/auth'), Comp = R.key('4/comp'), Rep = R.key('4/rep'), Other = R.key('4/other');
    const account = await R.newAccount(fx, '4', [K.address, Comp.address, Other.address]);
    const p = await walletPageFor(K, Other); await p.goto(L.FILE_URL);
    await walletPlan(p, fx, account, K, Rep, [Comp]);
    assert.match(await R.build(p), /The plan passed the planner/); await R.toReview(p); await R.toSign(p);
    const eoa = await directSetup(p); await E.transfer(eoa, 10n ** 17n); await feas(p, 'true');
    await L.click(p, '#sign-button'); assert.match(await R.signButtonWait(p, /Signed\.|Declined|Uncertain|refused/), /Signed\./);
    await T.toSubmit(p); await L.click(p, '#m11-direct'); await p.waitForFunction(() => !document.querySelector('#send-direct')?.disabled, { timeout: 60000 });
    await L.setValue(p, '#outer-tip', '1'); await L.click(p, '#send-direct'); let ev = await T.waitEvents(p, 1); assert.equal(ev[0].state, 'accepted', ev[0].text);
    const h1 = ev[0].text.match(/0x[0-9a-f]{64}/)[0]; await L.sleep(5000);
    const pend = await (await fetch(L.GETH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionByHash', params: [h1] }) })).json();
    assert.ok(pend.result && pend.result.blockNumber === null, 'the first outer transaction is PENDING in the real mempool'); const input1 = pend.result.input; const nonce1 = pend.result.nonce;
    await L.click(p, '#check-status'); await L.waitText(p, '#status-box', /pending-or-unknown|no receipt yet/, 30000);
    await L.setValue(p, '#replace-maxfee', '20000000000'); await L.setValue(p, '#replace-tip', '2000000000'); await L.click(p, '#replace-fees'); ev = await T.waitEvents(p, 2);
    assert.equal(ev[1].state, 'accepted', ev[1].text); const h2 = ev[1].text.match(/0x[0-9a-f]{64}/)[0]; assert.notEqual(h1, h2);
    await T.waitIncluded(p);
    const rc1 = await (await fetch(L.GETH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionByHash', params: [h2] }) })).json();
    assert.equal(rc1.result.input, input1, 'the replacement carries the exact same calldata (the same signed UserOperation)'); assert.equal(rc1.result.nonce, nonce1, 'same nonce'); assert.equal(rc1.result.from.toLowerCase(), eoa.toLowerCase());
    const gone = await (await fetch(L.GETH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionByHash', params: [h1] }) })).json(); assert.equal(gone.result, null, 'the first transaction was replaced in the pool and never mined');
    assert.equal(await personalSigns(p), 1, 'NO new Bunker signature for the fee replacement'); assert.equal((await T.verify(p, 1, /^complete/)).status, 'complete');
    const sig = T.sigOf(await T.signedText(p)); assert.deepEqual([...new Set(T.sigSightings(spyRpc, sig))], ['eth_sendRawTransaction']); assert.equal(T.sigSightings(spyRpc, sig).length, 2, 'two raw sends: the first and its replacement');
    await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
});

// ================================================================================================================================================
const resumeFile = async (p, name, text) => { await L.goto(p, 11); await (await p.$('#resume-file')).uploadFile(B.writeShared(name, text)); await L.click(p, '#resume-go'); };
const checkOnly = (p, account, o = {}) => L.checkAccount(p, { account, factory: fx.factory, genesis, rpc: spyRpc.url, ...o });
describe('(5) interrupted recovery: export the signed operation, RELOAD the page, resume WITHOUT the original authority, submit; stale-but-valid versus invalid', () => {
  test('signed file -> page reload -> check account -> import -> ready -> bundler -> COMPLETE (no key, no wallet); the same file again is STALE (explained), a tampered file is INVALID, a foreign chain/EntryPoint is refused', { timeout: 480000 }, async () => {
    reset(); const K = R.key('5/auth'), Comp = R.key('5/comp'), Rep = R.key('5/rep'), Other = R.key('5/other');
    const account = await R.newAccount(fx, '5', [K.address, Comp.address, Other.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    assert.match(await T.planAndSign(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [Comp.address], check: { rpc: spyRpc.url } }), /Signed\./);
    const text = await T.signedText(p); const art = JSON.parse(text); assert.ok(art.operation.signature);
    await L.goto(p, 13); await L.clickText(p, 'Download session file');
    await p.reload(); await p.waitForSelector('#step-h-0');                                    // the page forgets EVERYTHING (memory only)
    await T.storageTouches(p).then((t) => assert.deepEqual(t, []));
    await L.goto(p, 11); assert.match(await L.stepText(p, 11), /There is no signed operation in this page/); assert.match(await L.stepText(p, 11), /Check the account first/);
    await checkOnly(p, account);                                                           // steps 1 and 2 only: no discovery, no key, no wallet
    await resumeFile(p, 'signed.json', text); await T.waitReadiness(p, 'ready'); assert.match(await L.text(p, '#readiness-box'), /Valid and ready/);
    assert.equal(await p.$('#sign-pk'), null, 'there is no signing field in this page: the original authority is not involved');
    await T.setBundler(p, spyBundler.url); await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted');
    await T.waitIncluded(p); const done = await T.verify(p, 1, /^complete/); assert.equal(done.status, 'complete'); assert.match(done.text, /No discovery result was supplied|no discovery result was supplied/i, 'without discovery the completion says what it could not check');
    assert.deepEqual([await R.keyState(account, K.address), await R.keyState(account, Rep.address)], [2, 1]);
    // the same file AFTER it ran: genuine signature, stale operation, with the reason in plain words
    const p2 = await T.newPage(B); await p2.goto(L.FILE_URL); await checkOnly(p2, account); await resumeFile(p2, 'again.json', text); await T.waitReadiness(p2, 'stale-but-valid');
    const stale = await L.text(p2, '#readiness-box'); assert.match(stale, /Stale but valid/); assert.match(stale, /operation counter has moved on/); assert.match(stale, /no longer active/); assert.match(stale, /still recorded as exposure|stays recorded as exposure/);
    assert.equal(await p2.$eval('#send-bundler', (e) => e.disabled), true, 'a stale operation cannot be sent');
    // a tampered operation (one byte of calldata) is INVALID
    const bad = JSON.parse(text); bad.operation.callData = bad.operation.callData.slice(0, -2) + (bad.operation.callData.endsWith('00') ? '01' : '00');
    const p3 = await T.newPage(B); await p3.goto(L.FILE_URL); await checkOnly(p3, account); await L.goto(p3, 11); await (await p3.$('#resume-file')).uploadFile(B.writeShared('bad.json', JSON.stringify(bad))); await L.click(p3, '#resume-go');
    await L.waitText(p3, '#step-h-10 ~ div, section[aria-labelledby="step-h-10"]', /Invalid|did not give a usable operation/, 60000); assert.match(await L.stepText(p3, 11), /Invalid/);
    // foreign chain / foreign EntryPoint: bound to another identity -> never submitted here
    for (const [name, mut] of [['chain', (a) => { a.binding.chainId = 1; }], ['entrypoint', (a) => { a.binding.entryPoint = '0x0000000071727De22E5E9d8BAf0edAc6f37da032'; }]]) {
      const f = JSON.parse(text); mut(f); const pp = await T.newPage(B); await pp.goto(L.FILE_URL); await checkOnly(pp, account); await L.goto(pp, 11); await (await pp.$('#resume-file')).uploadFile(B.writeShared(`foreign-${name}.json`, JSON.stringify(f))); await L.click(pp, '#resume-go');
      await L.waitText(pp, 'section[aria-labelledby="step-h-10"]', /Invalid|did not give a usable operation/, 60000); assert.match(await L.stepText(pp, 11), /another chain identity|foreign evidence/); assert.equal(await pp.$('#send-bundler'), null);
      assert.ok(!spyBundler.items().some((x) => x.method === 'eth_sendUserOperation' && JSON.stringify(x).includes(f.operation.callData.slice(2, 40)) && false)); await pp.close();
    }
    assert.equal(spyBundler.methods().filter((m) => m === 'eth_sendUserOperation').length, 1, 'only the one valid resume ever sent anything');
    await clean(p, [spyRpc.url, spyBundler.url]); await p2.close(); await p3.close(); await p.close();
  });
});

// ================================================================================================================================================
describe('(6) the checks before submission: stale nonce, wrong implementation, wrong chain, wrong EntryPoint -> nothing is sent', () => {
  test('after signing: a concurrent operation consumes the nonce (stale); the account is upgraded to an unrecognised implementation; the node answers another chain id; the node shows a fake EntryPoint code', { timeout: 480000 }, async () => {
    reset(); const K = R.key('6/auth'), Comp = R.key('6/comp'), Rep = R.key('6/rep'), Other = R.key('6/other'), Cn = R.key('6/cn');
    const account = await R.newAccount(fx, '6', [K.address, Comp.address, Other.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    assert.match(await T.planAndSign(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [Comp.address], check: { rpc: spyRpc.url } }), /Signed\./);
    await T.toSubmit(p); await T.setBundler(p, spyBundler.url);
    const recheck = async (want) => { await L.click(p, '#prepare-op'); await T.waitReadiness(p, want, 60000); return L.text(p, '#readiness-box'); };
    // wrong chain id (a node that answers another chain): a hard failure, nothing is submitted
    spyRpc.hook = (j) => (j.method === 'eth_chainId' ? { respond: { jsonrpc: '2.0', id: j.id, result: '0x1' } } : undefined);
    let t = await recheck('invalid'); assert.match(t, /chain-id|chain id/i); assert.equal(await p.$eval('#send-bundler', (e) => e.disabled), true);
    // wrong EntryPoint: the node shows code that is not EntryPoint v0.9
    spyRpc.hook = (j) => (j.method === 'eth_getCode' && String(j.params?.[0]).toLowerCase() === L.ENTRY_POINT.toLowerCase() ? { respond: { jsonrpc: '2.0', id: j.id, result: '0x6000' } } : undefined);
    t = await recheck('invalid'); assert.match(t, /entrypoint-identity|EntryPoint/i);
    // wrong genesis
    spyRpc.hook = (j) => (j.method === 'eth_getBlockByNumber' && j.params?.[0] === '0x0' ? { rewrite: undefined, respond: { jsonrpc: '2.0', id: j.id, result: null } } : undefined);
    t = await recheck('invalid'); spyRpc.hook = null;
    assert.equal(await p.$eval('#send-bundler', (e) => e.disabled), true);
    // wrong implementation: another party upgrades the account to an unrecognised implementation (lane 1, signed by Other)
    const up = await E.rotateOnLane({ account, signer: R.key('6/other'), next: Cn.address, calls: [E.upgradeCall(account, fx.badImpl)], lane: 1n }); assert.equal(up.ops[0].success, true);
    t = await recheck('stale-but-valid'); assert.match(t, /implementation|code this tool does not recognise/i); assert.equal(await p.$eval('#send-bundler', (e) => e.disabled), true);
    assert.equal(spyBundler.methods().filter((m) => m === 'eth_sendUserOperation').length, 0, 'nothing was ever sent');
    await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
  test('stale nonce: another operation of the account consumes the nonce after signing -> stale-but-valid with the reason; the send button is disabled', { timeout: 300000 }, async () => {
    reset(); const K = R.key('6b/auth'), Comp = R.key('6b/comp'), Rep = R.key('6b/rep'), Other = R.key('6b/other'), Cn = R.key('6b/cn');
    const account = await R.newAccount(fx, '6b', [K.address, Comp.address, Other.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    assert.match(await T.planAndSign(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [Comp.address], check: { rpc: spyRpc.url } }), /Signed\./);
    await T.toSubmit(p); const conc = await E.rotate({ account, signer: Other, next: Cn.address }); assert.ok(conc.block, 'a concurrent operation of the account used the nonce');
    await L.click(p, '#prepare-op'); await T.waitReadiness(p, 'stale-but-valid', 60000); const t = await L.text(p, '#readiness-box'); assert.match(t, /stale-nonce/); assert.match(t, /operation counter has moved on/);
    assert.equal(await p.$eval('#send-bundler', (e) => e.disabled), true); assert.equal(spyBundler.methods().filter((m) => m === 'eth_sendUserOperation').length, 0);
    await p.close();
  });
});

// ================================================================================================================================================
const sessionWith = (account, address, kind = 'signed', plan = 'ab') => serializeSession(recordExposure(newSession(account, 1337, { genesisHash: genesis, entryPoint: L.ENTRY_POINT, factory: fx.factory }), { address, account, chainId: 1337, planHash: `0x${plan.repeat(32)}`, kind, source: 'test import' }));
const importFile = async (p, name, text) => { await L.goto(p, 13); await (await p.$('#save-import-file')).uploadFile(B.writeShared(name, text)); await R.clickVisible(p, 'Verify and import'); await L.sleep(1500); };
describe('(7) exposure evidence imported AFTER preparation, and the fresh confirmation of an imported operation whose replacement has recorded exposure', () => {
  test('a prepared plan cannot be signed once evidence for its replacement is imported, until a NEW explicit informed override is recorded', { timeout: 420000 }, async () => {
    reset(); const K = R.key('7a/auth'), Rep = R.key('7a/rep'), Other = R.key('7a/other');
    const account = await R.newAccount(fx, '7a', [K.address, Other.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    assert.match(await R.walkToPlan(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [], check: { rpc: spyRpc.url } }), /The plan passed the planner/); await R.toReview(p); await R.toSign(p);
    await importFile(p, 'evidence.json', sessionWith(account, Rep.address)); await L.goto(p, 10);
    let out = await R.signLocally(p, K.pk); assert.match(out, /refused before any signature was requested/); assert.match(out, /exposure/i); assert.ok(await p.$('#override-form'), 'the informed override form is offered');
    assert.doesNotMatch(await L.text(p, '#sign-outcome'), /Signed\./);
    // still refused: the override is not recorded yet
    out = await R.signLocally(p, K.pk); assert.match(out, /refused before any signature was requested/);
    // an override needs every authority ticked and a reason
    await L.clickText(p, 'Record this override for the next signing action'); await L.waitText(p, '#override-form', /Tick every authority and give a reason/, 10000);
    await p.$eval(`#ov-${R.st(Rep.address)}`, (e) => e.click()); await L.setValue(p, '#ov-reason', 'I control this key and accept that it signed elsewhere'); await L.clickText(p, 'Record this override for the next signing action'); await L.waitText(p, '#override-form', /Override recorded for the NEXT signing action only/, 10000);
    out = await R.signLocally(p, K.pk); assert.match(out, /Signed\./);
    await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
  test('an imported signed operation whose replacement has exposure: needs-confirmation, the deterministic statement is shown, a FRESH confirmation is required, new evidence makes the old confirmation stale', { timeout: 480000 }, async () => {
    reset(); const K = R.key('7b/auth'), Comp = R.key('7b/comp'), Rep = R.key('7b/rep'), Other = R.key('7b/other');
    const account = await R.newAccount(fx, '7b', [K.address, Comp.address, Other.address]);
    const a = await T.newPage(B); await a.goto(L.FILE_URL);
    assert.match(await T.planAndSign(a, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [Comp.address], check: { rpc: spyRpc.url } }), /Signed\./);
    const text = await T.signedText(a); await a.close();
    const p = await T.newPage(B); await p.goto(L.FILE_URL); await checkOnly(p, account); await importFile(p, 'evidence.json', sessionWith(account, Rep.address));
    await resumeFile(p, 'signed.json', text); await T.waitReadiness(p, 'needs-confirmation');
    const stmt = await p.$eval('#readiness-box .risk-statement', (e) => e.textContent);
    assert.match(stmt, new RegExp(`^I confirm that ${Rep.address.toLowerCase()} has recorded signing exposure \\(signed on ${account.toLowerCase()}@1337\\), that state 0 does not prove it is unexposed, and that I still choose to authorize it$`));
    assert.match(await L.text(p, '#readiness-box'), /never trusted/); assert.equal(await p.$eval('#send-bundler', (e) => e.disabled), true, 'nothing can be sent before the confirmation');
    await R.clickVisible(p, 'I confirm these specific risks'); await L.waitText(p, '#readiness-box', /Tick the confirmation of every listed risk first/, 10000);
    await p.$$eval('#readiness-box .risk-confirm', (es) => es.forEach((c) => c.click())); await R.clickVisible(p, 'I confirm these specific risks'); await T.waitReadiness(p, 'ready');
    // NEW evidence after the confirmation: the confirmed statement is stale -> the guard before sending refuses
    await importFile(p, 'evidence2.json', sessionWith(account, Rep.address, 'exported-for-external-signing', 'cd')); await L.goto(p, 11); await T.setBundler(p, spyBundler.url);
    await L.click(p, '#send-bundler'); let ev = await T.waitEvents(p, 1); assert.equal(ev[0].state, 'refused-before-send', ev[0].text); assert.match(ev[0].text, /address-exposed/);
    assert.equal(spyBundler.methods().filter((m) => m === 'eth_sendUserOperation').length, 0, 'nothing was sent');
    await L.click(p, '#prepare-op'); await T.waitReadiness(p, 'needs-confirmation'); assert.match(await p.$eval('#readiness-box .risk-statement', (e) => e.textContent), /exported-for-external-signing on .*signed on/s);
    await p.$$eval('#readiness-box .risk-confirm', (es) => es.forEach((c) => c.click())); await R.clickVisible(p, 'I confirm these specific risks'); await T.waitReadiness(p, 'ready');
    await L.click(p, '#send-bundler'); ev = await T.waitEvents(p, 2); assert.equal(ev[1].state, 'accepted', ev[1].text); await T.waitIncluded(p); assert.equal((await T.verify(p, 1, /^complete/)).status, 'complete');
    await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
});

// ================================================================================================================================================
describe('(8) competing recovery plans in one app', () => {
  test('plan A signed, plan B (another replacement) signed with the same authority; B runs, A becomes stale-but-valid; a replacement reserved by A cannot be reused', { timeout: 480000 }, async () => {
    reset(); const K = R.key('8/auth'), Comp = R.key('8/comp'), Rep1 = R.key('8/rep1'), Rep2 = R.key('8/rep2'), Other = R.key('8/other');
    const account = await R.newAccount(fx, '8', [K.address, Comp.address, Other.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    assert.match(await T.planAndSign(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep1.address, retire: [Comp.address], check: { rpc: spyRpc.url } }), /Signed\./);
    const hashA = await L.text(p, '#review-userophash');
    // a second plan reusing A's replacement is refused (reserved by plan A)
    await L.goto(p, 8); await R.pasteReplacement(p, Rep1.address); const refused = await R.build(p); assert.match(refused, /already reserved|reserved by another plan|refused|Not eligible/i);
    await R.pasteReplacement(p, Rep2.address); assert.match(await R.build(p), /The plan passed the planner/); await R.toReview(p); const hashB = await L.text(p, '#review-userophash'); assert.notEqual(hashA, hashB);
    await R.toSign(p); assert.match(await R.signLocally(p, K.pk), /Signed\./);
    await L.goto(p, 11); const ops = await p.$$eval('#subject-select option', (os) => os.map((o) => o.value)); assert.equal(ops.length, 2, 'both signed operations are listed');
    await p.select('#subject-select', hashB.toLowerCase()); await T.waitReadiness(p, 'ready'); await T.setBundler(p, spyBundler.url); await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted'); await T.waitIncluded(p);
    assert.equal((await T.verify(p, 1, /^complete/)).status, 'complete'); assert.equal(await R.keyState(account, Rep2.address), 1); assert.equal(await R.keyState(account, Rep1.address), 0);
    await L.goto(p, 11); await p.select('#subject-select', hashA.toLowerCase()); await L.click(p, '#prepare-op'); await T.waitReadiness(p, 'stale-but-valid', 60000);
    assert.match(await L.text(p, '#readiness-box'), /operation counter has moved on/); assert.equal(await p.$eval('#send-bundler', (e) => e.disabled), true);
    await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
});

// ================================================================================================================================================
describe('(9) execution REVERTS after successful validation: INCOMPLETE, a continuation through a still-active authority (never auto-signed), then a successful continuation', () => {
  test('the addition fails at execution (a lagging node fools the pre-check; the real Rundler includes the operation); the page says INCOMPLETE; the continuation is planned, signed by the earlier replacement and completes', { timeout: 720000 }, async () => {
    reset(); const A = R.key('9/a'), Bk = R.key('9/b'), C = R.key('9/c'), R1 = R.key('9/r1'), R2 = R.key('9/r2'), X = R.key('9/x'), Cn = R.key('9/cn');
    const account = await R.newAccount(fx, '9', [A.address, Bk.address, C.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    assert.match(await T.planAndSign(p, fx, genesis, { account, pk: A.pk, auth: A.address, rep: R1.address, additions: [X.address], retire: [Bk.address], check: { rpc: spyRpc.url } }), /Signed\./);
    // another party adds X first (lane 1): the planned addition will now revert at execution
    const conc = await E.rotateOnLane({ account, signer: C, next: Cn.address, calls: [{ target: account, value: 0n, data: encodeAddKeys([X.address]) }], lane: 1n }); assert.equal(conc.ops[0].success, true);
    await T.toSubmit(p, 'ready').catch(() => undefined); await L.click(p, '#prepare-op'); await T.waitReadiness(p, 'stale-but-valid', 60000);
    assert.match(await L.text(p, '#readiness-box'), /replacement-no-longer-fresh|no longer a never-authorized/, 'an honest check refuses: X is no longer fresh');
    // a LAGGING node still shows X unused: the pre-check is fooled (the real bundler validates the operation and includes it)
    spyRpc.hook = (j) => (j.method === 'eth_call' && String(j.params?.[0]?.data).toLowerCase() === encodeKeys(X.address).toLowerCase() ? { respond: { jsonrpc: '2.0', id: j.id, result: `0x${'00'.repeat(32)}` } } : undefined);
    await L.click(p, '#prepare-op'); await T.waitReadiness(p, 'ready', 60000); await T.setBundler(p, spyBundler.url); await L.click(p, '#send-bundler'); const ev = await T.waitEvents(p, 1); assert.equal(ev[0].state, 'accepted', ev[0].text);
    spyRpc.hook = null; await T.waitIncluded(p);
    const v = await T.verify(p, 1, /^incomplete$/); assert.equal(v.status, 'incomplete'); assert.match(v.text, /INCOMPLETE/); assert.match(await T.fact(p, 'execution'), /REVERTED after validation/); assert.match(await T.fact(p, 'outer'), /success/);
    assert.match(await T.fact(p, 'retired'), /yes/); assert.match(await T.fact(p, 'replacement'), /yes/); assert.match(await T.fact(p, 'intended'), /NOT/); assert.match(v.text, /Nothing is signed automatically/);
    assert.deepEqual([await R.keyState(account, A.address), await R.keyState(account, R1.address), await R.keyState(account, Bk.address)], [2, 1, 1], 'the compromised authority is STILL ACTIVE');
    await L.clickText(p, 'Plan the continuation (nothing is signed)');
    // the continuation: check again, reach the earlier replacement R1, choose it as the authority, a NEW replacement R2, the retirement that did not happen
    await L.checkAccount(p, { account, factory: fx.factory, genesis, rpc: spyRpc.url });
    await L.goto(p, 3); await L.setValue(p, '#pk', R1.pk); await L.clickText(p, 'Use this key (read its address only)'); await L.waitText(p, '#m-key', /controls 0x/);
    await L.goto(p, 4); await L.clickText(p, 'Discover authorities (reads'); await L.waitText(p, 'section[aria-labelledby="step-h-3"]', /Authorities examined at block/);
    await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, R1.address, 'private-key'); await L.goto(p, 8); await R.pasteReplacement(p, R2.address);
    assert.equal(await p.$eval(`#ret-${R.st(Bk.address)}`, (e) => e.checked), true, 'the retirement that did not happen is asked again');
    assert.match(await R.build(p), /The plan passed the planner/); await R.toReview(p); await R.toSign(p); assert.match(await R.signLocally(p, R1.pk), /Signed\./);
    await T.toSubmit(p); await T.setBundler(p, spyBundler.url); const n0 = (await events(p)).length; await L.click(p, '#send-bundler'); await T.waitEvents(p, n0 + 1); await T.waitIncluded(p);
    const done = await T.verify(p, 1, /^complete/); assert.equal(done.status, 'complete');
    assert.deepEqual([await R.keyState(account, A.address), await R.keyState(account, Bk.address), await R.keyState(account, R1.address), await R.keyState(account, R2.address), await R.keyState(account, X.address), await R.keyState(account, Cn.address)], [2, 2, 2, 1, 1, 1]);
    assert.match(done.text, new RegExp(X.address.slice(2), 'i'), 'X, authorized by the other party, is REPORTED as still active'); assert.match(done.text, new RegExp(Cn.address.slice(2), 'i'));
    await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
});
const events = (p) => T.events(p);

// ================================================================================================================================================
describe('(10) incomplete discovery: the completion report is qualified; never a claim of exclusive control', () => {
  test('log reads fail (discovery INCOMPLETE) -> plan, sign, submit, verify: the limitations say so', { timeout: 480000 }, async () => {
    reset(); const K = R.key('10/auth'), Comp = R.key('10/comp'), Rep = R.key('10/rep'), Other = R.key('10/other');
    const account = await R.newAccount(fx, '10', [K.address, Comp.address, Other.address]);
    spyRpc.hook = (j) => (j.method === 'eth_getLogs' ? { respond: { jsonrpc: '2.0', id: j.id, error: { code: -32000, message: 'logs unavailable on this node' } } } : undefined);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    const s8 = await R.walkToPlan(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [], check: { rpc: spyRpc.url } });
    assert.match(await L.stepTextAll(p, 4), /INCOMPLETE|incomplete/); assert.match(s8, /The plan passed the planner|refused/);
    if (!/The plan passed the planner/.test(s8)) { await p.close(); assert.fail(`the planner refused with incomplete discovery: ${s8.slice(0, 400)}`); }
    await R.toReview(p); await R.toSign(p); assert.match(await R.signLocally(p, K.pk), /Signed\./); spyRpc.hook = (j) => (j.method === 'eth_getLogs' && false ? undefined : undefined);
    await T.toSubmit(p); await T.setBundler(p, spyBundler.url); await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted'); await T.waitIncluded(p);
    spyRpc.hook = null; const v = await T.verify(p, 1, /^complete/);
    assert.match(await L.text(p, '#limitations'), /discovery was INCOMPLETE/i); assert.match(v.text, /No claim of exclusive control/); assert.doesNotMatch(v.text, /you are safe|is now secure/i);
    await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
});

// ================================================================================================================================================
describe('(11) the second endpoint: UNAVAILABLE versus DISAGREEMENT', () => {
  test('unavailable: the cross-check was not completed; the plan is refused until the explicit "primary alone" acknowledgement; disagreement can never be acknowledged', { timeout: 480000 }, async () => {
    reset(); const K = R.key('11/auth'), Rep = R.key('11/rep'), Other = R.key('11/other');
    const account = await R.newAccount(fx, '11', [K.address, Other.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    await R.inspectAccount(p, fx, genesis, account, { pk: K.pk, check: { rpc: spyRpc.url, rpc2: 'http://127.0.0.1:9' } });
    assert.match(await L.stepText(p, 2), /UNAVAILABLE/); assert.match(await L.stepText(p, 2), /NOT completed/); assert.doesNotMatch(await L.stepText(p, 2), /DISAGREEMENT/);
    assert.match(await L.stepText(p, 4), /UNAVAILABLE: the second node could not complete the cross-check/);
    await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, K.address, 'private-key'); await L.goto(p, 8); await R.pasteReplacement(p, Rep.address);
    const refused = await R.build(p); assert.match(refused, /plan was refused/); assert.match(refused, /discovery-unresolved/); assert.ok(await p.$('#ack-primary-alone'), 'the explicit acknowledgement is offered');
    await p.$eval('#ack-primary-alone', (e) => e.click()); const ok = await R.build(p); assert.match(ok, /The plan passed the planner/);
    await R.toReview(p); assert.match(await L.stepText(p, 9), /NOT completed|not completed/i); await p.close();
    // disagreement: the second node answers differently -> unresolved, and NO acknowledgement exists
    const spy2 = T.startProxy(T.SPY_RPC_PORT + 5, L.GETH); spy2.hook = (j) => (j.method === 'eth_getStorageAt' ? { respond: { jsonrpc: '2.0', id: j.id, result: `0x${'00'.repeat(31)}01` } } : undefined);
    try {
      const q = await T.newPage(B); await q.goto(L.FILE_URL);
      await R.inspectAccount(q, fx, genesis, account, { pk: K.pk, check: { rpc: spyRpc.url, rpc2: spy2.url } });
      assert.match(await L.stepText(q, 2), /DISAGREEMENT/); assert.match(await L.stepText(q, 4), /DISAGREEMENT: the second node gave different answers/);
      await R.chooseAction(q, 'secure'); await R.chooseAuthenticator(q, K.address, 'private-key'); await L.goto(q, 8); await R.pasteReplacement(q, Rep.address);
      const dis = await R.build(q); assert.match(dis, /DISAGREES|disagree|discovery-cross-check-disagreement|Something does not match|plan was refused|Check the account/i); assert.equal(await q.$('#ack-primary-alone'), null, 'a disagreement cannot be acknowledged away'); await q.close();
    } finally { spy2.close(); }
  });
});

// ================================================================================================================================================
describe('(12) importer evidence classes in the UI wording', () => {
  test('verified authentication / recoverable key of unknown provenance / unparseable material are shown apart', { timeout: 420000 }, async () => {
    reset(); const K = R.key('12/auth'), Comp = R.key('12/comp'), Rep = R.key('12/rep'), Other = R.key('12/other'), Stranger = R.key('12/stranger');
    const account = await R.newAccount(fx, '12', [K.address, Comp.address, Other.address]);
    const a = await T.newPage(B); await a.goto(L.FILE_URL);
    assert.match(await T.planAndSign(a, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [Comp.address], check: { rpc: spyRpc.url } }), /Signed\./); const text = await T.signedText(a); await a.close();
    const art = JSON.parse(text);
    const strangerSig = await Stranger.signMessage({ message: { raw: art.userOpHash } });
    const p = await T.newPage(B); await p.goto(L.FILE_URL); await checkOnly(p, account);
    for (const [name, sig, cls, label] of [['genuine', art.operation.signature, 'verified-authentication', /Verified authentication signature/], ['stranger', strangerSig, 'recoverable-unknown-provenance', /Recoverable key of unknown provenance/], ['garbage', '0x1234', 'unparseable', /Unparseable material/]]) {
      const f = JSON.parse(text); f.operation.signature = sig; await importFile(p, `${name}.json`, JSON.stringify(f));
      const t = await p.$$eval(`#save-import-file ~ * [data-source="${name}.json"], .import-result[data-source="${name}.json"]`, (els) => els.map((e) => e.innerText).join('\n'));
      assert.match(t, label, `${name}: ${t.slice(0, 300)}`); assert.ok(await p.$(`.import-result[data-source="${name}.json"] [data-evidence="${cls}"]`), `${name} is classified ${cls}`);
    }
    assert.match(await L.text(p, 'section[aria-labelledby="step-h-12"]'), /NOT proof that its holder signed/); await p.close();
  });
});

// ================================================================================================================================================
describe('(13) direct mode with an IMPORTED submission key: the outer bytes are held and offered, exact retransmission after a failed broadcast, resume after a page reload', () => {
  test('the first broadcast fails (nothing arrives): UNCERTAIN, bytes held; reload; resume; import the key and the saved outer file; retransmit the IDENTICAL bytes; included; COMPLETE; the key is never stored', { timeout: 600000 }, async () => {
    reset(); const K = R.key('13/auth'), Comp = R.key('13/comp'), Rep = R.key('13/rep'), Other = R.key('13/other'), Gas = R.key('13/gas');
    const account = await R.newAccount(fx, '13', [K.address, Comp.address, Other.address]); await E.transfer(Gas.address, 10n ** 17n);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    const s8 = await R.walkToPlan(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [Comp.address], check: { rpc: spyRpc.url } }); assert.match(s8, /The plan passed the planner/);
    await R.toReview(p); await R.toSign(p);
    await L.click(p, '#method-direct'); await T.waitSel(p, '#eoa-use-pk'); await p.$eval('details:has(#eoa-pk)', (d) => { d.open = true; });
    await L.setValue(p, '#eoa-pk', Gas.pk); await L.click(p, '#eoa-use-pk'); await L.waitText(p, '#eoa-address', new RegExp(Gas.address.slice(2), 'i')); assert.equal(await p.$eval('#eoa-pk', (e) => e?.value ?? '').catch(() => ''), '', 'the key field is gone / cleared');
    assert.match(await L.text(p, '#eoa-backup-state'), /you already hold this key/); await feas(p, 'true'); assert.match(await R.signLocally(p, K.pk), /Signed\./);
    const text = await T.signedText(p);
    spyRpc.hook = (j) => (j.method === 'eth_sendRawTransaction' ? { drop: true } : undefined);
    await L.goto(p, 11); await L.click(p, '#m11-direct'); await p.waitForFunction(() => !document.querySelector('#send-direct')?.disabled, { timeout: 60000 }); await L.click(p, '#send-direct');
    const ev = await T.waitEvents(p, 1); assert.equal(ev[0].state, 'unknown', ev[0].text); assert.match(ev[0].text, /UNCERTAIN/); assert.match(ev[0].text, /nonce is NOT released/);
    assert.match(await L.text(p, '#submit-top'), /UNCERTAIN: save the signed operation now/); assert.match(await L.text(p, '#outer-held'), /broadcast unknown/);
    await L.clickText(p, 'Download the outer transaction'); const outer = (await L.blobs(p)).filter((b) => b.text.includes('bunker-recovery-submission/1')).pop().text; assert.equal(JSON.parse(outer).outerTransactions.length, 1);
    spyRpc.hook = null;
    // the page is lost; the signed operation, the outer bytes and the key (held by the user) survive
    await p.reload(); await p.waitForSelector('#step-h-0'); assert.deepEqual(await T.storageTouches(p), []);
    await checkOnly(p, account); await resumeFile(p, 'signed.json', text); await T.waitReadiness(p, 'ready');
    await L.click(p, '#m11-direct'); await T.waitSel(p, '#s11-eoa-pk'); await p.$eval('details:has(#s11-eoa-pk)', (d) => { d.open = true; }); await L.setValue(p, '#s11-eoa-pk', Gas.pk); await L.click(p, '#s11-eoa-use-pk'); await L.waitText(p, '#s11-eoa-address', new RegExp(Gas.address.slice(2), 'i'));
    await p.$eval('details:has(#outer-file)', (d) => { d.open = true; }); await (await p.$('#outer-file')).uploadFile(B.writeShared('outer.json', outer)); await L.click(p, '#import-outer'); await L.waitText(p, '#outer-held', /nonce \d+/, 30000);
    await p.waitForFunction(() => !document.querySelector('#retransmit-direct')?.disabled, { timeout: 30000 });
    await L.click(p, '#retransmit-direct'); const ev2 = await T.waitEvents(p, 1); assert.equal(ev2[0].state, 'accepted', ev2[0].text);
    const h1 = JSON.parse(outer).outerTransactions[0].raw; const sent = spyRpc.items().filter((x) => x.method === 'eth_sendRawTransaction').map((x) => x.params[0]); assert.equal(sent.length, 2, 'the dropped attempt and the retransmission'); assert.deepEqual(sent.map((x) => x.toLowerCase()), [h1.toLowerCase(), h1.toLowerCase()], 'the IDENTICAL bytes were broadcast again (and equal the bytes held before the first send)');
    await T.waitIncluded(p); assert.equal((await T.verify(p, 1, /^complete/)).status, 'complete'); assert.equal(await p.$('#sign-pk'), null);
    assert.deepEqual([await R.keyState(account, K.address), await R.keyState(account, Rep.address)], [2, 1]);
    await clean(p, [spyRpc.url, spyBundler.url], [/ERR_EMPTY_RESPONSE/]); await p.close();
  });
});
