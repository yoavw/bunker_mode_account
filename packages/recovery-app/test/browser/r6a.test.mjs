// R6a real-Chromium evidence for the SIMPLIFIED guided interface. Same harness as R5b (own geth with the REAL EntryPoint v0.9, own REAL Rundler, recording proxies, ALL persistent storage APIs trapped, mock hardware
// doubles for Ledger/Trezor and a mock EIP-1193 wallet whose eth_sendTransaction is handed to the harness, which REALLY sends it). Headless / mock: no physical device, no real MetaMask, no public network.
// Every flow here is driven by the STRICT USER of r6lib.mjs: it clicks and types only what is visible and enabled (a hidden control, a collapsed section or a disabled button makes the test fail) and counts its actions.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEther } from 'viem';
import { E, L, R, T, guidedText, outcomeCounts, STEP_REF, text, user, visibleControls, eventually, waitFor, waitText, waitVisible, walletCalls, walletPage, wset } from './r6lib.mjs';

let fx, B, genesis, spyRpc, spyBundler; const RUN = Date.now().toString(36);
before(async () => {
  fx = await L.deployFixtures(); genesis = await L.genesisHash();
  spyRpc = T.startProxy(T.SPY_RPC_PORT, L.GETH); spyBundler = T.startProxy(T.SPY_BUNDLER_PORT, T.RUNDLER);
  B = await new L.Browser().start(); await L.sleep(800);
});
after(async () => { try { T.docker('start', T.RUNDLER_NAME); } catch { /* running */ } spyRpc?.close(); spyBundler?.close(); await B?.stop(); });
const reset = () => { spyRpc.hook = null; spyBundler.hook = null; spyRpc.clear(); spyBundler.clear(); };
const key = (label) => R.key(`r6a/${RUN}/${label}`);
const gpage = async (hw) => { const p = await T.newPage(B); if (hw) await p.evaluateOnNewDocument((c) => { window.__bunkerTestConfig = c; }, hw); await p.gotoGuided(hw ? L.TEST_FILE_URL : L.FILE_URL); return p; };
async function clean(p, allowed) {
  const urls = p.rec.requests.filter((x) => !/^(blob:|data:|about:)/.test(x) && !x.startsWith('file:///app/'));
  assert.deepEqual(urls.filter((x) => !allowed.some((a) => x.startsWith(a))), [], 'requests outside the endpoints the user typed');
  assert.deepEqual(p.rec.errors, [], 'console/page errors'); assert.deepEqual(await L.csp(p), [], 'CSP violations'); assert.deepEqual(await T.storageTouches(p), [], 'storage APIs touched');
}
/** no screen of the ordinary view may mention a numbered step of the engineering view */
const noStepRefs = async (p, where) => { const t = await guidedText(p); const m = STEP_REF.exec(t); assert.equal(m, null, `${where}: the guided view mentions "${m?.[0]}" in: ...${t.slice(Math.max(0, (m?.index ?? 0) - 80), (m?.index ?? 0) + 80)}...`); };
/** account, network, node, "Find my account": ONE action runs the identity checks AND the key lookup */
async function findAccount(u, p, account, rpc = spyRpc.url, timeout = 90000) {
  await u.click('#open-recover'); await u.type('#account', account); await u.type('#chain', '1337'); await u.type('#rpc1', rpc); await u.click('#find-account');
  await p.waitForSelector('#account-status', { timeout }); return p.$eval('#account-status', (e) => e.dataset.kind);
}
const fundedWallet = async (label, fund = parseEther('1')) => { const k = key(`wallet/${label}`); if (fund) await E.transfer(k.address, fund); return k; };

// =====================================================================================================================================================================================
describe('(A) the complete ordinary workflow: Ledger at a NON-DEFAULT account index, MetaMask pays, no Advanced mode, no hidden control', () => {
  /** The number of user ACTIONS (each click, typed field, ticked box, chosen file, chosen option) of the whole ordinary recovery below is 23. The bound is 26: a regression that adds steps (a separate check, a
   *  duplicated confirmation, a mandatory manual verification) fails this test, a small improvement does not. The count is the structural measure of simplicity; whether a person finds it simple is a separate, subjective question. */
  const MAX_ACTIONS = 26;
  test('open -> Recover my account -> account/node -> auto verify+lookup -> Ledger (index 43) -> replacement + statement -> Build -> sign -> Submit recovery with MetaMask -> auto verify -> completion with refreshed counts', { timeout: 900000 }, async () => {
    reset();
    const A = L.bunkerAccount(0, 1337, 43, 1, 2);                              // the Ledger key at account index 43 (role 1, key number 2): the ACTIVE authenticator
    const Other = key('a/other'), Comp = key('a/comp'), Rep = key('a/rep'), W = await fundedWallet('a');
    const account = await R.newAccount(fx, `r6a${RUN}a`, [A.address, Comp.address, Other.address]);
    const p = await walletPage(B, W, { name: 'MetaMask', hw: { ledger: {} } }); const u = user(p);

    // ---- stage 1: ONE action verifies the account and discovers its authorities
    assert.equal(await findAccount(u, p, account), 'verified');
    await waitText(p, '#account-result', /Account verified: 3 active keys found/);
    assert.equal(await u.sees('#g-lookup-retry'), false, 'no separate lookup button'); assert.doesNotMatch(await guidedText(p), /Look up the account/i);
    assert.equal(await p.evaluate(() => !!document.querySelector('#g-continue-1') && !document.querySelector('#g-continue-1').disabled), true, 'the lookup is done: the next stage is open');
    await noStepRefs(p, 'stage 1'); await eventually(p, () => document.querySelectorAll('#guided-view button.primary').length > 0 && [...document.querySelectorAll('#guided-view button.primary')].filter((b) => b.checkVisibility() && !b.closest('#g-nav')).length === 1, 'ONE primary action after "Find my account"'); const c1 = await visibleControls(p);
    await u.click('#g-continue-1');

    // ---- stage 2: the Ledger, account index 43 (the default 0 finds nothing, and the page says to look at the account index)
    await u.click('#m-ledger > summary');
    assert.equal(await p.$eval('#ledger-settings', (e) => e.open), false, 'the settings are collapsed'); assert.equal(await u.sees('#ledger-settings > summary'), true, 'and reachable');
    assert.match(await text(p, '#ledger-settings > summary'), /Account index/);
    await u.press('Authorize Ledger'); await waitText(p, '#m-ledger', /Authorized: /);
    await u.press('Read addresses from the Ledger'); await waitVisible(p, '#ledger-none-active');
    const none = await text(p, '#ledger-further'); assert.match(none, /another account index/); assert.match(none, /Looking further does not help when the account index is wrong/);
    assert.equal(await p.$eval('#ledger-settings', (e) => e.open), true, 'the settings opened themselves');
    await u.type('#ledger-index', '43'); await u.press('Read addresses from the Ledger');
    await waitVisible(p, `#auth-${R.st(A.address)}-ledger`, 90000);
    assert.match(await text(p, '#reach'), /You can reach 1 of them/); await noStepRefs(p, 'stage 2');
    await u.click(`#auth-${R.st(A.address)}-ledger`); await u.press('Continue: choose the replacement');

    // ---- stage 3: a pasted address and the statement; "Build and check the plan" is the only action (it checks the address itself and goes to the review)
    await u.type(`${R.REP} input[id$="-addr"]`, Rep.address); await u.tick(`${R.REP} input[id$="-stated"]`); await u.tick(`#ret-${R.st(Comp.address)}`);
    assert.equal(await u.sees('button', 'Check and use this address'), false, 'no separate "use this address" action in the ordinary view');
    await noStepRefs(p, 'stage 3');
    await u.press('Build and check the plan'); await waitVisible(p, '#effects', 120000);

    // ---- stage 4: the review; one approval; the submission way once; one signing action
    assert.match(await text(p, '#effects'), /To be signed by/); assert.equal(await u.sees('#g-sec-sign'), false, 'signing is not offered before the approval'); await noStepRefs(p, 'review');
    await u.press('Continue to signing'); await waitVisible(p, '#sign-button'); await noStepRefs(p, 'sign');
    assert.equal(await u.sees('#g-sec-review'), false, 'the review collapsed into a one-line summary'); assert.match(await text(p, '#g-review-line'), /Plan reviewed and approved/);
    await u.click('#method-wallet'); await u.press('Look for browser wallets'); await waitText(p, '#s10-wallet-panel', /MetaMask/); await u.press('Connect MetaMask');
    await p.waitForSelector('#s10-ext-result[data-ready="true"]', { timeout: 60000 }); await waitFor(p, () => !document.querySelector('#sign-button').disabled);
    { const seen = [...new Set(await walletCalls(p))]; assert.ok(seen.includes('eth_accounts') && seen.includes('eth_chainId') && seen.every((m) => ['eth_accounts', 'eth_chainId', 'eth_requestAccounts'].includes(m)), `before signing the wallet saw only account/network queries: ${seen}`); }
    await waitFor(p, () => document.querySelector('#sign-auth-row')?.hidden === true); assert.equal(await u.sees('#sign-auth-row'), false, 'the already authorized Ledger is not authorized a second time');
    const t0 = await text(p, '#g-sec-sign'); assert.ok(t0.indexOf('Expected message hash') < t0.indexOf('Sign with the Ledger'), 'the hash comes before the signing action');
    assert.equal((t0.match(/may forward that request/g) ?? []).length, 1, 'the disclosure appears once on the signing screen');
    await u.click('#sign-button');                                                         // -> automatic independent verification and the move to the submit screen (no click)
    await waitVisible(p, '#gs-ext-send', 120000);
    const log = (await p.evaluate(() => window.__bunkerTestLog)).filter((e) => e.fn === 'ledger.signPersonalMessage'); assert.equal(log.length, 1);
    assert.equal(await u.sees('#sign-button'), false, 'the signing controls are gone'); assert.equal(await u.sees('#g-sec-sign'), false);

    // ---- the submit screen: summary, ONE primary action, optional save, the facts of the wallet submission, the warning once
    const s = await guidedText(p); await noStepRefs(p, 'submit');
    assert.match(await text(p, '#gs-summary'), /The recovery operation is signed/); assert.match(await text(p, '#gs-state'), /Signed, not yet submitted/); assert.equal(await u.sees('.save-signed-operation'), true, 'the save action is offered');
    assert.equal((s.match(/Save the signed operation to a file/g) ?? []).length, 1, 'ONE save action'); assert.equal((s.match(/may forward that request/g) ?? []).length, 1, 'the disclosure is stated once on the submit screen');
    assert.equal(await u.sees('#method-wallet'), false, 'the submission method is not asked again'); assert.equal(await u.sees('#readiness-box'), true);
    // the primary action exists in EVERY state of the screen (while the request is being prepared it is present but disabled, with its reason): ONE of them, asserted on state, not on a moment
    await eventually(p, () => [...document.querySelectorAll('#gs-submit button.primary')].filter((b) => b.checkVisibility()).length === 1, 'exactly one visible primary submission action (also while preparing)');
    await waitVisible(p, '#gs-ext-review'); await eventually(p, () => !document.querySelector('#gs-ext-send').disabled && document.querySelectorAll('#gs-submit button.primary').length >= 1, 'the preparation finished: the primary action is enabled');
    await eventually(p, () => [...document.querySelectorAll('#gs-submit button.primary')].filter((b) => b.checkVisibility()).length === 1, 'exactly one visible primary submission action (prepared)');
    const cs = await visibleControls(p); assert.ok(cs.buttons <= 12, `the submit screen shows ${cs.buttons} buttons (bound 12): ${JSON.stringify(cs)}`); console.log(`R6a (A): submit screen controls ${JSON.stringify(cs)}; after Find ${JSON.stringify(c1)}`);
    await waitVisible(p, '#gs-ext-review'); const rv = await text(p, '#gs-ext-review');
    assert.ok(rv.toLowerCase().includes(W.address.toLowerCase()), 'gas payer'); assert.ok(rv.toLowerCase().includes(L.ENTRY_POINT.toLowerCase()), 'destination'); assert.match(rv, /Network[\s\S]*1337/);
    assert.match(rv, /Maximum fee of the recovery operation/); assert.match(rv, /Our estimate \(feasibility check only\)/); assert.match(rv, /Fee of the wallet transaction[\s\S]*Chosen by your wallet/);
    assert.equal(await p.$eval('#gs-ext-send', (e) => e.textContent), 'Submit recovery with MetaMask'); assert.equal(await p.$eval('#gs-ext-send', (e) => e.disabled), false);
    assert.equal(p.sent.length, 0, 'nothing is sent merely because the signature was produced'); assert.equal((await walletCalls(p)).includes('eth_sendTransaction'), false);
    assert.equal(await u.sees('#gs-change-method'), false); assert.equal(await u.sees('button', 'Use another way to submit'), true, 'the alternative stays available');
    await u.click('#gs-ext-send');                                                         // -> request to the wallet; automatic monitoring; automatic move to the confirmation
    await waitFor(p, () => document.querySelector('#outcome-lead')?.checkVisibility() && /Recovery successful/.test(document.querySelector('#outcome-lead').innerText), undefined, 240000);
    assert.equal(p.sent.length, 1); assert.deepEqual((await walletCalls(p)).filter((m) => m === 'eth_sendTransaction').length, 1);
    assert.deepEqual([await R.keyState(account, A.address), await R.keyState(account, Comp.address), await R.keyState(account, Rep.address), await R.keyState(account, Other.address)], [2, 2, 1, 1]);
    // ---- completion: the counts describe the state AFTER the recovery: A, Comp retired; Other, Rep active (and 3 originally active, 0 retired before)
    const c = await outcomeCounts(p); assert.equal(c.current, 'true'); assert.deepEqual([c.active, c.retired], [2, 2], c.text);
    await noStepRefs(p, 'completion'); assert.match(await text(p, '#standing-qualification'), /cannot rule out keys it never discovered/);
    // ---- the action count (the structural measure of simplicity) and the audit
    assert.ok(u.actions <= MAX_ACTIONS, `the ordinary recovery took ${u.actions} user actions (bound ${MAX_ACTIONS}):\n${u.log.join('\n')}`);
    console.log(`R6a (A): ${u.actions} user actions, ${u.retries ?? 0} re-clicks after a re-render`);
    assert.deepEqual(spyBundler.items().map((x) => x.method), [], 'no bundler was involved');
    await clean(p, [spyRpc.url]); await p.close();
  });
});

// =====================================================================================================================================================================================
describe('(B) the other ordinary paths: keystore + GENERATED replacement with verified backup + bundler (all guided, strict user)', () => {
  test('keystore recovery key, generated replacement (backup gate), bundler submission, automatic monitoring, completion', { timeout: 900000 }, async () => {
    reset();
    const K = key('b/auth'), Other = key('b/other'); const account = await R.newAccount(fx, `r6a${RUN}b`, [K.address, Other.address]);
    const { encryptKeystore } = await import('@bunker/recovery-core/replacement'); const PW = 'a long test password'; const ks = encryptKeystore(Buffer.from(K.pk.slice(2), 'hex'), PW, {}, { unsafeKdfN: 16384 }).json;
    const p = await gpage(); const u = user(p);
    assert.equal(await findAccount(u, p, account), 'verified'); await u.click('#g-continue-1');
    await u.click('#m-ks > summary'); await u.upload('#ks-file', B.writeShared('r6ab.json', ks)); await waitText(p, '#m-ks', /Valid structure/); await u.type('#ks-pw', PW); await u.press('Unlock (read its address only)');
    await waitText(p, '#m-ks', /controls 0x/, 90000); await waitVisible(p, `#auth-${R.st(K.address)}-keystore`); await u.click(`#auth-${R.st(K.address)}-keystore`); await u.press('Continue: choose the replacement');
    await u.click(`${R.REP} input[id$="-m-generated"]`); await u.press('Generate a fresh key'); await p.waitForSelector(`${R.REP} [id$="-genaddr"]`);
    const gen = await p.$eval(`${R.REP} [id$="-genaddr"]`, (e) => e.textContent); const PW2 = 'correct horse battery staple';
    await u.type(`${R.REP} input[id$="-pw1"]`, PW2); await u.type(`${R.REP} input[id$="-pw2"]`, PW2); await u.press('Create the encrypted backup file'); await waitText(p, `${R.REP} .chooser-body`, /was offered for download/, 120000);
    const ksText = (await L.blobs(p)).find((b) => b.text.includes('"crypto"') && b.text.includes('bunker-recovery-key/1')).text;
    await u.press('Build and check the plan'); await waitVisible(p, '#g-backup-pending', 120000);
    assert.equal(await u.sees('#effects'), false, 'a generated key whose backup is not verified does not move on to the review');
    await u.upload(`${R.REP} input[id$="-bk-file"]`, B.writeShared('r6abk.json', ksText)); await u.type(`${R.REP} input[id$="-bk-pw"]`, PW2); await u.press('Verify the saved backup'); await waitText(p, `${R.REP} .chooser-body`, /Backup verified/, 120000);
    await u.press('Build and check the plan'); await waitVisible(p, '#effects', 120000); assert.match(await text(p, '#effects'), /generated here/);
    await u.press('Continue to signing'); await waitVisible(p, '#sign-button');
    assert.equal(await u.sees('#method-wallet'), true, 'the submission way is chosen here, once (bundler is the default)'); assert.equal(await p.$eval('#method-bundler', (e) => e.checked), true);
    await u.upload('#sign-ks-file', B.writeShared('r6abs.json', ks)); await u.type('#sign-ks-pw', PW); await u.click('#sign-button');
    await waitVisible(p, '#send-bundler', 120000); assert.equal(await u.sees('#method-wallet'), false, 'not asked again');
    await u.type('#bundler-url', spyBundler.url); await waitFor(p, () => !document.querySelector('#send-bundler').disabled);
    assert.equal(await p.$eval('#send-bundler', (e) => e.textContent), 'Submit to the bundler');
    await u.click('#send-bundler');                                                         // -> accepted -> automatic monitoring -> automatic verification (no further click)
    await waitFor(p, () => document.querySelector('#outcome-lead')?.checkVisibility() && /Recovery successful/.test(document.querySelector('#outcome-lead').innerText), undefined, 240000);
    assert.deepEqual([await R.keyState(account, K.address), await R.keyState(account, Other.address), await R.keyState(account, gen)], [2, 1, 1]);
    const c = await outcomeCounts(p); assert.equal(c.current, 'true'); assert.deepEqual([c.active, c.retired], [2, 1], c.text);
    await noStepRefs(p, 'completion (B)'); console.log(`R6a (B): ${u.actions} user actions, ${u.retries ?? 0} re-clicks`);
    await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
});

// =====================================================================================================================================================================================
describe('(C) the confirmation counts describe the state AFTER the recovery (regression: they showed the counts of the first discovery)', () => {
  test('the recovery retires keys: "Keys now" equals the key states read from the chain; the earlier discovery counted 4 active, 0 retired', { timeout: 900000 }, async () => {
    reset();
    const K = key('c/auth'), C1 = key('c/c1'), C2 = key('c/c2'), O = key('c/other'), Rep = key('c/rep'); const account = await R.newAccount(fx, `r6a${RUN}c`, [K.address, C1.address, C2.address, O.address]);
    const p = await gpage(); const u = user(p);
    assert.equal(await findAccount(u, p, account), 'verified'); assert.match(await text(p, '#account-result'), /Account verified: 4 active keys found\./); assert.doesNotMatch(await text(p, '#account-result'), /retired/);
    await u.click('#g-continue-1'); await u.click('#m-key > summary'); await u.type('#pk', K.pk); await u.press('Use this key (read its address only)'); await waitText(p, '#m-key', /controls 0x/);
    await waitVisible(p, `#auth-${R.st(K.address)}-private-key`); await u.click(`#auth-${R.st(K.address)}-private-key`); await u.press('Continue: choose the replacement');
    await u.type(`${R.REP} input[id$="-addr"]`, Rep.address); await u.tick(`${R.REP} input[id$="-stated"]`); await u.tick(`#ret-${R.st(C1.address)}`); await u.tick(`#ret-${R.st(C2.address)}`);
    await u.press('Build and check the plan'); await waitVisible(p, '#effects', 120000); await u.press('Continue to signing'); await waitVisible(p, '#sign-button');
    // a disabled primary action shows the arrow-less cursor, never the busy one; a busy one shows the busy cursor
    const cur = await p.evaluate(() => { const b = document.createElement('button'); b.disabled = true; document.body.append(b); const a = getComputedStyle(b).cursor; b.setAttribute('aria-busy', 'true'); const c = getComputedStyle(b).cursor; b.remove(); return [a, c]; });
    assert.deepEqual(cur, ['not-allowed', 'progress']);
    await u.type('#sign-pk', K.pk); await u.click('#sign-button'); await waitVisible(p, '#send-bundler', 120000);
    assert.equal(await p.$eval('#send-bundler', (e) => e.disabled), true, 'not yet sendable: no bundler address'); assert.match(await text(p, '#gs-reason'), /Enter your bundler/); assert.equal(await p.$eval('#send-bundler', (e) => getComputedStyle(e).cursor), 'not-allowed');
    await u.type('#bundler-url', spyBundler.url); await waitFor(p, () => !document.querySelector('#send-bundler').disabled); await u.click('#send-bundler');
    await waitFor(p, () => document.querySelector('#outcome-lead')?.checkVisibility() && /Recovery successful/.test(document.querySelector('#outcome-lead').innerText), undefined, 240000);
    const all = [K, C1, C2, O, Rep]; const states = await Promise.all(all.map((k) => R.keyState(account, k.address)));
    assert.deepEqual(states, [2, 2, 2, 1, 1]);
    const c = await outcomeCounts(p); assert.equal(c.current, 'true'); assert.deepEqual([c.active, c.retired], [states.filter((x) => x === 1).length, states.filter((x) => x === 2).length]); assert.deepEqual([c.active, c.retired], [2, 3]);
    console.log(`R6a (C): ${u.actions} user actions, ${u.retries ?? 0} re-clicks: ${u.log.filter((x) => x.startsWith('(')).join(' ')}`); assert.doesNotMatch(c.text, /4 active/); await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
});

describe('(D) the account lookup is part of "Find my account": a failed or incomplete lookup is explained, can be retried, and gates the later stages', () => {
  test('the second node is unreachable: the check is incomplete, the later stages stay closed until the explicit acknowledgement; "Find my account again" without that node completes it', { timeout: 600000 }, async () => {
    reset();
    const K = key('d/auth'), O = key('d/other'); const account = await R.newAccount(fx, `r6a${RUN}d`, [K.address, O.address]);
    const p = await gpage(); const u = user(p);
    await u.click('#open-recover'); await u.type('#account', account); await u.type('#chain', '1337'); await u.type('#rpc1', spyRpc.url); await u.type('#rpc2', 'http://127.0.0.1:1'); await u.click('#find-account');
    await p.waitForSelector('#account-status', { timeout: 120000 }); assert.equal(await p.$eval('#account-status', (e) => e.dataset.kind), 'missing-data'); assert.doesNotMatch(await text(p, '#account-result'), /Account verified/);
    assert.match(await text(p, '#account-result'), /could not be completed|could not be looked up|second node/i);
    assert.equal(await p.$eval('#g-continue-1', (e) => e.disabled), true); assert.ok((await text(p, '#g-continue-reason')).length > 10, 'a reason is given next to the disabled action');
    const nav = await p.$$eval('.stages button', (b) => b.map((x) => x.disabled)); assert.deepEqual(nav.slice(0, 3), [false, true, true], 'the access and replacement stages are closed');
    assert.equal(await u.sees('#g-find-again'), true, 'a retry is offered'); await u.tick('#g-incomplete-ack'); assert.equal(await p.$eval('#g-continue-1', (e) => e.disabled), false, 'continue is possible only with the explicit acknowledgement (continuing with the first node alone)');
    await u.type('#rpc2', ''); await u.click('#find-account'); await waitFor(p, () => document.querySelector('#account-status')?.dataset.kind === 'verified');
    assert.match(await text(p, '#account-result'), /Account verified: 2 active keys found/); assert.equal(await p.$eval('#g-continue-1', (e) => e.disabled), false);
    assert.deepEqual(p.rec.errors.filter((e) => !/Failed to load resource|ERR_CONNECTION_REFUSED/.test(e)), [], 'no error besides the unreachable second node, as the browser reports it'); p.rec.errors = []; await clean(p, [spyRpc.url, 'http://127.0.0.1:1']); await p.close();
  });
  test('the lookup returns but one log block could not be read: it says so, offers "Find my account again", and continues only after the explicit acknowledgement', { timeout: 600000 }, async () => {
    reset();
    const K = key('d1b/auth'), O = key('d1b/other'); const account = await R.newAccount(fx, `r6a${RUN}d1b`, [K.address, O.address]);
    const head = Number(BigInt((await (await fetch(L.GETH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) })).json()).result)); const B0 = head - 3;
    spyRpc.hook = (j) => { if (j.method !== 'eth_getLogs') return undefined; const f = j.params?.[0]; const a = Number(BigInt(f.fromBlock)), b = Number(BigInt(f.toBlock)); return Number.isFinite(a) && Number.isFinite(b) && a <= B0 && B0 <= b ? { respond: { jsonrpc: '2.0', id: j.id, error: { code: -32000, message: 'block range unavailable' } } } : undefined; };
    const p = await gpage(); const u = user(p);
    assert.equal(await findAccount(u, p, account, spyRpc.url, 300000), 'missing-data'); assert.doesNotMatch(await text(p, '#account-result'), /Account verified/);
    assert.equal(await p.$eval('#g-continue-1', (e) => e.disabled), true); assert.match(await text(p, '#g-continue-reason'), /look again|acknowledg/i);
    assert.deepEqual((await p.$$eval('.stages button', (b) => b.map((x) => x.disabled))).slice(0, 3), [false, true, true], 'the access and replacement stages are closed');
    assert.equal(await u.sees('#g-find-again'), true, 'a retry is offered');
    await u.tick('#g-incomplete-ack'); assert.equal(await p.$eval('#g-continue-1', (e) => e.disabled), false, 'continue is possible only with the explicit acknowledgement');
    spyRpc.hook = null; await u.click('#g-find-again'); await waitFor(p, () => document.querySelector('#account-status')?.dataset.kind === 'verified', undefined, 300000);
    assert.equal(await u.sees('#g-incomplete-ack'), false); assert.match(await text(p, '#account-result'), /Account verified: 2 active keys found/); await clean(p, [spyRpc.url]); await p.close();
  });
  test('the lookup itself fails after the account was found (the node stops serving the latest block): it is explained, retried by one button, and the keys become selectable afterwards', { timeout: 600000 }, async () => {
    reset();
    const K = key('d3/auth'), O = key('d3/other'); const account = await R.newAccount(fx, `r6a${RUN}d3`, [K.address, O.address]);
    const p = await gpage(); const u = user(p); assert.equal(await findAccount(u, p, account), 'verified'); await u.click('#g-continue-1'); await u.click('#m-key > summary');
    spyRpc.hook = (j) => (j.method === 'eth_getBlockByNumber' && j.params?.[0] === 'latest' ? { respond: { jsonrpc: '2.0', id: j.id, error: { code: -32000, message: 'header not found' } } } : undefined);
    await u.type('#pk', K.pk); await u.press('Use this key (read its address only)');
    await waitVisible(p, '#g-lookup-retry', 120000); assert.match(await text(p, '#reach'), /could not be looked up/); assert.equal(await u.sees(`#auth-${R.st(K.address)}-private-key`), false, 'no signing key can be chosen without a lookup');
    spyRpc.hook = null; await u.click('#g-lookup-retry'); await waitVisible(p, `#auth-${R.st(K.address)}-private-key`, 120000); await clean(p, [spyRpc.url]); await p.close();
  });
  test('the maintainer\'s case: the account is checked, then an access method is added: the lookup is redone by itself and the signing keys are selectable (no way to end up without a lookup)', { timeout: 600000 }, async () => {
    reset();
    const K = key('d2/auth'), O = key('d2/other'); const account = await R.newAccount(fx, `r6a${RUN}d2`, [K.address, O.address]);
    const p = await gpage(); const u = user(p); assert.equal(await findAccount(u, p, account), 'verified');
    await u.click('#g-continue-1'); await u.click('#m-key > summary'); await u.type('#pk', K.pk); await u.press('Use this key (read its address only)');
    await waitVisible(p, `#auth-${R.st(K.address)}-private-key`, 90000);                     // no visit to a "look up" button: the keys became selectable by themselves
    assert.equal(await p.$eval('.stages button:nth-child(1)', (e) => e.disabled), false); await p.close();
  });
});

// =====================================================================================================================================================================================
describe('(E) recovery phrase at a non-default account index, Ledger-DERIVED replacement, local-key DIRECT submission (all guided, strict user); Trezor and phrase interfaces carry the collapsed settings', () => {
  test('mnemonic index 5, hardware-derived replacement (evidence kept), a funded imported gas key submits handleOps directly; automatic monitoring and verification', { timeout: 900000 }, async () => {
    reset();
    const M = L.bunkerAccount(0, 1337, 5, 1, 0), Other = key('e/other'), G = key('e/gas'), Fresh = L.bunkerAccount(0, 1337, 0, 1, 10);
    const account = await R.newAccount(fx, `r6a${RUN}e`, [M.address, Other.address]); await E.transfer(G.address, parseEther('1'));
    const p = await gpage({ ledger: {}, trezor: {} }); const u = user(p);
    assert.equal(await findAccount(u, p, account), 'verified'); await u.click('#g-continue-1');
    // the Trezor card carries the same collapsed settings (account index, chain, key numbers)
    await u.click('#m-trezor > summary'); assert.equal(await p.$eval('#trezor-settings', (e) => e.open), false); assert.equal(await u.sees('#trezor-settings > summary'), true); await u.click('#trezor-settings > summary'); assert.equal(await u.sees('#trezor-index'), true); assert.equal(await u.sees('#trezor-k1'), true);
    assert.equal(await u.sees('#trezor-custom'), false, 'custom paths stay in Advanced mode'); await u.click('#m-trezor > summary');
    await u.click('#m-mn > summary'); await u.type('#mn-phrase', L.MNEMONIC); await u.click('#mn-settings > summary'); await u.type('#mn-index', '5'); await u.press('Derive addresses (addresses only)');
    await waitText(p, '#m-mn', /address\(es\) derived/, 90000); await waitVisible(p, `#auth-${R.st(M.address)}-mnemonic`); await u.click(`#auth-${R.st(M.address)}-mnemonic`); await u.press('Continue: choose the replacement');
    await u.click(`${R.REP} input[id$="-m-hardware"]`); await u.press('Authorize the device'); await waitText(p, `${R.REP}`, /Authorized: /); await u.press('Derive the address on the device'); await waitText(p, `${R.REP}`, /Derived: 0x/, 90000);
    assert.match(await text(p, R.REP), new RegExp(Fresh.address.slice(2, 12), 'i'));
    await u.press('Build and check the plan'); await waitVisible(p, '#effects', 120000); assert.match(await text(p, '#effects'), /derived on your Ledger/);
    await u.press('Continue to signing'); await waitVisible(p, '#sign-button');
    await u.click('#method-direct'); await u.click('summary', 'or import a key I already have'); await u.type('#eoa-pk', G.pk); await u.click('#eoa-use-pk');
    await p.waitForSelector('#feasibility-result[data-ready="true"]', { timeout: 90000 });                       // the feasibility check ran by itself, before the recovery key is asked to sign
    await u.type('#sign-phrase', L.MNEMONIC); await u.click('#sign-button'); await waitVisible(p, '#send-direct', 120000);
    assert.equal(await u.sees('#method-direct'), false, 'the submission way is not asked again'); await waitFor(p, () => !document.querySelector('#send-direct').disabled);
    await u.click('#send-direct');
    await waitFor(p, () => document.querySelector('#outcome-lead')?.checkVisibility() && /Recovery successful/.test(document.querySelector('#outcome-lead').innerText), undefined, 240000);
    assert.deepEqual([await R.keyState(account, M.address), await R.keyState(account, Fresh.address), await R.keyState(account, Other.address)], [2, 1, 1]);
    const c = await outcomeCounts(p); assert.equal(c.current, 'true'); assert.deepEqual([c.active, c.retired], [2, 1]);
    await noStepRefs(p, 'completion (E)'); console.log(`R6a (E): ${u.actions} user actions`); await clean(p, [spyRpc.url]); await p.close();
  });
});

// =====================================================================================================================================================================================
describe('(F) the same signed operation stays available: a wallet rejection leaves it, "Use another way to submit" reuses it', () => {
  test('MetaMask rejects: the screen keeps the signed operation, shows the rejection once, and the bundler path submits the SAME operation (no new signature)', { timeout: 900000 }, async () => {
    reset();
    const K = key('f/auth'), Comp = key('f/comp'), Rep = key('f/rep'), W = await fundedWallet('f'); const account = await R.newAccount(fx, `r6a${RUN}f`, [K.address, Comp.address]);
    const p = await walletPage(B, W, { name: 'MetaMask' }); const u = user(p);
    assert.equal(await findAccount(u, p, account), 'verified'); await u.click('#g-continue-1'); await u.click('#m-key > summary'); await u.type('#pk', K.pk); await u.press('Use this key (read its address only)');
    await waitVisible(p, `#auth-${R.st(K.address)}-private-key`); await u.click(`#auth-${R.st(K.address)}-private-key`); await u.press('Continue: choose the replacement');
    await u.type(`${R.REP} input[id$="-addr"]`, Rep.address); await u.tick(`${R.REP} input[id$="-stated"]`); await u.press('Build and check the plan'); await waitVisible(p, '#effects', 120000);
    await u.press('Continue to signing'); await waitVisible(p, '#sign-button'); await u.click('#method-wallet'); await u.press('Look for browser wallets'); await waitText(p, '#s10-wallet-panel', /MetaMask/); await u.press('Connect MetaMask');
    await p.waitForSelector('#s10-ext-result[data-ready="true"]', { timeout: 60000 }); await waitFor(p, () => !document.querySelector('#sign-button').disabled);
    await u.type('#sign-pk', K.pk); await u.click('#sign-button'); await waitVisible(p, '#gs-ext-send', 120000); await waitFor(p, () => !document.querySelector('#gs-ext-send').disabled);
    await wset(p, { mode: 'reject' }); await u.click('#gs-ext-send'); await waitVisible(p, '#gs-ext-rejected');
    assert.equal(p.sent.length, 1); assert.equal(await u.sees('.save-signed-operation'), true, 'the signed operation can still be saved'); assert.equal(await R.keyState(account, K.address), 1, 'nothing executed');
    await u.press('Use another way to submit'); await u.click('#gs-m-bundler'); await u.type('#bundler-url', spyBundler.url); await waitFor(p, () => !document.querySelector('#send-bundler').disabled); await u.click('#send-bundler');
    await waitFor(p, () => document.querySelector('#outcome-lead')?.checkVisibility() && /Recovery successful/.test(document.querySelector('#outcome-lead').innerText), undefined, 240000);
    assert.deepEqual([await R.keyState(account, K.address), await R.keyState(account, Rep.address)], [2, 1]); assert.equal((await walletCalls(p)).filter((m) => /sign/i.test(m)).length, 0, 'the wallet was never asked to sign anything for Bunker');
    await p.close();
  });
});

// =====================================================================================================================================================================================
describe('(F2) rejection, then the SAME wallet is asked again with the identical signed operation (the retry the physical rehearsal performs)', () => {
  test('MetaMask rejects once; the primary action is available again, the second request carries identical calldata, is approved, and no second recovery signature is requested', { timeout: 900000 }, async () => {
    reset();
    const K = key('f2/auth'), Comp = key('f2/comp'), Rep = key('f2/rep'), W = await fundedWallet('f2'); const account = await R.newAccount(fx, `r6a${RUN}f2`, [K.address, Comp.address]);
    const p = await walletPage(B, W, { name: 'MetaMask' }); const u = user(p);
    assert.equal(await findAccount(u, p, account), 'verified'); await u.click('#g-continue-1'); await u.click('#m-key > summary'); await u.type('#pk', K.pk); await u.press('Use this key (read its address only)');
    await waitVisible(p, `#auth-${R.st(K.address)}-private-key`); await u.click(`#auth-${R.st(K.address)}-private-key`); await u.press('Continue: choose the replacement');
    await u.type(`${R.REP} input[id$="-addr"]`, Rep.address); await u.tick(`${R.REP} input[id$="-stated"]`); await u.press('Build and check the plan'); await waitVisible(p, '#effects', 120000);
    await u.press('Continue to signing'); await waitVisible(p, '#sign-button'); await u.click('#method-wallet'); await u.press('Look for browser wallets'); await waitText(p, '#s10-wallet-panel', /MetaMask/); await u.press('Connect MetaMask');
    await p.waitForSelector('#s10-ext-result[data-ready="true"]', { timeout: 60000 }); await waitFor(p, () => !document.querySelector('#sign-button').disabled);
    await u.type('#sign-pk', K.pk); await u.click('#sign-button'); await waitVisible(p, '#gs-ext-send', 120000); await waitFor(p, () => !document.querySelector('#gs-ext-send').disabled);
    // first request: rejected
    await wset(p, { mode: 'reject' }); await u.click('#gs-ext-send'); await waitVisible(p, '#gs-ext-rejected');
    assert.equal(p.sent.length, 1); assert.match(await text(p, '#gs-ext-rejected'), /rejected/); assert.equal(await R.keyState(account, K.address), 1, 'nothing executed'); assert.equal(await u.sees('.save-signed-operation'), true);
    assert.doesNotMatch(await guidedText(p), /nothing was sent/i, 'the page does not claim that nothing was sent');
    // the retry: the SAME primary action, enabled again, the same operation; approving this time
    await eventually(p, () => { const b = document.querySelector('#gs-ext-send'); return !!b && b.checkVisibility() && !b.disabled; }, 'the primary submission action is available again after the rejection');
    assert.equal(await p.$eval('#gs-ext-send', (e) => e.textContent), 'Submit recovery with MetaMask'); assert.equal(await u.sees('#sign-button'), false, 'no second signing action is offered');
    await wset(p, { mode: 'ok' }); await u.click('#gs-ext-send');
    await waitFor(p, () => document.querySelector('#outcome-lead')?.checkVisibility() && /Recovery successful/.test(document.querySelector('#outcome-lead').innerText), undefined, 240000);
    assert.equal(p.sent.length, 2, 'two requests reached the wallet'); assert.deepEqual(p.sent[0].tx.data, p.sent[1].tx.data, 'identical calldata: the same signed UserOperation'); assert.deepEqual([p.sent[0].tx.to, p.sent[0].tx.value ?? '0x0'], [p.sent[1].tx.to, p.sent[1].tx.value ?? '0x0']);
    assert.equal(p.sent[0].tx.to.toLowerCase(), L.ENTRY_POINT.toLowerCase()); assert.match(p.sent[0].tx.data, /^0x765e827f/);
    assert.deepEqual([await R.keyState(account, K.address), await R.keyState(account, Rep.address)], [2, 1]);
    assert.equal((await walletCalls(p)).filter((m) => /sign/i.test(m) && m !== 'eth_sendTransaction').length, 0, 'the wallet was never asked to sign anything for Bunker');
    assert.equal(spyBundler.items().length, 0, 'no bundler was involved'); await p.close();
  });
});

// =====================================================================================================================================================================================
describe('(G) the guided Trezor interface: account index 43 through the collapsed settings (Trezor double, safety-mode consent kept)', () => {
  test('default index finds nothing and says to check the account index; index 43 finds the active key; the Strict setting is restored and read back', { timeout: 600000 }, async () => {
    reset();
    const A = L.bunkerAccount(0, 1337, 43, 1, 2), Other = key('g/other'); const account = await R.newAccount(fx, `r6a${RUN}g`, [A.address, Other.address]);
    const p = await gpage({ trezor: {} }); const u = user(p);
    assert.equal(await findAccount(u, p, account), 'verified'); await u.click('#g-continue-1'); await u.click('#m-trezor > summary');
    assert.equal(await p.$eval('#trezor-settings', (e) => e.open), false); await u.press('Authorize Trezor'); await waitText(p, '#m-trezor', /Authorized: /);
    await u.press('Read addresses from the Trezor'); await u.press('Allow temporary Prompt mode'); await waitVisible(p, '#trezor-none-active', 90000);
    assert.match(await text(p, '#trezor-further'), /another account index/); assert.equal(await p.$eval('#trezor-settings', (e) => e.open), true);
    await u.type('#trezor-index', '43'); await u.press('Read addresses from the Trezor'); await u.press('Allow temporary Prompt mode');
    await waitVisible(p, `#auth-${R.st(A.address)}-trezor`, 90000); assert.match(await text(p, '#m-trezor'), /Strict restored|Strict was restored|restored/i);
    await noStepRefs(p, 'trezor access'); await u.click(`#auth-${R.st(A.address)}-trezor`); await clean(p, [spyRpc.url]); await p.close();
  });
});
