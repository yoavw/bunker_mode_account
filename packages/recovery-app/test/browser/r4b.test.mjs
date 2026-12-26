// R4b real-Chromium evidence (headless, docker): resume of an UNSIGNED operation after the page was closed and reopened, the structured risk presentation, the three-way completion wording (also with an
// unknown/changed implementation) and the READ-ONLY status refresh. Same harness as R3b: own geth with the REAL EntryPoint v0.9, own REAL Rundler, every service behind a recording proxy. The harness plays
// "another party" (it may sign and send); the app does only what its UI does. Headless / mock / dev chain: no physical Ledger, Trezor or wallet, no public network.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { newSession, recordExposure, serializeSession } from '@bunker/recovery-core';
import * as T from './r3lib.mjs';
const { L, R, E } = T;

let fx, B, genesis, spyRpc, spyBundler, serveNode; const SERVE_NODE = L.SERVE_URL;
before(async () => {
  fx = await L.deployFixtures(); genesis = await L.genesisHash();
  spyRpc = T.startProxy(T.SPY_RPC_PORT, L.GETH); spyBundler = T.startProxy(T.SPY_BUNDLER_PORT, T.RUNDLER);
  serveNode = L.startServe(['--rpc', spyRpc.url, '--bundler', spyBundler.url, '--allow-submit', '--submit-rpc', spyRpc.url]);
  B = await new L.Browser().start(); await L.sleep(800);
});
after(async () => { try { T.docker('start', T.RUNDLER_NAME); } catch { /* already running */ } serveNode?.close(); spyRpc?.close(); spyBundler?.close(); await B?.stop(); });

const reset = () => { spyRpc.hook = null; spyBundler.hook = null; spyRpc.clear(); spyBundler.clear(); };
async function clean(p, allowed, injected = []) {
  const urls = p.rec.requests.filter((u) => !/^(blob:|data:|about:)/.test(u) && !u.startsWith('file:///app/'));
  assert.deepEqual(urls.filter((u) => !allowed.some((a) => u.startsWith(a))), [], 'requests outside the endpoints the user typed (or the serving origin)');
  assert.deepEqual(p.rec.errors.filter((e) => !injected.some((r) => r.test(e))), [], 'console/page errors'); assert.deepEqual(await L.csp(p), [], 'CSP violations'); assert.deepEqual(await T.storageTouches(p), [], 'storage APIs touched');
}
const modes = { file: { url: L.FILE_URL, rpc: () => spyRpc.url, bundler: () => spyBundler.url, allowed: () => [spyRpc.url, spyBundler.url] }, node: { url: SERVE_NODE, rpc: () => '/rpc', bundler: () => '', allowed: () => [SERVE_NODE] } };
const stepOf = (n) => `section[aria-labelledby="step-h-${n - 1}"]`;
const sessionWith = (account, address, kind = 'signed', plan = 'ab') => serializeSession(recordExposure(newSession(account, 1337, { genesisHash: genesis, entryPoint: L.ENTRY_POINT, factory: fx.factory }), { address, account, chainId: 1337, planHash: `0x${plan.repeat(32)}`, kind, source: 'test import' }));
const importFile = async (p, name, text) => { await L.goto(p, 13); await (await p.$('#save-import-file')).uploadFile(B.writeShared(name, text)); await R.clickVisible(p, 'Verify and import'); await L.sleep(1500); };
const checkOnly = (p, account, o = {}) => L.checkAccount(p, { account, factory: fx.factory, genesis, rpc: spyRpc.url, ...o });

/** the FIRST session: plan with an offline authority and export the UNSIGNED package; the page is then closed (everything in memory is gone) */
async function exportUnsigned(account, K, Rep, o = {}) {
  const p = await T.newPage(B); await p.goto(L.FILE_URL);
  await R.inspectAccount(p, fx, genesis, account, { check: { rpc: spyRpc.url } });
  await R.chooseAction(p, 'secure'); await L.goto(p, 7); await p.$eval('#offline-address', (e, a) => { e.value = a; }, K.address); await L.click(p, '#auth-offline'); await L.goto(p, 8);
  await R.pasteReplacement(p, Rep.address); for (const r of o.retire ?? []) await L.click(p, `#ret-${R.st(r)}`);
  const b8 = await R.build(p); assert.match(b8, /The plan passed the planner/, b8.slice(0, 300)); await R.toReview(p); const hash = await L.text(p, '#review-userophash'); await R.toSign(p);
  await L.click(p, '#export-unsigned'); await L.waitText(p, stepOf(10), /Your INTENT was recorded first/);
  const unsigned = R.opBlob(await L.blobs(p), false); assert.ok(unsigned); assert.equal(JSON.parse(unsigned).operation.signature, undefined);
  await p.close(); return { unsigned, hash, planHash: JSON.parse(unsigned).plan.planHash };
}
const statementOf = (account, K, Rep, hash, planHash, retire = []) => `I reviewed operation ${hash.toLowerCase()} (plan ${planHash.toLowerCase()}) for account ${account.toLowerCase()} on chain 1337 and authorize ONE signature by ${K.address.toLowerCase()} that retires it, activates ${Rep.address.toLowerCase()}, adds none and retires ${retire.map((a) => a.toLowerCase()).join(',') || 'none'}`;
const resumeGo = async (p, name, text) => { await L.goto(p, 10); await (await p.$('#resume-unsigned-file')).uploadFile(B.writeShared(name, text)); await L.click(p, '#resume-unsigned-go'); };
const viewText = (p) => L.text(p, '#resume-unsigned-view');
const waitView = (p, re, timeout = 90000) => L.waitText(p, '#resume-unsigned-view', re, timeout);
const personalSigns = async (p) => (await R.mockCalls(p)).filter((m) => m === 'personal_sign').length;
const READ_ONLY = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getBlockByHash', 'eth_getLogs', 'eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_getTransactionCount', 'eth_call', 'eth_getCode', 'eth_getStorageAt', 'eth_getBalance', 'eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_feeHistory', 'eth_getUserOperationReceipt', 'eth_getUserOperationByHash', 'net_version', 'web3_clientVersion']);

// ================================================================================================================================================
describe('(R4b-1) resume an UNSIGNED operation after closing and reopening the page: no original session, no storage', () => {
  for (const mode of ['file', 'node']) {
    test(`${mode}: export unsigned -> page closed -> NEW page: check account only -> discovery + verification in the resume panel -> review -> explicit authorization -> sign -> submit -> COMPLETE`, { timeout: 600000 }, async () => {
      reset(); const M = modes[mode]; const K = R.key(`r1${mode}/auth`), Comp = R.key(`r1${mode}/comp`), Rep = R.key(`r1${mode}/rep`), Other = R.key(`r1${mode}/other`);
      const account = await R.newAccount(fx, `r1${mode}`, [K.address, Comp.address, Other.address]);
      const x = await exportUnsigned(account, K, Rep, { retire: [Comp.address] });
      const p = await T.newPage(B); await p.goto(M.url);
      // before the account is checked: the panel says what to enter (the file is read offline, never trusted) and does nothing else
      await resumeGo(p, 'unsigned.json', x.unsigned); await L.waitText(p, stepOf(10), /Check the account first/); assert.match(await L.stepText(p, 10), new RegExp(account.slice(2), 'i')); assert.match(await L.stepText(p, 10), /chain 1337/);
      await L.checkAccount(p, { account, factory: fx.factory, genesis, rpc: M.rpc() });                      // steps 1 and 2 only: no discovery, no key, no wallet, no original session
      assert.equal(await p.$('#sign-button'), null, 'there is no signing control before the authorization');
      reset(); await resumeGo(p, 'unsigned.json', x.unsigned); await waitView(p, /Verified and ready for your review/);
      const v = await viewText(p);
      assert.match(v, /read at block \d+/, 'the discovery ran in the panel'); assert.match(v, /active afterwards/); assert.match(v, new RegExp(Other.address.slice(2), 'i'), 'the lock-out analysis lists the authority that stays active');
      assert.match(v, /possibly exposed: the package was exported|yes: the package was exported/); assert.match(v, /Discovery:/); assert.doesNotMatch(v, /lock-out analysis was NOT repeated|was not re-run for a resumed artifact/i);
      const op = await L.text(p, '#resume-operation'); assert.match(op, new RegExp(K.address.slice(2), 'i')); assert.match(op, new RegExp(Rep.address.slice(2), 'i')); assert.match(op, new RegExp(Comp.address.slice(2), 'i'));
      assert.equal((await L.text(p, '#resume-statement')).trim(), statementOf(account, K, Rep, x.hash, x.planHash, [Comp.address]), 'the exact authorization statement of the reviewed operation');
      for (const q of ['binding', 'contents']) assert.match(await p.$eval(`#resume-unsigned-view [data-q="${q}"]`, (e) => e.textContent), /yes/);
      // nothing was signed or requested so far; the signing controls stay absent until the authorization is given
      assert.equal(await p.$('#sign-button'), null); const before = spyBundler.methods().length; assert.equal(before, 0, 'the bundler was not contacted');
      await L.click(p, '#resume-continue'); await L.waitText(p, '#resume-authorization .live', /Tick the authorization first/, 10000);
      await p.$eval('#resume-authorize', (e) => e.click()); await L.click(p, '#resume-continue'); await L.waitText(p, '#resume-unsigned-view', /Choose how you will sign|Authorized for ONE signing action/, 10000);
      await p.select('#resume-signer', '1'); await L.click(p, '#resume-continue'); await L.waitText(p, stepOf(10), /Authorized for ONE signing action/, 10000);
      assert.match(await L.stepText(p, 10), /Signing authority: /); assert.equal(await p.$eval('#sign-button', (e) => e.disabled), false);
      await L.setValue(p, '#sign-pk', K.pk); await L.click(p, '#sign-button'); const out = await R.signButtonWait(p, /Signed\.|refused|Uncertain|Declined/); assert.match(out, /Signed\./, out);
      assert.equal(await R.keyState(account, K.address), 1, 'nothing has been sent: the authority is still active');
      await T.toSubmit(p); if (M.bundler()) await T.setBundler(p, M.bundler());
      assert.match(await L.text(p, '#next-box'), /Send to the bundler/);
      await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted'); assert.match(await L.text(p, '#next-box'), /Check the status/);
      await T.waitIncluded(p); assert.match(await L.text(p, '#next-box'), /verify the result/);
      const done = await T.verify(p, 1, /^complete/); assert.equal(done.status, 'complete');
      assert.deepEqual([await R.keyState(account, K.address), await R.keyState(account, Comp.address), await R.keyState(account, Other.address), await R.keyState(account, Rep.address)], [2, 2, 1, 1]);
      const sig = T.sigOf(await T.signedText(p)); assert.deepEqual([...new Set(T.sigSightings(spyBundler, sig))], ['eth_sendUserOperation']); assert.deepEqual(T.sigSightings(spyRpc, sig), []);
      await clean(p, M.allowed()); await p.close();
    });
  }
  test('refusals never reach a signer: stale (nonce consumed), tampered, foreign chain, already signed, and a verdict that is not reviewable offers no authorization', { timeout: 600000 }, async () => {
    reset(); const K = R.key('r1x/auth'), Comp = R.key('r1x/comp'), Rep = R.key('r1x/rep'), Other = R.key('r1x/other'), Cn = R.key('r1x/cn');
    const account = await R.newAccount(fx, 'r1x', [K.address, Comp.address, Other.address]);
    const x = await exportUnsigned(account, K, Rep, { retire: [Comp.address] });
    const p = await T.newPage(B); await p.goto(L.FILE_URL); await checkOnly(p, account);
    // tampered calldata -> invalid
    const bad = JSON.parse(x.unsigned); bad.operation.callData = bad.operation.callData.slice(0, -2) + (bad.operation.callData.endsWith('00') ? '01' : '00');
    await resumeGo(p, 'bad.json', JSON.stringify(bad)); await waitView(p, /INVALID/); assert.equal(await p.$('#resume-authorize'), null); assert.equal(await p.$('#sign-button'), null);
    // foreign chain binding -> invalid, never signed
    const f = JSON.parse(x.unsigned); f.binding.chainId = 1; await resumeGo(p, 'foreign.json', JSON.stringify(f)); await waitView(p, /INVALID/); assert.match(await viewText(p), /another chain identity|foreign evidence/); assert.equal(await p.$('#resume-authorize'), null);
    // a signed artifact is not an unsigned package
    const sg = JSON.parse(x.unsigned); sg.operation.signature = `0x${'11'.repeat(64)}20`; await resumeGo(p, 'signed.json', JSON.stringify(sg)); await waitView(p, /already carries a signature|INVALID/); assert.equal(await p.$('#resume-authorize'), null);
    // the nonce is consumed by another operation (lane 0) after the export -> stale, with the reason; no authorization offered
    const up = await E.rotateOnLane({ account, signer: Other, next: Cn.address, calls: [], lane: 0n }); assert.equal(up.ops[0].success, true);
    await resumeGo(p, 'unsigned.json', x.unsigned); await waitView(p, /STALE/); assert.match(await viewText(p), /operation counter has moved on|stale-nonce/); assert.equal(await p.$('#resume-authorize'), null); assert.equal(await p.$('#sign-button'), null);
    await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
});

// ================================================================================================================================================
describe('(R4b-2) structured risk presentation: a short main warning, the address and the evidence in an expandable section, an explicit confirmation bound to the CURRENT binding', () => {
  test('resume with exposure evidence on the replacement: plain warning, details, a wallet signs only after the explicit confirmation; new evidence makes the earlier confirmation stale (nothing is signed)', { timeout: 600000 }, async () => {
    reset(); const K = R.key('r2/auth'), Comp = R.key('r2/comp'), Rep = R.key('r2/rep'), Other = R.key('r2/other');
    const account = await R.newAccount(fx, 'r2', [K.address, Comp.address, Other.address]);
    const x = await exportUnsigned(account, K, Rep, { retire: [Comp.address] });
    const p = await B.page(R.WALLET, { accounts: [K.address], other: Other.address }, [L.INIT_BLOBS, T.NO_STORAGE]); await p.exposeFunction('__harnessSign', R.harnessSigner([K])); p.rec.posts = [];
    await p.goto(L.FILE_URL); await checkOnly(p, account); await R.connectWallet(p);
    await importFile(p, 'evidence.json', sessionWith(account, Rep.address));
    await resumeGo(p, 'unsigned.json', x.unsigned); await waitView(p, /risk needs your explicit confirmation/);
    // the MAIN warning is short and plain and does not carry the address or the evidence
    const main = await p.$eval('#resume-authorization .risk > .notice', (e) => e.innerText);
    assert.match(main, /may already be exposed/); assert.match(main, /may already have been exposed/); assert.match(main, /weaken the protection Bunker gives/); assert.match(main, /another fresh address is preferable/); assert.ok(main.length < 330, `the main warning is short (${main.length})`);
    assert.doesNotMatch(main, new RegExp(Rep.address.slice(2), 'i')); assert.doesNotMatch(main, /exported-for-external-signing|alternative-digest|recoverable-unknown/);
    // the expandable section: full address, evidence in plain words, the exact binding
    assert.equal(await p.$eval('#resume-authorization .risk-details', (e) => e.open), false, 'collapsed by default');
    const det = await p.$eval('#resume-authorization .risk-details', (e) => e.textContent); assert.match(det, new RegExp(Rep.address.slice(2), 'i')); assert.match(det, /a signature by this key over an operation was seen or imported/);
    const stmt = await p.$eval('#resume-authorization .risk-statement', (e) => e.textContent);
    assert.equal(stmt, `I confirm that ${Rep.address.toLowerCase()} has recorded signing exposure (signed on ${account.toLowerCase()}@1337), that state 0 does not prove it is unexposed, and that I still choose to authorize it`, 'the binding is unchanged');
    // authorization without confirming the risk is refused in the page; the wallet is never asked
    await p.$eval('#resume-authorize', (e) => e.click()); await p.select('#resume-signer', '0'); await L.click(p, '#resume-continue'); await L.waitText(p, '#resume-authorization', /Confirm the risk of every listed authority first/, 10000);
    assert.equal(await personalSigns(p), 0); assert.equal(await p.$('#sign-button'), null);
    await p.$eval('#resume-authorization .risk-confirm', (e) => e.click()); await L.click(p, '#resume-continue'); await L.waitText(p, stepOf(10), /Authorized for ONE signing action/, 10000);
    assert.equal(await personalSigns(p), 0, 'authorized, but the wallet is asked only when the sign button is pressed');
    // NEW evidence arrives after the confirmation: the confirmed binding is stale -> refused before the wallet is touched
    await importFile(p, 'evidence2.json', sessionWith(account, Rep.address, 'exported-for-external-signing', 'cd')); await L.goto(p, 10);
    await L.click(p, '#sign-button'); const refused = await R.signButtonWait(p, /refused|Signed\./); assert.match(refused, /refused before any signature was requested/); assert.match(refused, /resume-risk-unconfirmed|exact current binding/);
    assert.equal(await personalSigns(p), 0, 'the wallet was NOT asked with a stale confirmation');
    // verify again: the binding changed; confirm the NEW one; now the wallet signs exactly once
    await resumeGo(p, 'unsigned.json', x.unsigned); await waitView(p, /risk needs your explicit confirmation/);
    const stmt2 = await p.$eval('#resume-authorization .risk-statement', (e) => e.textContent); assert.notEqual(stmt2, stmt); assert.match(stmt2, /exported-for-external-signing on .*signed on/s);
    await p.$eval('#resume-authorize', (e) => e.click()); await p.select('#resume-signer', '0'); await p.$eval('#resume-authorization .risk-confirm', (e) => e.click()); await L.click(p, '#resume-continue'); await L.waitText(p, stepOf(10), /Authorized for ONE signing action/, 10000);
    const hashText = await p.$eval(stepOf(10), (e) => e.textContent); assert.match(hashText, /How to compare what your device shows/); assert.match(hashText, /canonical UserOperation hash/); assert.match(hashText, /32 raw bytes/); assert.match(hashText, /EIP-191 digest/); assert.match(hashText, /may render the 32 bytes/);
    await L.click(p, '#sign-button'); assert.match(await R.signButtonWait(p, /Signed\.|refused|Uncertain|Declined/), /Signed\./); assert.equal(await personalSigns(p), 1);
    assert.deepEqual(await p.evaluate(() => window.__banned ?? []), [], 'no forbidden wallet method'); assert.equal(await R.keyState(account, K.address), 1, 'nothing was submitted');
    await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
  test('the informed override of a prepared plan (step 10) uses the same presentation, and signing happens only after the explicit override', { timeout: 420000 }, async () => {
    reset(); const K = R.key('r2b/auth'), Rep = R.key('r2b/rep'), Other = R.key('r2b/other');
    const account = await R.newAccount(fx, 'r2b', [K.address, Other.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    assert.match(await R.walkToPlan(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [], check: { rpc: spyRpc.url } }), /The plan passed the planner/); await R.toReview(p); await R.toSign(p);
    await importFile(p, 'evidence.json', sessionWith(account, Rep.address)); await L.goto(p, 10);
    assert.match(await R.signLocally(p, K.pk), /refused before any signature was requested/); assert.ok(await p.$('#override-form'));
    const main = await p.$eval('#override-form .notice', (e) => e.innerText); assert.match(main, /may already have been exposed/); assert.match(main, /another fresh address is preferable/); assert.doesNotMatch(main, new RegExp(Rep.address.slice(2), 'i'));
    assert.match(await p.$eval('#override-form .risk-details', (e) => e.textContent), new RegExp(Rep.address.slice(2), 'i'));
    await p.$eval(`#ov-${R.st(Rep.address)}`, (e) => e.click()); await L.setValue(p, '#ov-reason', 'I control this key'); await L.clickText(p, 'Record this override for the next signing action'); await L.waitText(p, '#override-form', /Override recorded for the NEXT signing action only/, 10000);
    assert.match(await R.signLocally(p, K.pk), /Signed\./); await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
});

// ================================================================================================================================================
describe('(R4b-3) completion wording: three separate statements; an unknown or changed implementation does not assert the present state', () => {
  test('(a) executed and verified, (b) depth reached / not reached, (c) node-reported finality; a depth is never called finality; after an implementation upgrade the status is distinct and the present state is NOT asserted', { timeout: 720000 }, async () => {
    reset(); const K = R.key('r3/auth'), Comp = R.key('r3/comp'), Rep = R.key('r3/rep'), Other = R.key('r3/other'), Cn = R.key('r3/cn');
    const account = await R.newAccount(fx, 'r3', [K.address, Comp.address, Other.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    assert.match(await T.planAndSign(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [Comp.address], check: { rpc: spyRpc.url } }), /Signed\./);
    await T.toSubmit(p); await T.setBundler(p, spyBundler.url); await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted'); await T.waitIncluded(p);
    // a requirement of 100000 blocks cannot be reached: executed and verified, but the DEPTH is not reached; finality is a separate line
    let v = await T.verify(p, 100000, /^complete-awaiting-confirmations$/); assert.equal(v.status, 'complete-awaiting-confirmations');
    assert.match(await T.fact(p, 'observed'), /yes/); assert.match(await T.fact(p, 'confirmations'), /not reached/); assert.match(await T.fact(p, 'confirmations'), /of 100000 required/); assert.match(await T.fact(p, 'confirmations'), /not finality/);
    assert.doesNotMatch(await T.fact(p, 'confirmations'), /finalized|finalised/i, 'a depth is never called finality');
    assert.match(await T.fact(p, 'finality'), /finalized tag/); assert.match(await T.fact(p, 'finality'), /safe tag/); assert.match(await T.fact(p, 'finality'), /never derived from the confirmation depth/);
    const labels = await p.$$eval('#completion-box .completion h4 + dl dt', (es) => es.map((e) => e.textContent)); assert.ok(labels.some((t) => /^\(a\) /.test(t)) && labels.some((t) => /^\(b\) /.test(t)) && labels.some((t) => /^\(c\) /.test(t)), labels.join('|'));
    v = await T.verify(p, 1, /^complete$/); assert.equal(v.status, 'complete'); assert.match(await T.fact(p, 'confirmations'), /reached/); assert.match(await T.fact(p, 'observed'), /yes/);
    assert.match(await T.fact(p, 'retired'), /yes/); assert.match(await T.fact(p, 'replacement'), /yes/); assert.equal(await p.$('#present-not-asserted'), null);
    assert.match(v.text, /No claim of exclusive control/); assert.doesNotMatch(v.text, /exclusive control of the account|you are safe|is now secure|block is FINALIZED/i);
    // the implementation changes AFTER the inclusion (another party upgrades the account to an unrecognised implementation): history is reported, the present state is not asserted
    const up = await E.rotateOnLane({ account, signer: Other, next: Cn.address, calls: [E.upgradeCall(account, fx.badImpl)], lane: 1n }); assert.equal(up.ops[0].success, true);
    v = await T.verify(p, 1, /^implementation-unknown-or-changed$/); assert.equal(v.status, 'implementation-unknown-or-changed');
    assert.match(await L.text(p, '#present-not-asserted'), /Not asserted/); assert.match(await L.text(p, '#present-not-asserted'), /implementation changed after the inclusion/);
    assert.match(await T.fact(p, 'included'), /yes/); assert.match(await T.fact(p, 'execution'), /executed successfully/); assert.match(await T.fact(p, 'outer'), /success/, 'the historical inclusion stays visible');
    for (const id of ['retired', 'replacement', 'intended']) { const t = await T.fact(p, id); assert.match(t, /not asserted/, id); assert.doesNotMatch(t, /\byes\b/, id); }
    assert.match(await T.fact(p, 'observed'), /no/); assert.match(v.text, /Historical inclusion/); assert.match(v.text, /Included, but the present state is NOT asserted/); assert.equal(await p.$('#still-active'), null, 'no present authority listing is asserted');
    assert.doesNotMatch(v.text, /No claim of exclusive control[\s\S]*is now secure/); assert.match(v.text, /No claim of exclusive control/);
    await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
});

// ================================================================================================================================================
describe('(R4b-4) optional read-only status refresh: it never signs, sends, retransmits, replaces fees or plans anything, whatever the status becomes', () => {
  test('enabled after an UNCERTAIN submission: reads only; the status changes (unknown, pending, unavailable, stale nonce) and nothing is ever done; it stops when disabled and when the page leaves the step', { timeout: 600000 }, async () => {
    reset(); const K = R.key('r4/auth'), Comp = R.key('r4/comp'), Rep = R.key('r4/rep'), Other = R.key('r4/other'), Cn = R.key('r4/cn');
    const account = await R.newAccount(fx, 'r4', [K.address, Comp.address, Other.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    assert.match(await T.planAndSign(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [Comp.address], check: { rpc: spyRpc.url } }), /Signed\./);
    await T.toSubmit(p); await T.setBundler(p, spyBundler.url);
    // the send is lost: the bundler never sees it (the page reports an UNCERTAIN submission; the operation is NOT pending anywhere)
    spyBundler.hook = (j) => (j.method === 'eth_sendUserOperation' ? { drop: true } : undefined);
    await L.click(p, '#send-bundler'); const ev = await T.waitEvents(p, 1); assert.equal(ev[0].state, 'uncertain', ev[0].text);
    spyBundler.hook = null; const sendsAtStart = () => spyBundler.methods().filter((m) => /send/i.test(m)).length; assert.equal(sendsAtStart(), 1);
    // switch the refresh on (interval: 5 seconds). Record every request made from now on.
    spyRpc.clear(); spyBundler.clear();
    await p.select('#poll-interval', '5'); await L.click(p, '#poll-toggle'); await p.waitForFunction(() => Number(document.querySelector('#poll-state')?.dataset.reads) >= 2, { timeout: 60000, polling: 250 });
    assert.match(await L.text(p, '#poll-state'), /Refreshing|read at/); assert.match(await L.text(p, '#status-box'), /Not included yet/);
    // the status CHANGES while the refresh runs: the bundler says pending, then drops the connection (unavailable); the chain gets stale (another operation consumes the nonce); a bundler says "unknown"
    const waitReads = (n) => p.waitForFunction((k) => Number(document.querySelector('#poll-state')?.dataset.reads) >= k, { timeout: 60000, polling: 250 }, n);
    const r0 = await p.$eval('#poll-state', (e) => Number(e.dataset.reads));
    spyBundler.hook = (j) => (j.method === 'eth_getUserOperationByHash' ? { respond: { jsonrpc: '2.0', id: j.id, result: { userOperation: {}, entryPoint: L.ENTRY_POINT } } } : undefined); await waitReads(r0 + 2); assert.match(await L.text(p, '#status-box'), /Pending|bundler pending|knows the operation/i);
    spyBundler.hook = () => ({ drop: true }); await waitReads(r0 + 4); assert.match(await L.text(p, '#status-box'), /Bundler unavailable|unavailable/i);
    spyBundler.hook = null; const stale = await E.rotateOnLane({ account, signer: Other, next: Cn.address, calls: [], lane: 0n }); assert.equal(stale.ops[0].success, true);   // the signed operation is now stale
    await waitReads(r0 + 6); assert.equal(await p.$eval('#poll-state', (e) => e.dataset.running), 'true', 'a stale operation is not a terminal reading of the status: the refresh keeps reading and does nothing');
    // AUDIT: only read-only methods were used by the refresh; nothing was sent, signed, retransmitted, fee-replaced or continued
    const methods = [...spyRpc.methods(), ...spyBundler.methods()]; const outside = [...new Set(methods.filter((m) => !READ_ONLY.has(m)))]; assert.deepEqual(outside, [], `non read-only methods during the refresh: ${outside.join(', ')}`);
    assert.ok(methods.length > 6, 'the refresh did read'); assert.equal(spyBundler.methods().filter((m) => m === 'eth_sendUserOperation').length, 0); assert.equal(spyRpc.methods().filter((m) => /send|sign/i.test(m)).length, 0);
    assert.equal((await T.events(p)).length, 1, 'no new submission attempt appeared in "What happened"'); assert.equal(await p.$$eval('#submit-result .submit-event[data-kind="direct"]', (e) => e.length), 0);
    assert.equal(await R.keyState(account, K.address), 1, 'the recovery never ran'); assert.equal(await p.$('#override-form'), null);
    assert.equal(await p.evaluate(() => (window.__blobs ?? []).filter((b) => b.type === 'application/json').length), 0, 'no download was created by the refresh');
    // switching it OFF stops the reads at once
    await L.click(p, '#poll-toggle'); await L.sleep(1200); const afterOff = spyRpc.items().length + spyBundler.items().length; await L.sleep(11000); assert.equal(spyRpc.items().length + spyBundler.items().length, afterOff, 'no request after it was switched off');
    assert.match(await L.text(p, '#poll-state'), /Stopped: you switched it off/);
    // switch it on again and LEAVE the step: it stops
    const r1 = await p.$eval('#poll-state', (e) => Number(e.dataset.reads)); await L.click(p, '#poll-toggle'); await waitReads(r1 + 1); await L.goto(p, 12); await L.sleep(1500); const afterLeave = spyRpc.items().length + spyBundler.items().length; await L.sleep(11000); assert.equal(spyRpc.items().length + spyBundler.items().length, afterLeave, 'no request after the page left the step');
    await L.goto(p, 11); assert.match(await L.text(p, '#poll-state'), /Stopped: you left this step|Off/); assert.equal(await p.$eval('#poll-toggle', (e) => e.checked), false);
    await clean(p, [spyRpc.url, spyBundler.url], [/ERR_EMPTY_RESPONSE|ERR_CONNECTION/]); await p.close();
  });
  test('a terminal reading ends the refresh: when the operation is included the refresh stops by itself (and still sends nothing)', { timeout: 420000 }, async () => {
    reset(); const K = R.key('r4b/auth'), Comp = R.key('r4b/comp'), Rep = R.key('r4b/rep'), Other = R.key('r4b/other');
    const account = await R.newAccount(fx, 'r4b', [K.address, Comp.address, Other.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    assert.match(await T.planAndSign(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [Comp.address], check: { rpc: spyRpc.url } }), /Signed\./);
    await T.toSubmit(p); await T.setBundler(p, spyBundler.url); await p.select('#poll-interval', '5'); await L.click(p, '#poll-toggle');
    await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted');
    await p.waitForFunction(() => /Stopped: terminal state reached: included/.test(document.querySelector('#poll-state')?.textContent ?? ''), { timeout: 90000, polling: 500 });
    const n = spyRpc.items().length + spyBundler.items().length; await L.sleep(11000); assert.equal(spyRpc.items().length + spyBundler.items().length, n, 'no read after the terminal state');
    assert.equal(spyBundler.methods().filter((m) => m === 'eth_sendUserOperation').length, 1, 'the one explicit send, nothing more'); assert.equal(spyRpc.methods().filter((m) => /sendRaw|sendTransaction/.test(m)).length, 0);
    assert.equal((await T.verify(p, 1, /^complete/)).status, 'complete'); await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
});

// ================================================================================================================================================
// (R4b-5) a node that keeps only RECENT state (non-archive): the pinned block of an earlier stage must never be needed. Two fixtures: (a) a recording proxy that answers -32000 "state not available: historical state ..."
// for state reads older than N blocks behind the head (short window: a slow user is simulated with seconds), (b) the REAL non-archive geth with a wait longer than 128 blocks.
let headNow = 0n, headTimer = null;
const rpcRaw = async (method, params = []) => (await (await fetch(L.GETH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json());
const startHead = () => { headTimer = setInterval(async () => { try { headNow = BigInt((await rpcRaw('eth_blockNumber')).result); } catch { /* ignore */ } }, 300); };
const stopHead = () => { if (headTimer) clearInterval(headTimer); headTimer = null; };
const STATE_IDX = { eth_call: 1, eth_getCode: 1, eth_getBalance: 1, eth_getStorageAt: 2 };
/** state reads at a block more than `window` behind the head fail like a non-archive geth; `log` records every refusal and every served state read's age */
function retentionHook(window, log) {
  return (j) => {
    const i = STATE_IDX[j.method]; if (i === undefined) return undefined; const b = j.params?.[i];
    if (typeof b !== 'string' || !/^0x[0-9a-f]+$/i.test(b)) return undefined;
    const age = headNow - BigInt(b);
    if (age > BigInt(window)) { log.refused.push({ method: j.method, age }); return { respond: { jsonrpc: '2.0', id: j.id, error: { code: -32000, message: `state not available: historical state 0x${BigInt(b).toString(16)} is not available` } } }; }
    log.served.push(age); return undefined;
  };
}
const walkSteps = async (p, o) => {   // account, key, discovery, authority, pasted replacement, build, review, sign: with `await gap()` between EVERY stage
  await L.checkAccount(p, { account: o.account, factory: fx.factory, genesis, rpc: o.rpc }); await o.gap();
  await L.goto(p, 3); await L.setValue(p, '#pk', o.K.pk); await L.clickText(p, 'Use this key (read its address only)'); await L.waitText(p, '#m-key', /controls 0x/);
  assert.match(await L.text(p, '#m-key'), /Active in the account/, 'step 3: the address is looked up at a fresh snapshot, not "could not be read"'); assert.doesNotMatch(await L.text(p, '#m-key'), /could not be read/); await o.gap();
  await L.goto(p, 4); await L.clickText(p, 'Discover authorities (reads'); await L.waitText(p, stepOf(4), /Account verified: \d+ active key/); await o.gap();
  await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, o.K.address, 'private-key'); await L.goto(p, 8); await o.gap();
  await R.pasteReplacement(p, o.Rep.address); assert.match(await L.text(p, `${R.REP} .chooser-body`), /Passes the checks/); await o.gap();
  const b = await R.build(p); assert.match(b, /The plan passed the planner/, b.slice(0, 400)); await o.gap();
  await R.toReview(p); await o.gap(); await R.toSign(p); return R.signLocally(p, o.K.pk);
};
describe('(R4b-5) non-archive node: no stage depends on a block an earlier stage read', () => {
  before(() => startHead()); after(() => stopHead());
  test('mock retention window of 8 blocks, a delay of 12 s (> window) between EVERY stage incl. review, signing -> submission and completion; the page never needs a snapshot to survive', { timeout: 900000 }, async () => {
    reset(); const K = R.key('r5/auth'), Comp = R.key('r5/comp'), Rep = R.key('r5/rep'), Other = R.key('r5/other');
    const account = await R.newAccount(fx, 'r5', [K.address, Comp.address, Other.address]); const log = { refused: [], served: [] }; spyRpc.hook = retentionHook(8, log);
    const p = await T.newPage(B); await p.goto(L.FILE_URL); const gap = () => L.sleep(12000);
    assert.match(await walkSteps(p, { account, K, Rep, rpc: spyRpc.url, gap }), /Signed\./);
    await gap(); await T.toSubmit(p); await T.setBundler(p, spyBundler.url); await gap(); await L.click(p, '#prepare-op'); await T.waitReadiness(p, 'ready'); await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted'); await T.waitIncluded(p);
    await gap(); assert.equal((await T.verify(p, 1, /^complete/)).status, 'complete');
    assert.deepEqual(log.refused.filter((r) => r.method === 'eth_call'), [], 'no key-state read used a stale block (every stage took its own fresh snapshot)'); assert.ok(log.refused.every((r) => /getCode|getStorageAt/.test(r.method)), 'the only refusals are the optional historical read of the implementation AT the inclusion block (reported as a limitation)'); assert.ok(log.served.length > 20);
    assert.deepEqual([await R.keyState(account, K.address), await R.keyState(account, Rep.address)], [2, 1]);
    await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
  test('state expiring DURING discovery and during the eligibility check: the page discards the snapshot, retries on a fresh block automatically, and shows no "implementation unknown"; a node that never serves state gets a distinct "historical state" error with the raw text', { timeout: 600000 }, async () => {
    reset(); const K = R.key('r5b/auth'), Rep = R.key('r5b/rep'), Other = R.key('r5b/other'); const account = await R.newAccount(fx, 'r5b', [K.address, Other.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL); await L.checkAccount(p, { account, factory: fx.factory, genesis, rpc: spyRpc.url });
    let armed = 2; spyRpc.hook = (j) => { if (j.method === 'eth_call' && armed > 0 && String(j.params?.[0]?.data ?? '').startsWith('0x')) { armed--; return { respond: { jsonrpc: '2.0', id: j.id, error: { code: -32000, message: 'state not available: historical state 0x1 is not available' } } }; } return undefined; };
    await L.goto(p, 4); await L.clickText(p, 'Discover authorities (reads'); await L.waitText(p, stepOf(4), /Account verified: \d+ active key/); assert.equal(armed, 0, 'the snapshot was discarded twice and retried');
    assert.equal(await p.$('#rpc-problems'), null); assert.doesNotMatch(await L.stepTextAll(p, 4), /is classified "|key states cannot be interpreted|could not be read for/i);
    // a node that NEVER serves state: the error names the real cause with the raw node text, never "unknown implementation"
    spyRpc.hook = (j) => (STATE_IDX[j.method] !== undefined && /^0x[0-9a-f]+$/i.test(String(j.params?.[STATE_IDX[j.method]])) ? { respond: { jsonrpc: '2.0', id: j.id, error: { code: -32000, message: 'state not available: historical state is not available (test)' } } } : undefined);
    await L.goto(p, 4); await L.clickText(p, 'Discover authorities (reads'); await L.waitText(p, stepOf(4), /historical state|did not answer everything|Something went wrong/i, 90000);
    const t = await L.stepTextAll(p, 4); assert.match(t, /historical state/i); assert.match(t, /state not available/); assert.doesNotMatch(t, /Account verified: \d+ active key/);
    await clean(p, [spyRpc.url], [/./]); await p.close();
  });
  test('the REAL non-archive geth: after more than 128 blocks between the stages, every stage still works (identification, key lookup, discovery, replacement check, plan, sign, submit, verify)', { timeout: 1200000 }, async () => {
    reset(); const K = R.key('r5c/auth'), Comp = R.key('r5c/comp'), Rep = R.key('r5c/rep'), Other = R.key('r5c/other'); const account = await R.newAccount(fx, 'r5c', [K.address, Comp.address, Other.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    await L.checkAccount(p, { account, factory: fx.factory, genesis, rpc: spyRpc.url }); const id0 = BigInt((await rpcRaw('eth_blockNumber')).result);
    // precondition (evidence that the node really is non-archive): wait until the block read at identification is older than 135, then the node refuses its state
    while (BigInt((await rpcRaw('eth_blockNumber')).result) < id0 + 140n) await L.sleep(3000);
    const old = await rpcRaw('eth_getCode', [account, `0x${id0.toString(16)}`]); assert.ok(old.error && /historical state|not available|missing trie/i.test(old.error.message), `the geth refuses old state: ${JSON.stringify(old).slice(0, 200)}`);
    await L.goto(p, 3); await L.setValue(p, '#pk', K.pk); await L.clickText(p, 'Use this key (read its address only)'); await L.waitText(p, '#m-key', /controls 0x/); assert.match(await L.text(p, '#m-key'), /Active in the account/);
    await L.goto(p, 4); await L.clickText(p, 'Discover authorities (reads'); await L.waitText(p, stepOf(4), /Account verified: \d+ active key/);
    await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, K.address, 'private-key'); await L.goto(p, 8);
    await R.pasteReplacement(p, Rep.address); assert.match(await L.text(p, `${R.REP} .chooser-body`), /Passes the checks/); await L.click(p, `#ret-${R.st(Comp.address)}`);
    assert.match(await R.build(p), /The plan passed the planner/); await R.toReview(p); await R.toSign(p); assert.match(await R.signLocally(p, K.pk), /Signed\./);
    await T.toSubmit(p); await T.setBundler(p, spyBundler.url); await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted'); await T.waitIncluded(p);
    assert.equal((await T.verify(p, 1, /^complete/)).status, 'complete'); await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
});
