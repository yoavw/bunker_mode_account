// R5b real-Chromium evidence: the ORDINARY-USER (guided, five-stage) interface over the same engine. Same harness as R3b/R4b: own geth with the REAL EntryPoint v0.9, own REAL Rundler, recording proxies.
// Every page runs with ALL persistent storage APIs trapped (T.newPage). Headless / mock / dev chain: no physical Ledger, Trezor or wallet, no public network.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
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
async function clean(p, allowed) {
  const urls = p.rec.requests.filter((u) => !/^(blob:|data:|about:)/.test(u) && !u.startsWith('file:///app/'));
  assert.deepEqual(urls.filter((u) => !allowed.some((a) => u.startsWith(a))), [], 'requests outside the endpoints the user typed (or the serving origin)');
  assert.deepEqual(p.rec.errors, [], 'console/page errors'); assert.deepEqual(await L.csp(p), [], 'CSP violations'); assert.deepEqual(await T.storageTouches(p), [], 'storage APIs touched');
}
const modes = { file: { url: L.FILE_URL, rpc: () => spyRpc.url, bundler: () => spyBundler.url, allowed: () => [spyRpc.url, spyBundler.url] }, node: { url: SERVE_NODE, rpc: () => '/rpc', bundler: () => '', allowed: () => [SERVE_NODE] } };
const gpage = async (url, init) => { const p = await T.newPage(B, init ? [init] : []); await p.gotoGuided(url); return p; };
import { visible, vtext, waitVisible, waitInner, access, choose, signLocal } from './r5lib.mjs';
const waitFor = (p, fn, arg, timeout = 90000) => p.waitForFunction(fn, { timeout, polling: 250 }, arg);
import * as G from './r5lib.mjs';
const find = (p, account, o = {}) => G.find(p, account, { rpc: spyRpc.url, ...o });
describe('(1) the opening screen and the two views', () => {
  test('two prominent options, no 13-step navigation, one mode switch; #advanced opens the engineering view; state is shared', { timeout: 200000 }, async () => {
    const p = await gpage(L.FILE_URL);
    assert.ok(await visible(p, '#open-recover') && await visible(p, '#open-resume'));
    assert.match(await vtext(p, '#g-open'), /Recover my account[\s\S]*Resume a saved recovery operation/);
    assert.equal(await visible(p, '.steps'), false, 'the 13-step navigation is hidden'); assert.equal(await visible(p, '#g-nav'), false, 'stages appear after a choice');
    assert.equal(await p.evaluate(() => window.__BUNKER_TEST_HOOK__), undefined);
    await L.click(p, '#open-recover'); await waitVisible(p, '#g-nav'); assert.equal((await p.$$('.stages button')).length, 5);
    assert.deepEqual(await p.$$eval('.stages button', (b) => b.map((x) => x.textContent.replace(/^\d\. /, ''))), ['Find my account', 'Access my recovery key', 'Choose new keys and remove compromised ones', 'Review and recover', 'Confirm recovery']);
    await L.setValue(p, '#account', fx.main); await L.click(p, '#mode-toggle'); await waitVisible(p, '.steps');
    assert.equal(await p.$eval('#account', (e) => e.value), fx.main, 'the same field, the same state'); assert.equal(await visible(p, '#g-nav'), false);
    await L.click(p, '#mode-toggle'); await waitVisible(p, '#g-nav'); assert.equal(await p.$eval('#account', (e) => e.value), fx.main);
    const q = await B.page(); await q.goto(`${L.FILE_URL}#advanced`); await waitVisible(q, '.steps'); await q.close();
    await clean(p, []); await p.close();
  });
  test('account result classes: verified (one concise line), conflicting (wrong chain id), unrecognised implementation, could-not-complete (unreachable node)', { timeout: 300000 }, async () => {
    reset(); const p = await gpage(L.FILE_URL);
    assert.equal(await find(p, fx.main), 'verified');
    const t = await vtext(p, '#account-result'); assert.match(t, /Account verified: 3 active keys found, 1 retired\./); assert.ok(t.length < 330, `concise: ${t.length}`);
    assert.equal(await visible(p, '#g-continue-1'), true);
    await L.setValue(p, '#chain', '1'); await L.click(p, '#find-account'); await p.waitForFunction(() => document.querySelector('#account-status')?.dataset.kind === 'conflict', { timeout: 60000 });
    assert.equal(await p.$eval('#g-continue-1', (e) => e.disabled), true);
    await L.setValue(p, '#chain', '1337'); await L.setValue(p, '#account', fx.untrusted); await L.click(p, '#find-account'); await p.waitForFunction(() => document.querySelector('#account-status')?.dataset.kind === 'unrecognized', { timeout: 60000 });
    assert.match(await vtext(p, '#account-result'), /does not recognise/); assert.doesNotMatch(await vtext(p, '#account-result'), /Account verified/);
    await L.setValue(p, '#account', fx.main); await L.setValue(p, '#rpc1', 'http://127.0.0.1:1'); await L.click(p, '#find-account'); await p.waitForFunction(() => document.querySelector('#account-status')?.dataset.kind === 'missing-data', { timeout: 60000 });
    assert.match(await vtext(p, '#account-result'), /not a finding about the account/);
    await p.close();
  });
});

describe('(2) the straightforward path: pasted replacement through a bundler, all five stages (file:// and the local server)', () => {
  for (const mode of ['file', 'node']) {
    test(`${mode}: find, access a key, choose, review, sign, submit, confirm; success line only after on-chain verification; audit`, { timeout: 600000 }, async () => {
      reset(); const M = modes[mode];
      const K = R.key(`g1${mode}/auth`), Comp = R.key(`g1${mode}/comp`), Other = R.key(`g1${mode}/other`), Rep = R.key(`g1${mode}/rep`);
      const account = await R.newAccount(fx, `g1${mode}`, [K.address, Comp.address, Other.address]);
      const p = await gpage(M.url);
      assert.equal(await find(p, account, { rpc: M.rpc() }), 'verified'); assert.match(await vtext(p, '#account-result'), /3 active keys found/);
      await access(p, K); assert.match(await vtext(p, '#reach'), /You can reach 1 of them/);
      assert.equal(await visible(p, `#auth-${R.st(Comp.address)}-private-key`), false);
      await choose(p, Rep.address, [Comp.address]);
      const lists = await vtext(p, '#effects'); assert.match(lists, /To be signed by/); assert.ok(lists.toLowerCase().includes(Rep.address.toLowerCase())); assert.ok(lists.toLowerCase().includes(Other.address.toLowerCase()), 'the key that stays active is named');
      assert.match(lists, /Maximum fee[\s\S]*ETH/); assert.match(lists, /All active keys are equal/); assert.equal(await visible(p, '#g-sec-sign'), false, 'signing is not offered before the explicit approval');
      const out = await signLocal(p, K.pk); assert.match(out, /Signed\./); await waitVisible(p, '#gs-summary'); assert.match(await vtext(p, '#gs-summary'), /nothing has been sent to any network yet/); assert.equal(await p.evaluate(() => [...document.querySelectorAll('.save-signed-operation')].some((e) => e.offsetParent !== null)), true, 'the save offer is on the submit screen');
      assert.equal((await L.blobs(p)).filter((b) => b.text.includes('bunker-recovery-operation/1')).length, 0, 'nothing downloaded automatically');
      assert.match(await vtext(p, '#g-opstate-4'), /Signed, not yet submitted/);
      await waitVisible(p, '#g-sec-submit'); if (M.bundler()) await L.setValue(p, '#bundler-url', M.bundler());
      await p.waitForFunction(() => document.querySelector('#readiness-box .readiness')?.dataset.state === 'ready', { timeout: 90000 });
      assert.match(await vtext(p, '#bundler-dest'), /exactly this address \(including its path\): https?:\/\/[^ ]+\/?/); if (mode === 'node') assert.match(await vtext(p, '#bundler-dest'), /\/bundler\./);
      await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted');       // the status is followed and the result verified by itself
      await waitInner(p, '#outcome-lead', /Recovery successful/, 240000);
      const o = await vtext(p, '#outcome'); assert.match(o, /verified on-chain/); assert.match(o, /Newly active keys[\s\S]*Retired keys/); assert.ok(o.toLowerCase().includes(Rep.address.toLowerCase()) && o.toLowerCase().includes(Comp.address.toLowerCase()));
      assert.match(o, /Execution[\s\S]*Confirmation depth[\s\S]*Node-reported finality/); assert.match(o, /cannot rule out keys it never discovered/); assert.doesNotMatch(o, /(?<!not mean the )account is secure|exclusive control of the account|you are safe/i); assert.match(await vtext(p, '#g-opstate-5'), /Executed and verified/);
      assert.deepEqual([await R.keyState(account, K.address), await R.keyState(account, Comp.address), await R.keyState(account, Other.address), await R.keyState(account, Rep.address)], [2, 2, 1, 1]);
      const sig = T.sigOf(await T.signedText(p));
      assert.deepEqual([...new Set(T.sigSightings(spyBundler, sig))], ['eth_sendUserOperation']); assert.deepEqual(T.sigSightings(spyRpc, sig), []);
      await clean(p, M.allowed()); await p.close();
    });
  }
});

describe('(3) resume from the opening screen: no session file, the right stage directly', () => {
  /** a signed (and an unsigned) operation produced by the engineering view, the page then closed */
  async function produce(label, o = {}) {
    const K = R.key(`${label}/auth`), Comp = R.key(`${label}/comp`), Other = R.key(`${label}/other`), Rep = R.key(`${label}/rep`);
    const account = await R.newAccount(fx, label, [K.address, Comp.address, Other.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    const out = await T.planAndSign(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address, retire: [Comp.address], check: { rpc: spyRpc.url } }); assert.match(out, /Signed\./);
    const signed = await T.signedText(p); await p.close(); return { K, Comp, Other, Rep, account, signed };
  }
  const resumeTo = async (p, text, name, rpc) => {
    await L.click(p, '#open-resume'); await waitVisible(p, '#g-resume-file');
    await (await p.$('#g-resume-file')).uploadFile(B.writeShared(name, text)); await L.click(p, '#g-resume-read'); await waitVisible(p, '#g-resume-claims');
    const claims = await vtext(p, '#g-resume-claims'); assert.match(claims, /claimed|claims/i);
    await L.setValue(p, '#g-resume-rpc', rpc); await L.click(p, '#g-resume-go'); return claims;
  };
  test('a SIGNED operation: only the node is asked; verification is automatic; it lands on submit (no sign, no review, no hopping); sent, verified, fresh discovery offered', { timeout: 600000 }, async () => {
    reset(); const x = await produce('g2s'); const M = modes.node;
    const p = await gpage(M.url);
    const claims = await resumeTo(p, x.signed, 'signed.json', M.rpc());
    assert.match(claims, /A signed operation/); assert.ok(claims.toLowerCase().includes(x.account.toLowerCase())); assert.match(claims, /1337/);
    await waitVisible(p, '#g-sec-submit', 120000);
    assert.equal(await visible(p, '#g-sec-sign'), false); assert.equal(await visible(p, '#g-sec-review'), false);
    await p.waitForFunction(() => document.querySelector('#readiness-box .readiness')?.dataset.state === 'ready', { timeout: 90000 });
    assert.equal(await p.$eval('[data-stage="4"]', (e) => !e.hidden), true, 'directly in the review-and-recover stage');
    await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted');
    await waitInner(p, '#outcome-lead', /Recovery successful/, 240000);
    assert.match(await vtext(p, '#outcome'), /Look for the account's keys now/, 'a fresh discovery is offered when only a signed operation was resumed');
    await L.clickText(p, "Look for the account's keys now"); await waitInner(p, '#outcome', /Keys now:/, 90000); assert.match(await vtext(p, '#still-active-concise'), new RegExp(x.Other.address.slice(2, 12), 'i'));
    assert.deepEqual([await R.keyState(x.account, x.K.address), await R.keyState(x.account, x.Rep.address)], [2, 1]);
    await clean(p, M.allowed()); await p.close();
  });
  test('an UNSIGNED operation: verification and discovery are automatic, it lands on the review/authorization, then sign (offline package signed by the key typed), submit, confirm', { timeout: 600000 }, async () => {
    reset(); const K = R.key('g2u/auth'), Comp = R.key('g2u/comp'), Other = R.key('g2u/other'), Rep = R.key('g2u/rep');
    const account = await R.newAccount(fx, 'g2u', [K.address, Comp.address, Other.address]);
    const q = await T.newPage(B); await q.goto(L.FILE_URL);
    await R.inspectAccount(q, fx, genesis, account, { check: { rpc: spyRpc.url } }); await R.chooseAction(q, 'secure'); await L.goto(q, 7); await q.$eval('#offline-address', (e, a) => { e.value = a; }, K.address); await L.click(q, '#auth-offline'); await L.goto(q, 8);
    await R.pasteReplacement(q, Rep.address); await L.click(q, `#ret-${R.st(Comp.address)}`); assert.match(await R.build(q), /The plan passed the planner/); await R.toReview(q); await R.toSign(q);
    await L.click(q, '#export-unsigned'); await L.waitText(q, 'section[aria-labelledby="step-h-9"]', /Your INTENT was recorded first/);
    const unsigned = R.opBlob(await L.blobs(q), false); assert.ok(unsigned); await q.close();
    const p = await gpage(L.FILE_URL); const claims = await resumeTo(p, unsigned, 'unsigned.json', spyRpc.url);
    assert.match(claims, /An unsigned operation/);
    await waitVisible(p, '#resume-authorization', 120000); assert.equal(await visible(p, '#g-sec-review'), false); assert.equal(await visible(p, '#resume-unsigned-file'), false, 'no file picker again');
    assert.match(await vtext(p, '#resume-unsigned-view'), /Verified and ready for your review/);
    await p.$eval('#resume-authorize', (e) => e.click()); await p.select('#resume-signer', '1'); await L.click(p, '#resume-continue'); await waitVisible(p, '#sign-button');
    await L.setValue(p, '#sign-pk', K.pk); await L.click(p, '#sign-button'); assert.match(await (async () => { await L.waitText(p, '#sign-outcome', /Signed\.|refused|Uncertain/, 90000); return L.text(p, '#sign-outcome'); })(), /Signed\./);
    await waitVisible(p, '#g-sec-submit'); await L.setValue(p, '#bundler-url', spyBundler.url);
    await p.waitForFunction(() => document.querySelector('#readiness-box .readiness')?.dataset.state === 'ready', { timeout: 90000 });
    await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted');
    await waitInner(p, '#outcome-lead', /Recovery successful/, 240000);
    assert.deepEqual([await R.keyState(account, K.address), await R.keyState(account, Comp.address), await R.keyState(account, Rep.address)], [2, 2, 1]);
    await clean(p, [spyRpc.url, spyBundler.url]); await p.close();
  });
});

describe('(4) keystore access, generated replacement with the mandatory backup gate', () => {
  test('keystore recovery key; GENERATED replacement: the plan cannot be signed until the saved backup is verified; then success path to signing', { timeout: 600000 }, async () => {
    reset(); const K = R.key('g3/auth'), Other = R.key('g3/other'); const account = await R.newAccount(fx, 'g3', [K.address, Other.address]);
    const { encryptKeystore } = await import('@bunker/recovery-core/replacement'); const PW = 'a long test password'; const ks = encryptKeystore(Buffer.from(K.pk.slice(2), 'hex'), PW, {}, { unsafeKdfN: 16384 }).json;
    const p = await gpage(L.FILE_URL); assert.equal(await find(p, account), 'verified');
    await L.click(p, '#g-continue-1'); await waitVisible(p, '#m-ks'); await p.$eval('#m-ks', (e) => { e.open = true; });
    await (await p.$('#ks-file')).uploadFile(B.writeShared('g3.json', ks)); await L.waitText(p, '#m-ks', /Valid structure/); await L.setValue(p, '#ks-pw', PW); await L.clickText(p, 'Unlock (read its address only)'); await L.waitText(p, '#m-ks', /controls 0x/, 90000);
    await waitVisible(p, `#auth-${R.st(K.address)}-keystore`); await L.click(p, `#auth-${R.st(K.address)}-keystore`);
    await L.clickText(p, 'Continue: choose the replacement'); await waitVisible(p, R.REP);
    await p.$eval(`${R.REP} input[id$="-m-generated"]`, (e) => e.click()); await L.clickText(p, 'Generate a fresh key'); await p.waitForSelector(`${R.REP} [id$="-genaddr"]`);
    const gen = await p.$eval(`${R.REP} [id$="-genaddr"]`, (e) => e.textContent);
    const PW2 = 'correct horse battery staple'; for (const s of ['pw1', 'pw2']) await p.$eval(`${R.REP} input[id$="-${s}"]`, (e, v) => { e.value = v; }, PW2);
    await L.clickText(p, 'Create the encrypted backup file'); await L.waitText(p, `${R.REP} .chooser-body`, /was offered for download/, 120000);
    const ksText = (await L.blobs(p)).find((b) => b.text.includes('"crypto"') && b.text.includes('bunker-recovery-key/1')).text;
    await L.clickText(p, 'Build and check the plan'); await p.waitForFunction(() => /The plan passed the planner|The plan was refused/.test(document.querySelector('[data-stage="3"]').textContent), { timeout: 90000 });
    await L.clickText(p, 'Continue: review the plan'); await waitVisible(p, '#effects'); assert.match(await vtext(p, '#effects'), /generated here/);
    await L.clickText(p, 'Continue to signing'); await waitVisible(p, '#sign-gate-reasons'); assert.match(await vtext(p, '#sign-gate-reasons'), /NOT verified yet/); assert.equal(await p.$eval('#sign-button', (e) => e.disabled), true);
    await L.stage(p, 3); await waitVisible(p, R.REP);
    await (await p.$(`${R.REP} input[id$="-bk-file"]`)).uploadFile(B.writeShared('g3bk.json', ksText)); await p.$eval(`${R.REP} input[id$="-bk-pw"]`, (e, v) => { e.value = v; }, PW2);
    await L.clickText(p, 'Verify the saved backup'); await L.waitText(p, `${R.REP} .chooser-body`, /Backup verified/, 120000);
    await L.clickText(p, 'Build and check the plan'); await L.waitText(p, '[data-stage="3"]', /a verified control path/, 90000); await L.clickText(p, 'Continue: review the plan'); await waitVisible(p, '#effects');
    await L.clickText(p, 'Continue to signing'); await waitVisible(p, '#sign-button'); assert.equal(await p.$eval('#sign-button', (e) => e.disabled), false);
    await (await p.$('#sign-ks-file')).uploadFile(B.writeShared('g3sign.json', ks)); await L.setValue(p, '#sign-ks-pw', PW); await L.click(p, '#sign-button'); await L.waitText(p, '#sign-outcome', /Signed\./, 120000);
    const res = await R.submitArtifact(JSON.parse(await T.signedText(p))); assert.equal(res.ops[0].success, true); assert.equal(await R.keyState(account, gen), 1);
    await clean(p, [spyRpc.url]); await p.close();
  });
});

describe('(5) hardware test double (Ledger): derived address pasted as the replacement keeps its derivation evidence; hash shown next to the action', () => {
  test('Ledger: read, choose, paste a Ledger-derived fresh address (no ownership statement needed), sign, confirm', { timeout: 600000 }, async () => {
    reset(); const A = L.bunkerAccount(0, 1337, 0, 1, 2), Fresh = L.bunkerAccount(0, 1337, 0, 1, 3);
    const account = await R.newAccount(fx, 'g4', [A.address, R.key('g4/other').address]);
    const p = await T.newPage(B); await p.evaluateOnNewDocument((c) => { window.__bunkerTestConfig = c; }, { ledger: {} }); await p.gotoGuided(L.TEST_FILE_URL);
    assert.equal(await find(p, account), 'verified'); await L.click(p, '#g-continue-1'); await waitVisible(p, '#m-ledger'); await p.$eval('#m-ledger', (e) => { e.open = true; });
    await L.clickText(p, 'Authorize Ledger'); await L.waitText(p, '#m-ledger', /Authorized: /); await L.clickText(p, 'Read addresses from the Ledger'); await L.waitText(p, '#m-ledger', /address\(es\) read/, 90000);
    assert.equal(await visible(p, '#ledger-settings'), true, 'the account index and derivation settings are reachable'); assert.equal(await p.$eval('#ledger-settings', (e) => e.open), false, 'and collapsed'); assert.equal(await visible(p, '#ledger-custom'), false, 'the custom path stays in Advanced mode');
    await waitVisible(p, `#auth-${R.st(A.address)}-ledger`); await L.click(p, `#auth-${R.st(A.address)}-ledger`);
    await L.clickText(p, 'Continue: choose the replacement'); await waitVisible(p, R.REP);
    await p.$eval(`${R.REP} input[id$="-m-pasted"]`, (e) => e.click()); await p.$eval(`${R.REP} input[id$="-addr"]`, (e, v) => { e.value = v; }, Fresh.address);
    await p.evaluate((s) => [...document.querySelectorAll(`${s} button`)].find((b) => b.textContent.includes('Check and use this address')).click(), R.REP);
    await L.waitText(p, `${R.REP} .chooser-body`, /Passes the checks|Not eligible/); assert.match(await L.text(p, `${R.REP} .chooser-body`), /Derived on your hardware wallet in this session/);
    await L.clickText(p, 'Build and check the plan'); await p.waitForFunction(() => /The plan passed the planner|The plan was refused/.test(document.querySelector('[data-stage="3"]').textContent), { timeout: 90000 });
    assert.match(await L.text(p, '[data-stage="3"]'), /The plan passed the planner/); await L.clickText(p, 'Continue: review the plan'); await waitVisible(p, '#effects'); assert.match(await vtext(p, '#effects'), /derived on your Ledger/);
    await L.clickText(p, 'Continue to signing'); await waitVisible(p, '#expected-hash-value');
    const hash = await L.text(p, '#expected-hash-value'); assert.match(hash, /^0x[0-9a-f]{64}$/);
    const t = await vtext(p, '#g-sec-sign'); assert.ok(t.indexOf('Expected message hash') < t.indexOf('Sign with the Ledger'), 'the hash and the device note come BEFORE the sign action'); assert.match(t, /may display them differently|render the 32 bytes in its own way/);
    await waitFor(p, () => document.querySelector('#sign-auth-row')?.hidden === true); await L.click(p, '#sign-button'); await L.waitText(p, '#sign-outcome', /Signed\./, 90000);
    const log = (await p.evaluate(() => window.__bunkerTestLog)).filter((e) => e.fn === 'ledger.signPersonalMessage'); assert.equal(log.length, 1); assert.equal(`0x${log[0].args.messageHex}`, hash);
    const res = await R.submitArtifact(JSON.parse(await T.signedText(p))); assert.equal(res.ops[0].success, true);
    await L.stage(p, 5); await waitInner(p, '#outcome-lead', /Recovery successful/, 120000); assert.equal(await R.keyState(account, Fresh.address), 1);
    await clean(p, [spyRpc.url]); await p.close();
  });
});

describe('(6) incomplete execution is shown as such, with the next action', () => {
  test('the addition reverts at execution: guided stage 5 says INCOMPLETE and offers the continuation; the mode switch keeps the state', { timeout: 720000 }, async () => {
    reset(); const { encodeKeys, encodeAddKeys } = await import('@bunker/recovery-core');
    const A = R.key('g5/a'), Bk = R.key('g5/b'), C = R.key('g5/c'), R1 = R.key('g5/r1'), X = R.key('g5/x'), Cn = R.key('g5/cn');
    const account = await R.newAccount(fx, 'g5', [A.address, Bk.address, C.address]);
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    assert.match(await T.planAndSign(p, fx, genesis, { account, pk: A.pk, auth: A.address, rep: R1.address, additions: [X.address], retire: [Bk.address], check: { rpc: spyRpc.url } }), /Signed\./);
    const conc = await E.rotateOnLane({ account, signer: C, next: Cn.address, calls: [{ target: account, value: 0n, data: encodeAddKeys([X.address]) }], lane: 1n }); assert.equal(conc.ops[0].success, true);
    spyRpc.hook = (j) => (j.method === 'eth_call' && String(j.params?.[0]?.data).toLowerCase() === encodeKeys(X.address).toLowerCase() ? { respond: { jsonrpc: '2.0', id: j.id, result: `0x${'00'.repeat(32)}` } } : undefined);
    await T.toSubmit(p, 'ready').catch(() => undefined); await L.click(p, '#prepare-op'); await T.waitReadiness(p, 'ready', 60000); await T.setBundler(p, spyBundler.url); await L.click(p, '#send-bundler'); await T.waitEvents(p, 1); spyRpc.hook = null; await T.waitIncluded(p);
    await L.click(p, '#mode-toggle'); await waitVisible(p, '#g-nav'); await L.stage(p, 5); await waitInner(p, '#outcome-lead', /INCOMPLETE/, 120000);
    const o = await vtext(p, '#outcome'); assert.match(o, /Next action/); assert.match(o, /Prepare the continuation/); assert.doesNotMatch(o, /Recovery successful/);
    assert.match(await vtext(p, '#g-opstate-5'), /INCOMPLETE/); assert.equal(await R.keyState(account, Bk.address), 1);
    await L.clickText(p, 'Prepare the continuation'); await waitVisible(p, '[data-stage="2"]:not([hidden])').catch(() => undefined);
    await p.close();
  });
});

describe('(7) a pasted replacement can never be used without the explicit statement of independent access (R4c rehearsal 9 follow-up)', () => {
  test('unticked: the check does NOT pass, the plan is refused; ticking it passes; unticking again blocks again; retirement by address; the earlier plan can be discarded', { timeout: 400000 }, async () => {
    reset(); const K = R.key('g7/auth'), Comp = R.key('g7/comp'), Other = R.key('g7/other'), Rep = R.key('g7/rep');
    const account = await R.newAccount(fx, 'g7', [K.address, Comp.address, Other.address]);
    const p = await gpage(L.FILE_URL); assert.equal(await find(p, account), 'verified'); await access(p, K);
    await L.clickText(p, 'Continue: choose the replacement'); await waitVisible(p, R.REP);
    await R.pasteReplacement(p, Rep.address, { stated: false });
    let t = await L.text(p, `${R.REP} .chooser-body`); assert.doesNotMatch(t, /Passes the checks/); assert.match(t, /Not eligible/); assert.match(t, /explicit statement of independent access|access-not-stated/);
    assert.equal(await visible(p, `#${await p.$eval(`${R.REP} input[id$="-stated"]`, (e) => e.id)}`), true, 'the statement box is visible'); assert.match(await vtext(p, `${R.REP} [id$="-stated-hint"]`), /Required/);
    await L.clickText(p, 'Build and check the plan'); await p.waitForFunction(() => /The plan was refused|The plan passed the planner/.test(document.querySelector('[data-stage="3"]').textContent), { timeout: 90000 });
    const s3 = await L.text(p, '[data-stage="3"]'); assert.match(s3, /The plan was refused/); assert.match(s3, /access-not-stated/); assert.doesNotMatch(s3, /The plan passed the planner/);
    await p.$eval(`${R.REP} input[id$="-stated"]`, (e) => e.click()); await L.waitText(p, `${R.REP} .chooser-body`, /Passes the checks/, 60000);
    await p.$eval(`${R.REP} input[id$="-stated"]`, (e) => e.click()); await p.waitForFunction((s) => /Not eligible/.test(document.querySelector(s).textContent), { timeout: 60000 }, `${R.REP} .chooser-body`);
    await L.clickText(p, 'Build and check the plan'); await p.waitForFunction(() => /The plan was refused/.test(document.querySelector('[data-stage="3"]').textContent), { timeout: 90000 });
    await p.$eval(`${R.REP} input[id$="-stated"]`, (e) => e.click()); await L.waitText(p, `${R.REP} .chooser-body`, /Passes the checks/, 60000);
    await L.setValue(p, '#ret-extra-address', Other.address); await L.click(p, '#ret-extra-add'); assert.equal(await p.$eval(`#ret-${R.st(Other.address)}`, (e) => e.checked), true, 'a key retired by its address stays visible and removable');
    await L.clickText(p, 'Build and check the plan'); await L.waitText(p, '[data-stage="3"]', /The plan passed the planner/, 90000);
    await p.close();
  });
});
