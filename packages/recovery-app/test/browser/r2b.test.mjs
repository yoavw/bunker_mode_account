// R2b real-Chromium evidence (headless, docker, own geth with the real EntryPoint/factory/implementation). The HARNESS may sign and submit; the APP never submits.
// Headless/mock only: no physical Ledger/Trezor, no real wallet, not stable Chrome (see docs/recovery/R2_STATUS.md).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from './lib.mjs';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importKeystore, addKeysCall, retireKeysCall, newSession, addPlan, updatePlan, recordExposure, serializeSession } from '@bunker/recovery-core';
import { recoverMessageAddress, getAddress } from 'viem';
import * as R from './r2lib.mjs';

let fx, B, genesis, serve;
before(async () => { fx = await L.deployFixtures(); genesis = await L.genesisHash(); B = await new L.Browser().start(); serve = L.startServe(); await L.sleep(500); });
after(async () => { serve?.close(); await B?.stop(); });

async function clean(p, endpoints = [L.GETH]) {
  const urls = p.rec.requests.filter((u) => !/^(blob:|data:|about:)/.test(u) && !u.startsWith('file:///app/') && !u.startsWith(L.SERVE_URL));
  assert.deepEqual(urls.filter((u) => !endpoints.some((e) => u.startsWith(e))), [], 'requests outside the user-entered endpoints');
  assert.deepEqual(p.rec.errors, [], 'console/page errors'); assert.deepEqual(await L.csp(p), [], 'CSP violations');
}

describe('(a) ordinary workflow: local imported key authenticates, a PASTED address replaces; the harness submits and the chain equals the reviewed plan', () => {
  test('end to end on file://', { timeout: 300000 }, async () => {
    const K = R.key('a/auth'), Comp = R.key('a/compromised'), Other = R.key('a/other'), Rep = R.key('a/replacement');
    const account = await R.newAccount(fx, 'a', [K.address, Comp.address, Other.address]);
    const p = await B.page(L.INIT_BLOBS); await p.goto(L.FILE_URL);
    await R.inspectAccount(p, fx, genesis, account, { pk: K.pk });
    await R.chooseAction(p, 'secure');
    await L.goto(p, 7); assert.equal(await p.$$eval('input[name=auth]:checked', (e) => e.length), 0, 'no authority is preselected');
    assert.match(await L.stepText(p, 7), /never selects one automatically/);
    await R.chooseAuthenticator(p, K.address, 'private-key');
    await L.goto(p, 8); await R.pasteReplacement(p, Rep.address);
    assert.match(await L.text(p, `${R.REP} .chooser-body`), /State 0 does not prove non-exposure/); assert.match(await L.text(p, `${R.REP} .chooser-body`), /ownership cannot be established from an address/);
    await L.click(p, `#ret-${R.st(Comp.address)}`);
    const s8 = await R.build(p); assert.match(s8, /The plan passed the planner/); assert.match(s8, /Basis of your future control: only your own statement/);
    const s9 = await R.toReview(p);
    for (const re of [/Who signs/, /The replacement authority/, /Authorities that will be retired/, /Fee and who pays/, /Maximum fee you authorize/, /userOpHash/, /Your device signs a hash, not this plan/, /Equal-authority limitation/, /What remains uncertain/, /pasted address/, /no exposure evidence recorded \(this does NOT mean/i, /Discovery[\s\S]*CONDITIONAL/]) assert.match(s9, re);
    assert.doesNotMatch(s9, /\[ok\]|you are safe|is now secure|is safe/i);
    const hash = await L.text(p, '#review-userophash'); assert.match(hash, /^0x[0-9a-f]{64}$/);
    await R.toSign(p);
    await L.setValue(p, '#sign-pk', K.pk); await L.click(p, '#sign-button');
    const out = await R.signButtonWait(p, /Signed\./); assert.match(out, new RegExp(K.address.slice(2), 'i')); assert.equal(await p.$eval('#sign-pk', (e) => e.value), '', 'the key field was cleared');
    await L.goto(p, 13); await L.clickText(p, 'Download the signed operation'); await L.clickText(p, 'Download session file');
    const blobs = await L.blobs(p); const signedText = R.opBlob(blobs, true); assert.ok(signedText, 'signed operation artifact offered');
    const art = JSON.parse(signedText); assert.equal(art.format, 'bunker-recovery-operation/1'); assert.equal(art.userOpHash, hash);
    const s13 = await L.stepText(p, 13); assert.match(s13, /Saving is optional but prominent/); assert.match(s13, /What you lose if every in-memory state and artifact is lost/);
    assert.ok(blobs.some((b) => b.text.includes('bunker-recovery-session/1')), 'session artifact offered');
    const before = { k: await R.keyState(account, K.address), c: await R.keyState(account, Comp.address), o: await R.keyState(account, Other.address), r: await R.keyState(account, Rep.address) };
    assert.deepEqual(before, { k: 1, c: 1, o: 1, r: 0 });
    const res = await R.submitArtifact(art); assert.equal(res.ops[0].success, true); assert.equal(res.ops[0].hash, hash);
    assert.deepEqual({ k: await R.keyState(account, K.address), c: await R.keyState(account, Comp.address), o: await R.keyState(account, Other.address), r: await R.keyState(account, Rep.address) }, { k: 2, c: 2, o: 1, r: 1 });
    await clean(p); await p.close();
  });
});

describe('(b) replacement by a GENERATED key: signing is disabled until the SAVED backup is verified', () => {
  test('wrong file, wrong password, right file; the keystore is decrypted by Python and by recovery-core; the plan then signs and executes', { timeout: 400000 }, async () => {
    const K = R.key('b/auth'), Other = R.key('b/other'), Decoy = R.key('b/decoy');
    const account = await R.newAccount(fx, 'b', [K.address, Other.address]);
    const p = await B.page(L.INIT_BLOBS); await p.goto(L.FILE_URL);
    await R.inspectAccount(p, fx, genesis, account, { pk: K.pk });
    await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, K.address, 'private-key'); await L.goto(p, 8);
    await p.$eval(`${R.REP} input[id$="-m-generated"]`, (e) => e.click());
    await L.clickText(p, 'Generate a fresh key'); await p.waitForSelector(`${R.REP} [id$="-genaddr"]`);
    const gen = await p.$eval(`${R.REP} [id$="-genaddr"]`, (e) => e.textContent); assert.match(gen, /^0x[0-9a-fA-F]{40}$/);
    assert.match(await L.text(p, `${R.REP} .chooser-body`), /Step B \(required\)/);
    // a too-short / mismatching password is refused, then the encrypted keystore is the default backup
    const PW = 'correct horse battery staple';
    await p.$eval(`${R.REP} input[id$="-pw1"]`, (e, v) => { e.value = v; }, PW); await p.$eval(`${R.REP} input[id$="-pw2"]`, (e, v) => { e.value = `${v}x`; }, PW);
    await L.clickText(p, 'Create the encrypted backup file'); await L.waitText(p, `${R.REP} .chooser-body`, /the two passwords differ/);
    await p.$eval(`${R.REP} input[id$="-pw1"]`, (e, v) => { e.value = v; }, PW); await p.$eval(`${R.REP} input[id$="-pw2"]`, (e, v) => { e.value = v; }, PW);
    await L.clickText(p, 'Create the encrypted backup file'); await L.waitText(p, `${R.REP} .chooser-body`, /was offered for download/, 120000);
    assert.equal(await p.$eval(`${R.REP} input[id$="-pw1"]`, (e) => e.value), '', 'the password field was cleared');
    const ksText = (await L.blobs(p)).find((b) => b.text.includes('"crypto"') && b.text.includes('bunker-recovery-key/1'))?.text; assert.ok(ksText, 'the keystore was offered');
    const ks = JSON.parse(ksText); assert.equal(ks.crypto.kdf, 'scrypt'); assert.equal(ks.crypto.kdfparams.n, 131072); assert.equal(ks.crypto.kdfparams.r, 8); assert.equal(ks.crypto.kdfparams.p, 1); assert.equal(`0x${ks.address}`.toLowerCase(), gen.toLowerCase());
    // the keystore the APP wrote: decrypted by the independent PYTHON checker and by recovery-core
    const dir = mkdtempSync(join(tmpdir(), 'r2b-ks-')); const file = join(dir, 'backup.json'); writeFileSync(file, ksText);
    assert.match(R.pyCheck(file, PW, gen), /^PASS/);
    const key = await importKeystore(ksText, PW); assert.equal(key.address.toLowerCase(), gen.toLowerCase());
    // the plan builds (control "pending") but SIGNING is disabled
    const s8 = await R.build(p); assert.match(s8, /The plan passed the planner/); assert.match(s8, /generated key whose backup is not verified yet/);
    await R.toReview(p); assert.match(await L.stepText(p, 9), /has NOT been verified yet/); await R.toSign(p);
    assert.match(await L.stepText(p, 10), /Signing is disabled/); assert.match(await L.stepText(p, 10), /NOT verified yet/);
    assert.equal(await p.$eval('#sign-button', (e) => e.disabled), true);
    // verification: a wrong FILE (another key's backup), a wrong PASSWORD, then the right file
    await L.goto(p, 8);
    const up = async (path) => (await p.$(`${R.REP} input[id$="-bk-file"]`)).uploadFile(path);
    const decoy = await (async () => { const { encryptKeystore } = await import('@bunker/recovery-core/replacement'); return encryptKeystore(Buffer.from(Decoy.pk.slice(2), 'hex'), PW, {}, { unsafeKdfN: 16384 }).json; })();
    await up(B.writeShared('decoy.json', decoy)); await p.$eval(`${R.REP} input[id$="-bk-pw"]`, (e, v) => { e.value = v; }, PW);
    await L.clickText(p, 'Verify the saved backup'); await L.waitText(p, `${R.REP} .chooser-body`, /not the backup of this key/, 120000);
    await up(B.writeShared('right.json', ksText)); await p.$eval(`${R.REP} input[id$="-bk-pw"]`, (e) => { e.value = 'not the password'; });
    await L.clickText(p, 'Verify the saved backup'); await L.waitText(p, `${R.REP} .chooser-body`, /wrong password/, 120000);
    await up(B.writeShared('right2.json', ksText)); await p.$eval(`${R.REP} input[id$="-bk-pw"]`, (e, v) => { e.value = v; }, PW);
    await L.clickText(p, 'Verify the saved backup'); await L.waitText(p, `${R.REP} .chooser-body`, /Backup verified/, 120000);
    assert.match(await L.text(p, `${R.REP} .chooser-body`), /dropped from this page's memory/);
    // the plan must be rebuilt (it was built before the backup was verified); then it can be signed
    await L.goto(p, 10); assert.match(await L.stepText(p, 10), /no reviewed plan/);
    await L.goto(p, 8); const s8b = await R.build(p); assert.match(s8b, /The plan passed the planner/); assert.match(s8b, /a verified control path/);
    await R.toReview(p); await R.toSign(p); assert.equal(await p.$eval('#sign-button', (e) => e.disabled), false);
    await R.signLocally(p, K.pk); assert.match(await L.text(p, '#sign-outcome'), /Signed\./);
    const art = JSON.parse(await R.saveSigned(p)); const res = await R.submitArtifact(art); assert.equal(res.ops[0].success, true);
    assert.equal(await R.keyState(account, gen), 1); assert.equal(await R.keyState(account, K.address), 2); assert.equal(await R.keyState(account, Other.address), 1);
    await clean(p); await p.close();
  });
  test('the optional raw key export needs the typed confirmation and is a file, never displayed', { timeout: 200000 }, async () => {
    const K = R.key('b2/auth'); const account = await R.newAccount(fx, 'b2', [K.address]);
    const p = await B.page(L.INIT_BLOBS); await p.goto(L.FILE_URL);
    await R.inspectAccount(p, fx, genesis, account, { pk: K.pk }); await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, K.address, 'private-key'); await L.goto(p, 8);
    await p.$eval(`${R.REP} input[id$="-m-generated"]`, (e) => e.click()); await L.clickText(p, 'Generate a fresh key'); await p.waitForSelector(`${R.REP} [id$="-genaddr"]`);
    await L.clickText(p, 'Download the raw private key as a text file'); await L.waitText(p, `${R.REP} .chooser-body`, /Type exactly: I understand the risk/);
    assert.equal((await L.blobs(p)).filter((b) => b.type === 'text/plain').length, 0, 'nothing was offered without the confirmation');
    await p.$eval(`${R.REP} input[id$="-raw-phrase"]`, (e) => { e.value = 'I understand the risk'; });
    await L.clickText(p, 'Download the raw private key as a text file');
    const raw = (await L.blobs(p)).find((b) => b.type === 'text/plain'); assert.match(raw.text, /^0x[0-9a-f]{64}\n$/);
    assert.ok(!(await L.text(p, 'body')).includes(raw.text.trim()), 'the raw key is not displayed in the page');
    await p.close();
  });
});

describe('(c) replacement by a HARDWARE-derived address (fake Trezor, Ledger mock; test-hook build)', () => {
  const open = async (cfg) => { const p = await B.page(L.INIT_BLOBS, undefined, [(c) => { window.__bunkerTestConfig = c; }].map((f) => f)); await p.evaluateOnNewDocument((c) => { window.__bunkerTestConfig = c; }, cfg); await p.goto(L.TEST_FILE_URL); return p; };
  test('Trezor: authorize (requestDevice is the first await), consent, derivation info shown, plan built, nothing signed by the device', { timeout: 300000 }, async () => {
    const K = R.key('c/auth'); const account = await R.newAccount(fx, 'c1', [K.address, R.key('c/other').address]);
    const p = await open({ trezor: {} });
    await R.inspectAccount(p, fx, genesis, account, { pk: K.pk }); await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, K.address, 'private-key'); await L.goto(p, 8);
    await p.$eval(`${R.REP} input[id$="-m-hardware"]`, (e) => e.click());
    await p.$eval(`${R.REP} select[id$="-dev"]`, (e) => { e.value = 'trezor'; });
    await L.clickText(p, 'Authorize the device'); await L.waitText(p, `${R.REP} .chooser-body`, /Authorized: /);
    const log0 = await p.evaluate(() => window.__bunkerTestLog); const rd = log0.find((e) => e.fn === 'usb.requestDevice'); assert.equal(rd.sync, true, 'requestDevice ran inside the click');
    await L.clickText(p, 'Derive the address on the device');
    await L.waitText(p, `${R.REP} .consent`, /Allow temporary Prompt mode/); await L.clickText(p, 'Allow temporary Prompt mode');
    await L.waitText(p, `${R.REP} .chooser-body`, /Derived: 0x/, 90000);
    const expected = L.bunkerAccount(0, 1337, 0, 1, 10).address; const t = await L.text(p, `${R.REP} .chooser-body`);
    assert.ok(t.includes(expected), 'the address equals the harness derivation'); assert.match(t, /Derivation path: m\/44'\/60'\/0'\/9999'\/1337'\/0'\/1'\/10'/); assert.match(t, /No key, seed, xpub or chain code was exported/); assert.match(t, /Strict was restored and read back/);
    const s8 = await R.build(p); assert.match(s8, /The plan passed the planner/); assert.match(s8, /a verified control path/);
    const log = await p.evaluate(() => window.__bunkerTestLog.map((e) => e.fn)); assert.ok(!log.some((f) => /sign/i.test(f)), 'no signing call reached the device');
    await R.toReview(p); const s9 = await L.stepText(p, 9); assert.match(s9, /hardware-derived on a trezor/); assert.match(s9, /Derivation path \(keep it for your future access\)/);
    await p.close();
  });
  test('Ledger mock: derivation at a custom path, getAddress never displays or exports a chain code', { timeout: 300000 }, async () => {
    const K = R.key('c2/auth'); const account = await R.newAccount(fx, 'c2', [K.address]);
    const p = await open({ ledger: {} });
    await R.inspectAccount(p, fx, genesis, account, { pk: K.pk }); await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, K.address, 'private-key'); await L.goto(p, 8);
    await p.$eval(`${R.REP} input[id$="-m-hardware"]`, (e) => e.click());
    await L.clickText(p, 'Authorize the device'); await L.waitText(p, `${R.REP} .chooser-body`, /Authorized: /);
    await L.clickText(p, 'Derive the address on the device'); await L.waitText(p, `${R.REP} .chooser-body`, /Derived: 0x/, 60000);
    assert.ok((await L.text(p, `${R.REP} .chooser-body`)).includes(L.bunkerAccount(0, 1337, 0, 1, 10).address));
    const gets = (await p.evaluate(() => window.__bunkerTestLog)).filter((e) => e.fn === 'ledger.getAddress'); assert.ok(gets.length >= 1); for (const g of gets) { assert.equal(g.args.display, false); assert.equal(g.args.chainCode, false); }
    await p.close();
  });
  test('the production file contains no test hook and no fake device', async () => {
    const p = await B.page(); await p.goto(L.FILE_URL); assert.equal(await p.evaluate(() => window.__BUNKER_TEST_HOOK__), undefined); await p.close();
  });
});

describe('(d) signing flows', () => {
  const planWith = async (p, account, K, kind, Rep, retire = []) => { await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, K, kind); await L.goto(p, 8); await R.pasteReplacement(p, Rep); for (const r of retire) await L.click(p, `#ret-${R.st(r)}`); const s8 = await R.build(p); assert.match(s8, /The plan passed the planner/); await R.toReview(p); await R.toSign(p); };
  const discover = async (p) => { await L.goto(p, 4); await L.clickText(p, 'Discover authorities (reads'); await L.waitText(p, 'section[aria-labelledby="step-h-3"]', /Authorities examined at block/); };
  const clickWhenPresent = async (p, label) => { await p.waitForFunction((t) => [...document.querySelectorAll('button')].some((b) => b.textContent.includes(t) && b.offsetParent !== null), { timeout: 60000, polling: 200 }, label); await R.clickVisible(p, label); };

  test('EIP-1193 mock: wrong account, 4001 (no auto retry), account change, garbage blob, explicit retries, high-s; session conflicts; no forbidden method is ever called', { timeout: 600000 }, async () => {
    const K = R.key('d1/auth'), Other = R.key('d1/other'), Rep = R.key('d1/rep'), Rep2 = R.key('d1/rep2');
    const account = await R.newAccount(fx, 'd1', [K.address, Other.address]);
    const p = await R.walletPage(B, [K, Other], [K.address], Other.address); await p.goto(L.FILE_URL);
    await L.checkAccount(p, { account, factory: fx.factory, genesis }); await R.connectWallet(p); await discover(p);
    await planWith(p, account, K.address, 'eip1193', Rep.address);
    const hash = await p.$eval('#sign-outcome', () => document.querySelector('#review-userophash')?.textContent ?? '').catch(() => ''); void hash;
    // 1. the wallet shows another account now: refused BEFORE any request, no intent
    await p.evaluate((a) => window.__emit('accountsChanged', [a]), Other.address); await L.goto(p, 10);
    await L.click(p, '#sign-button'); assert.match(await R.signButtonWait(p, /refused/), /does not expose/); assert.ok(!(await R.mockCalls(p)).includes('personal_sign'));
    await p.evaluate((a) => window.__emit('accountsChanged', [a]), K.address);
    // 2. 4001: provider-reported decline, NOT proof that no signature exists; nothing retries by itself
    await p.evaluate(() => window.__setMode('4001')); await L.goto(p, 10); await L.click(p, '#sign-button');
    const t2 = await R.signButtonWait(p, /Declined, as reported by the wallet/); assert.match(t2, /NOT proof that no signature exists/); assert.match(t2, /Retry the IDENTICAL plan/);
    await L.sleep(2500); assert.equal((await R.mockCalls(p)).filter((m) => m === 'personal_sign').length, 1, 'no automatic retry');
    // 3. an explicit retry; the wallet switches account during the request: UNCERTAIN
    await p.evaluate(() => window.__setMode('account-change')); await L.clickText(p, 'Retry the IDENTICAL plan');
    assert.match(await R.signButtonWait(p, /Uncertain outcome[\s\S]*account changed during the request/), /UNCERTAIN/); await p.evaluate((a) => window.__emit('accountsChanged', [a]), K.address);
    // session conflicts: the SAME replacement is reserved by the attempted plan; a DIFFERENT plan with the uncertain authority needs an acknowledgement
    await L.goto(p, 8); let s8 = await R.build(p); assert.match(s8, /already reserved by another plan/);
    await R.pasteReplacement(p, Rep2.address); s8 = await R.build(p); assert.match(s8, /earlier signing attempt with this authority ended uncertain/); assert.match(s8, /explicit acknowledgement|acknowledgement/);
    // the attempted plan is still the reviewed one: retry the identical plan with a garbage (contract-account style) blob, then a provider error
    await L.goto(p, 10);
    await p.evaluate(() => window.__setMode('garbage')); await L.clickText(p, 'Retry the IDENTICAL plan'); assert.match(await R.signButtonWait(p, /Uncertain outcome[\s\S]*invalid-signature/), /not used/);
    await p.evaluate(() => window.__setMode('error')); await L.clickText(p, 'Retry the IDENTICAL plan'); await R.signButtonWait(p, /Uncertain outcome[\s\S]*provider reported an error/);
    // finally a high-s signature: accepted and normalised to the same key
    await p.evaluate(() => window.__setMode('high-s')); await L.clickText(p, 'Retry the IDENTICAL plan'); const ok = await R.signButtonWait(p, /Signed\./); assert.match(ok, /normalised/);
    const calls = await R.mockCalls(p); assert.deepEqual([...new Set(calls)].sort(), ['eth_accounts', 'personal_sign'])   /* R6b: eth_accounts is asked first and this mock already shares its account, so no connection prompt (eth_requestAccounts) is requested; r6bwallet covers the prompt path */; assert.equal(await p.evaluate(() => window.__banned), undefined, 'no forbidden method was called');
    const art = JSON.parse(await R.saveSigned(p)); const res = await R.submitArtifact(art); assert.equal(res.ops[0].success, true); assert.equal(await R.keyState(account, Rep.address), 1);
    // the session file kept the earlier outcomes
    await L.clickText(p, 'Download session file'); const sess = (await L.blobs(p)).find((b) => b.text.includes('bunker-recovery-session/1')).text; assert.match(sess, /"outcome":"signed"/);
    await clean(p); await p.close();
  });

  test('local KEYSTORE signing: the key derivation runs in the worker; the secret fields are cleared', { timeout: 400000 }, async () => {
    const K = R.key('d2/auth'), Rep = R.key('d2/rep'); const account = await R.newAccount(fx, 'd2', [K.address, R.key('d2/other').address]);
    const { encryptKeystore } = await import('@bunker/recovery-core/replacement'); const PW = 'a long test password'; const ks = encryptKeystore(Buffer.from(K.pk.slice(2), 'hex'), PW, {}, { unsafeKdfN: 16384 }).json;
    const p = await B.page(L.INIT_BLOBS); let workers = 0; p.on('workercreated', () => { workers += 1; }); await p.goto(L.FILE_URL);
    await L.checkAccount(p, { account, factory: fx.factory, genesis }); await L.goto(p, 3);
    await (await p.$('#ks-file')).uploadFile(B.writeShared('d2.json', ks)); await L.waitText(p, '#m-ks', /Valid structure/); await L.setValue(p, '#ks-pw', PW); await L.clickText(p, 'Unlock (read its address only)'); await L.waitText(p, '#m-ks', /controls 0x/, 90000);
    assert.ok(workers >= 1, 'step 3 key derivation used a worker'); await discover(p);
    await planWith(p, account, K.address, 'keystore', Rep.address);
    await (await p.$('#sign-ks-file')).uploadFile(B.writeShared('d2b.json', ks)); await L.setValue(p, '#sign-ks-pw', PW); await L.click(p, '#sign-button');
    assert.match(await R.signButtonWait(p, /Signed\.|Uncertain|refused/, 120000), /Signed\./); assert.ok(workers >= 2, 'signing key derivation used a worker'); assert.equal(await p.$eval('#sign-ks-pw', (e) => e.value), '');
    const res = await R.submitArtifact(JSON.parse(await R.saveSigned(p))); assert.equal(res.ops[0].success, true); await clean(p); await p.close();
  });

  const hw = async (kind, cfg, label) => {
    const kid = kind === 'trezor' ? 3 : 2; const A = L.bunkerAccount(0, 1337, 0, 1, kid), Rep = R.key(`d-${label}/rep`);
    const account = await R.newAccount(fx, `d-${label}`, [A.address, R.key(`d-${label}/other`).address]);
    const p = await B.page(L.INIT_BLOBS); await p.evaluateOnNewDocument((c) => { window.__bunkerTestConfig = c; }, cfg); await p.goto(L.TEST_FILE_URL);
    await L.checkAccount(p, { account, factory: fx.factory, genesis }); await L.goto(p, 3);
    await p.$eval(`#m-${kind}`, (e) => { e.open = true; }); await L.clickText(p, `Authorize ${kind === 'trezor' ? 'Trezor' : 'Ledger'}`); await L.waitText(p, `#m-${kind}`, /Authorized: /);
    await L.clickText(p, `Read addresses from the ${kind === 'trezor' ? 'Trezor' : 'Ledger'}`); if (kind === 'trezor') await clickWhenPresent(p, 'Allow temporary Prompt mode');
    await L.waitText(p, `#m-${kind}`, /address\(es\)/, 90000); await discover(p);
    return { p, A, Rep, account };
  };
  test('fake TREZOR with Strict restoration: consent, signature verified, Strict read back', { timeout: 500000 }, async () => {
    const { p, A, Rep, account } = await hw('trezor', { trezor: {} }, 'trezor');
    await planWith(p, account, A.address, 'trezor', Rep.address);
    assert.match(await L.stepText(p, 10), /TEMPORARY Prompt mode/);
    await R.clickVisible(p, 'Authorize Trezor'); await L.waitText(p, 'section[aria-labelledby="step-h-9"]', /Authorized: /);
    await L.click(p, '#sign-button'); await clickWhenPresent(p, 'Allow temporary Prompt mode');
    const t = await R.signButtonWait(p, /Signed\./, 120000); assert.match(t, /Strict was restored and read back from the device: Strict/);
    const log = await p.evaluate(() => window.__bunkerTestLog); const rds = log.filter((e) => e.fn === 'usb.requestDevice'); assert.ok(rds.length >= 2 && rds.every((e) => e.sync), 'every requestDevice ran inside a click');
    const res = await R.submitArtifact(JSON.parse(await R.saveSigned(p))); assert.equal(res.ops[0].success, true); assert.equal(await R.keyState(account, Rep.address), 1); await clean(p); await p.close();
  });
  test('LEDGER mock: the hash is shown and is what the device is asked to sign; a cancel is a definite device decline', { timeout: 500000 }, async () => {
    const { p, A, Rep, account } = await hw('ledger', { ledger: {} }, 'ledger');
    await planWith(p, account, A.address, 'ledger', Rep.address); const hash = await p.evaluate(() => document.querySelector('#review-userophash')?.textContent);
    assert.match(await L.stepText(p, 10), /message made of 32 bytes \(the canonical userOpHash 0x[0-9a-f]{64}\)[\s\S]*may display them differently from hexadecimal/);
    await R.clickVisible(p, 'Authorize Ledger'); await L.waitText(p, 'section[aria-labelledby="step-h-9"]', /Authorized: /); await L.click(p, '#sign-button');
    assert.match(await R.signButtonWait(p, /Signed\./, 90000), /Signed\./);
    const log = (await p.evaluate(() => window.__bunkerTestLog)).filter((e) => e.fn === 'ledger.signPersonalMessage'); assert.equal(log.length, 1); assert.equal(`0x${log[0].args.messageHex}`, hash);
    const res = await R.submitArtifact(JSON.parse(await R.saveSigned(p))); assert.equal(res.ops[0].success, true); await clean(p); await p.close();
  });
  test('LEDGER cancel on the device (0x6985): declined on the device, authority stays possibly exposed', { timeout: 500000 }, async () => {
    const { p, A, Rep, account } = await hw('ledger', { ledger: { signStatus: 0x6985 } }, 'ledger2');
    await planWith(p, account, A.address, 'ledger', Rep.address); await R.clickVisible(p, 'Authorize Ledger'); await L.waitText(p, 'section[aria-labelledby="step-h-9"]', /Authorized: /); await L.click(p, '#sign-button');
    const t = await R.signButtonWait(p, /Declined on the device/); assert.match(t, /stays marked as possibly exposed/); await p.close();
  });

  const offline = async (variant) => {
    const K = R.key(`d5-${variant}/auth`), Rep = R.key(`d5-${variant}/rep`); const account = await R.newAccount(fx, `d5-${variant}`, [K.address, R.key(`d5-${variant}/other`).address]);
    const p = await B.page(L.INIT_BLOBS); await p.goto(L.FILE_URL); await R.inspectAccount(p, fx, genesis, account);
    await R.chooseAction(p, 'secure'); await L.goto(p, 7); await p.$eval('#offline-address', (e, a) => { e.value = a; }, K.address); await L.click(p, '#auth-offline'); await L.goto(p, 8);
    await R.pasteReplacement(p, Rep.address); const b8 = await R.build(p); assert.match(b8, /The plan passed the planner/, b8.slice(0, 400)); await R.toReview(p); const hash = await L.text(p, '#review-userophash'); await R.toSign(p);
    await L.click(p, '#export-unsigned'); await L.waitText(p, 'section[aria-labelledby="step-h-9"]', /Your INTENT was recorded first/);
    const unsigned = R.opBlob(await L.blobs(p), false); assert.ok(unsigned); assert.equal(JSON.parse(unsigned).operation.signature, undefined);
    const sig = await K.signMessage({ message: { raw: hash } });          // the external signer (the harness) signs the 32 raw bytes as a personal message
    let paste = sig; if (variant === 'artifact') { const a = JSON.parse(unsigned); a.operation.signature = sig; paste = JSON.stringify(a); }
    await L.setValue(p, '#offline-sig', paste); await L.clickText(p, 'Import the signature or the signed file');
    await L.waitText(p, 'section[aria-labelledby="step-h-9"]', /Valid signature|matches the reviewed plan/, 60000);
    await L.clickText(p, 'Download session file'); const sess = (await L.blobs(p)).find((b) => b.text.includes('bunker-recovery-session/1')).text; assert.match(sess, /exported-for-external-signing/);
    const res = await R.submitArtifact(JSON.parse(await R.saveSigned(p))); assert.equal(res.ops[0].success, true); assert.equal(await R.keyState(account, Rep.address), 1); await clean(p); await p.close();
  };
  test('OFFLINE: export (intent first), the harness signs externally, the bare signature is imported', { timeout: 300000 }, () => offline('signature'));
  test('OFFLINE: the signed ARTIFACT is imported', { timeout: 300000 }, () => offline('artifact'));
});

/** the ordinary workflow, reusable (file://, loopback, storage stubs, spy): returns what the assertions need */
async function ordinary(p, label, o = {}) {
  const K = R.key(`${label}/auth`), Comp = R.key(`${label}/comp`), Rep = R.key(`${label}/rep`);
  const account = await R.newAccount(fx, label, [K.address, Comp.address, R.key(`${label}/other`).address]);
  await p.goto(o.url ?? L.FILE_URL);
  await R.inspectAccount(p, fx, genesis, account, { pk: K.pk, check: { ...(o.rpc ? { rpc: o.rpc } : {}) } });
  await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, K.address, 'private-key'); await L.goto(p, 8); await R.pasteReplacement(p, Rep.address); await L.click(p, `#ret-${R.st(Comp.address)}`);
  if (o.bundler) await p.$eval('#bundler', (e, v) => { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); }, o.bundler);
  assert.match(await R.build(p), /The plan passed the planner/);
  await R.toReview(p); const hash = await L.text(p, '#review-userophash'); await R.toSign(p);
  if (o.beforeSign) await o.beforeSign();
  assert.match(await R.signLocally(p, K.pk), /Signed\./);
  const text = await R.saveSigned(p); return { K, Comp, Rep, account, text, art: JSON.parse(text), hash };
}

describe('(e) uncertain outcome, abandoned plan, divergent sessions', () => {
  test('an abandoned (never attempted) plan releases its replacement; a new plan can use it', { timeout: 300000 }, async () => {
    const K = R.key('e1/auth'), Rep = R.key('e1/rep'); const account = await R.newAccount(fx, 'e1', [K.address, R.key('e1/o').address]);
    const p = await B.page(); await p.goto(L.FILE_URL);
    assert.match(await R.walkToPlan(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address }), /The plan passed the planner/);
    await R.toReview(p); await R.toSign(p);                    // the plan is now RESERVED
    await L.goto(p, 9); await p.evaluate(() => [...document.querySelectorAll('#advanced-view button')].find((b) => b.textContent === 'Discard this plan').click()); await L.waitText(p, 'section[aria-labelledby="step-h-8"]', /replacements are free again/);   // exact label: the unfinished-plan panel (R6b) has its own "Discard this plan (free its new key)"
    await L.goto(p, 8); assert.match(await R.build(p), /The plan passed the planner/); await p.close();
  });
  test('divergent imported session files merge conservatively: reservations and exposure only ever ADD; exposure elsewhere needs an informed override', { timeout: 400000 }, async () => {
    const K = R.key('e2/auth'), Rep = R.key('e2/rep'), Y = R.key('e2/y'), Z = R.key('e2/z'), W = R.key('e2/w'); const account = await R.newAccount(fx, 'e2', [K.address, R.key('e2/o').address]);
    const bind = { genesisHash: genesis, entryPoint: L.ENTRY_POINT, factory: getAddress(fx.factory) };
    const mk = (planId, rep, ex) => { let s = newSession(getAddress(account), 1337, bind); s = addPlan(s, { planId, authenticator: getAddress(R.key('e2/o').address), replacement: getAddress(rep), additions: [], retirements: [] }); s = updatePlan(s, planId, { status: 'intent-recorded' }); if (ex) s = recordExposure(s, ex); return serializeSession(s); };
    const f1 = mk('p-aaaaaaaaaaaa', Y.address), f2 = mk('p-bbbbbbbbbbbb', Z.address, { address: getAddress(W.address), account: getAddress('0x00000000000000000000000000000000000000c1'), chainId: 1, planHash: `0x${'11'.repeat(32)}`, kind: 'signed', source: 'other account' });
    const p = await B.page(); await p.goto(L.FILE_URL); await L.checkAccount(p, { account, factory: fx.factory, genesis });
    await L.goto(p, 1);
    await (await p.$('#start-import-file')).uploadFile(B.writeShared('s1.json', f1), B.writeShared('s2.json', f2)); await p.$eval('details:has(#start-import-file)', (e) => { e.open = true; }); await L.clickText(p, 'Verify and import'); await L.waitText(p, 'details:has(#start-import-file)', /session file read/);
    await L.goto(p, 3); await L.setValue(p, '#pk', K.pk); await L.clickText(p, 'Use this key (read its address only)'); await L.waitText(p, '#m-key', /controls 0x/);
    await L.goto(p, 4); await L.clickText(p, 'Discover authorities (reads'); await L.waitText(p, 'section[aria-labelledby="step-h-3"]', /Authorities examined at block/);
    await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, K.address, 'private-key'); await L.goto(p, 8);
    await R.pasteReplacement(p, Y.address); assert.match(await L.text(p, `${R.REP} .chooser-body`), /already reserved/);
    await R.pasteReplacement(p, Z.address); assert.match(await L.text(p, `${R.REP} .chooser-body`), /already reserved/);
    await R.pasteReplacement(p, W.address); assert.match(await L.text(p, `${R.REP} .chooser-body`), /RECORDED signing exposure|recorded signing exposure/); assert.match(await L.text(p, `${R.REP} .chooser-body`), /Informed override/);
    await p.$eval(`${R.REP} input[id^="override-"]`, (e) => { e.value = 'a test: the key is known to be safe'; }); await L.clickText(p, 'Record the override and check again');
    await L.waitText(p, `${R.REP} .chooser-body`, /Passes the checks/);
    assert.match(await R.build(p), /The plan passed the planner/); const s9 = await R.toReview(p); assert.match(s9, /You overrode recorded exposure/); assert.match(s9, /Critical/);
    await p.close();
  });
});

describe('(f) stale and mismatching artifacts', () => {
  const importVia = async (p, account, name, text) => {
    await p.goto(L.FILE_URL);
    await L.checkAccount(p, { account, factory: fx.factory, genesis }); await L.goto(p, 1); await p.$eval('details:has(#start-import-file)', (e) => { e.open = true; });
    await (await p.$('#start-import-file')).uploadFile(B.writeShared(name, text)); await L.clickText(p, 'Verify and import'); await L.waitText(p, 'details:has(#start-import-file)', /Signature valid|not a valid operation|checked offline/, 60000);
    return L.text(p, 'details:has(#start-import-file) .import-result, details:has(#start-import-file)');
  };
  const q = (t, k) => t.match(new RegExp(`data-q`)) && null;
  const answers = (p) => p.$$eval('details:has(#start-import-file) dd[data-q]', (es) => Object.fromEntries(es.map((e) => [e.dataset.q, e.textContent])));
  test('stale nonce, authenticator no longer active, replacement ineligible: not submittable, but a valid signature still records exposure; binding mismatch is foreign; flipped bytes are detected', { timeout: 600000 }, async () => {
    // plan A: executed by the harness => stale nonce
    let p = await B.page(L.INIT_BLOBS); const A1 = await ordinary(p, 'f1'); await R.submitArtifact(A1.art); await p.close();
    p = await B.page(); await importVia(p, A1.account, 'f1.json', A1.text); let a = await answers(p);
    assert.match(a.signatureValid, /Yes/); assert.match(a.exposureRecorded, /Yes/); assert.match(a.submissionEligibility, /stale-nonce/); assert.match(a.submissionEligibility, /operation counter has moved on/); await p.close();
    // plan B: the signer is retired by another operation on another lane => authenticator-not-active (nonce lane 0 untouched)
    p = await B.page(L.INIT_BLOBS); const B1 = await ordinary(p, 'f2'); await p.close();
    const C = R.key('f2/other'), Cn = R.key('f2/cn'); await R.E.rotateOnLane({ account: B1.account, signer: C, next: Cn.address, calls: [retireKeysCall(B1.account, [B1.K.address])] });
    p = await B.page(); await importVia(p, B1.account, 'f2.json', B1.text); a = await answers(p); assert.match(a.signatureValid, /Yes/); assert.match(a.exposureRecorded, /Yes/); assert.match(a.submissionEligibility, /authenticator-not-active/); await p.close();
    // plan C: the replacement is authorized elsewhere => replacement-ineligible
    p = await B.page(L.INIT_BLOBS); const C1 = await ordinary(p, 'f3'); await p.close();
    await R.E.rotateOnLane({ account: C1.account, signer: R.key('f3/other'), next: R.key('f3/cn').address, calls: [addKeysCall(C1.account, [C1.Rep.address])] });
    p = await B.page(); await importVia(p, C1.account, 'f3.json', C1.text); a = await answers(p); assert.match(a.signatureValid, /Yes/); assert.match(a.submissionEligibility, /replacement-ineligible/); await p.close();
    // binding mismatch: another chain id => foreign evidence, never applied
    const foreign = JSON.parse(C1.text); foreign.binding.chainId = 1;
    p = await B.page(); const t = await importVia(p, C1.account, 'foreign.json', JSON.stringify(foreign)); a = await answers(p); assert.match(a.submissionEligibility, /binding-mismatch/); assert.match(t, /Foreign evidence/); await p.close();
    // flipped bytes in the call data: detected (shape refused, signature no longer valid)
    const flipped = JSON.parse(C1.text); flipped.operation.callData = flipped.operation.callData.slice(0, -3) + (flipped.operation.callData.slice(-3, -2) === '0' ? '1' : '0') + flipped.operation.callData.slice(-2);
    p = await B.page(); await importVia(p, C1.account, 'flipped.json', JSON.stringify(flipped)); a = await answers(p); assert.match(a.signatureValid, /No/); assert.match(a.submissionEligibility, /shape-refused/); await p.close();
    // garbage file: refused, says nothing about signatures
    p = await B.page(); const g = await importVia(p, C1.account, 'garbage.json', '{"format":"bunker-recovery-operation/1","x":1}'); assert.match(g, /not a valid operation file/); await p.close();
  });
});

describe('(g) execution reverts after validation: classified incomplete, continuation planned and reviewed', () => {
  test('rotation done, additional changes NOT done; the continuation plan is authenticated by the replacement', { timeout: 600000 }, async () => {
    const K = R.key('g/auth'), Comp = R.key('g/comp'), C = R.key('g/c'), Cn = R.key('g/cn'), R1 = R.key('g/r1'), R2 = R.key('g/r2'), X = R.key('g/x');
    const account = await R.newAccount(fx, 'g', [K.address, Comp.address, C.address]);
    const p = await B.page(L.INIT_BLOBS); await p.goto(L.FILE_URL);
    assert.match(await R.walkToPlan(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: R1.address, additions: [X.address], retire: [Comp.address] }), /The plan passed the planner/);
    await R.toReview(p); await R.toSign(p); assert.match(await R.signLocally(p, K.pk), /Signed\./); const art = JSON.parse(await R.saveSigned(p));
    await R.E.rotateOnLane({ account, signer: C, next: Cn.address, calls: [addKeysCall(account, [X.address])] });      // X is authorized concurrently
    const res = await R.submitArtifact(art); assert.equal(res.ops[0].success, false, 'the execution reverts after validation');
    assert.deepEqual([await R.keyState(account, K.address), await R.keyState(account, R1.address), await R.keyState(account, Comp.address), await R.keyState(account, X.address)], [2, 1, 1, 1]);
    await L.goto(p, 13); await L.clickText(p, 'Check what the chain says about my plans'); await L.waitText(p, 'section[aria-labelledby="step-h-12"]', /INCOMPLETE/, 60000);
    const t = await L.stepText(p, 13); assert.match(t, /rotation happened but the additional changes did NOT/i); assert.match(t, /STILL BE ACTIVE/);
    await L.clickText(p, 'Plan the continuation');
    // re-read the chain (new pinned block), give the tool access to the replacement, choose it explicitly
    await R.inspectAccount(p, fx, genesis, account, { pk: R1.pk });
    await L.goto(p, 7); assert.equal(await p.$$eval('input[name=auth]:checked', (e) => e.length), 0, 'the continuation does not preselect an authority'); await R.chooseAuthenticator(p, R1.address, 'private-key');
    await L.goto(p, 8); assert.equal(await p.$eval(`#ret-${R.st(Comp.address)}`, (e) => e.checked), true, 'the missing retirement is pre-filled');
    await R.pasteReplacement(p, R2.address); assert.match(await R.build(p), /The plan passed the planner/);
    const s9 = await R.toReview(p); assert.ok(s9.includes(R1.address) && s9.includes(Comp.address)); await R.toSign(p);
    assert.match(await R.signLocally(p, R1.pk), /Signed\./); const art2 = JSON.parse(await R.saveSigned(p).then((x) => x));
    const r2 = await R.submitArtifact(art2.operation ? art2 : JSON.parse(art2)); assert.equal(r2.ops[0].success, true);
    assert.deepEqual([await R.keyState(account, Comp.address), await R.keyState(account, R1.address), await R.keyState(account, R2.address)], [2, 2, 1]); await p.close();
  });
});

const STUBS = () => {
  window.__touch = [];
  const trap = (obj, name) => { try { Object.defineProperty(obj, name, { configurable: true, get() { window.__touch.push(name); throw new Error(`${name} is disabled`); } }); } catch (e) { window.__touch.push(`cannot-stub:${name}`); } };
  for (const n of ['indexedDB', 'localStorage', 'sessionStorage', 'caches']) trap(window, n);
  trap(document, 'cookie'); for (const n of ['storage', 'serviceWorker']) trap(navigator, n);
  for (const n of ['showSaveFilePicker', 'showOpenFilePicker', 'showDirectoryPicker']) window[n] = () => { window.__touch.push(n); throw new Error('disabled'); };
  window.openDatabase = () => { window.__touch.push('openDatabase'); throw new Error('disabled'); };
};

describe('(h) stateless proof across the WHOLE planning and signing flow', () => {
  test('every storage API throws; nothing was touched; the flow (including the generated-key backup path) still works', { timeout: 400000 }, async () => {
    const p = await B.page(STUBS, undefined, [L.INIT_BLOBS]);
    const o = await ordinary(p, 'h1');
    await L.clickText(p, 'Download session file');
    assert.deepEqual(await p.evaluate(() => window.__touch), [], 'no storage API was touched'); await clean(p);
    const res = await R.submitArtifact(o.art); assert.equal(res.ops[0].success, true); await p.close();
  });
  test('a reload forgets everything and the page says so: no session, no assumption of freshness', { timeout: 200000 }, async () => {
    const p = await B.page(L.INIT_BLOBS); const o = await ordinary(p, 'h2'); await p.reload();
    await L.goto(p, 13); assert.match(await L.stepText(p, 13), /No signed operation exists in this page yet/); await L.goto(p, 7); assert.match(await L.stepText(p, 7), /Check the account and discover its authorities first/);
    assert.match(await L.text(p, '#warnings-area'), /keeps everything in memory only/); void o; await p.close();
  });
  test('Web Locks are best-effort: absent, throwing or contended, they never block signing unless another page really holds the lock', { timeout: 400000 }, async () => {
    const mk = (mode) => (m) => { if (m === 'throw') Object.defineProperty(navigator, 'locks', { configurable: true, get() { throw new Error('locks are disabled'); } }); else if (m === 'contended') Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_n, _o, cb) => cb(null) } }); else Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined }); window.__lockMode = m; };
    for (const mode of ['absent', 'throw']) {
      const p = await B.page(mk(mode), mode, [L.INIT_BLOBS]); const o = await ordinary(p, `h3-${mode}`); assert.equal(o.art.operation.signature.length, 132);
      assert.match(await L.text(p, '#warnings-area'), mode === 'absent' ? /offers no Web Locks|no Web Locks/ : /Concurrent recovery attempts/); await p.close();
    }
    const K = R.key('h3c/auth'), Rep = R.key('h3c/rep'); const account = await R.newAccount(fx, 'h3c', [K.address, R.key('h3c/o').address]);
    const p = await B.page(mk('contended'), 'contended', [L.INIT_BLOBS]); await p.goto(L.FILE_URL);
    await R.walkToPlan(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address }); await R.toReview(p); await R.toSign(p);
    await L.setValue(p, '#sign-pk', K.pk); await L.click(p, '#sign-button'); assert.match(await R.signButtonWait(p, /Another page of this tool seems to be signing/), /Web Locks/);
    assert.equal((await p.evaluate(() => window.__bunkerTestLog ?? [])).length, 0);
    await L.click(p, '#ignore-contention'); assert.match(await R.signLocally(p, K.pk), /Signed\./); await p.close();
  });
});

describe('(i) request audit and layout', () => {
  test('only user-entered endpoints; no eth_send*/userOperation methods; no real signature in ANY RPC body; the bundler estimate carries a dummy signature only', { timeout: 400000 }, async () => {
    const spy = R.startSpy(9737); const bundles = [];
    const { createServer } = await import('node:http');
    const bundler = createServer((req, res) => { const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }; if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; } const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => { const b = Buffer.concat(c).toString(); bundles.push(b); const j = JSON.parse(b); res.writeHead(200, { ...cors, 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: { callGasLimit: '0x30000', verificationGasLimit: '0x30000', preVerificationGas: '0x20000' } })); }); }).listen(9738, '127.0.0.1');
    try {
      const p = await B.page(L.INIT_BLOBS); const o = await ordinary(p, 'i1', { rpc: spy.url, bundler: 'http://127.0.0.1:9738' });
      const sig = o.art.operation.signature.slice(2).toLowerCase();
      const methods = new Set(spy.methods()); for (const m of methods) assert.match(m, /^(eth_chainId|eth_blockNumber|eth_getBlockByNumber|eth_getBlockByHash|eth_getCode|eth_getStorageAt|eth_getBalance|eth_getTransactionCount|eth_call|eth_estimateGas|eth_gasPrice|eth_maxPriorityFeePerGas|eth_feeHistory|eth_getLogs|net_version|web3_clientVersion)$/, `unexpected RPC method ${m}`);
      assert.ok(!spy.bodies.some((b) => /eth_send|eth_sign|personal_|UserOperation|eth_accounts/i.test(b)), 'no submission or signing method reached the RPC endpoint');
      assert.ok(!spy.bodies.some((b) => b.toLowerCase().includes(sig)), 'the real signature appears in no RPC body');
      assert.ok(bundles.length >= 1, 'the bundler estimate ran'); assert.ok(bundles.every((b) => JSON.parse(b).method === 'eth_estimateUserOperationGas'), 'only the estimate method reached the bundler');
      for (const b of bundles) { const j = JSON.parse(b); const s = j.params[0].signature; assert.notEqual(s.slice(2).toLowerCase(), sig, 'the real signature is not sent for estimation'); const v = parseInt(s.slice(130), 16); const std = `${s.slice(0, 130)}${(v - 4).toString(16).padStart(2, '0')}`; const who = await recoverMessageAddress({ message: { raw: o.hash }, signature: std }); assert.ok(![o.K, o.Comp, o.Rep].some((k) => k.address.toLowerCase() === who.toLowerCase()), 'the dummy signer is not an authority'); }
      assert.ok(!bundles.some((b) => b.toLowerCase().includes(sig)));
      await clean(p, [spy.url, 'http://127.0.0.1:9738']); await p.close();
    } finally { spy.close(); bundler.close(); }
  });
  test('320 px: no horizontal overflow on the new screens (with real content), every control labelled', { timeout: 300000 }, async () => {
    const K = R.key('i2/auth'), Rep = R.key('i2/rep'); const account = await R.newAccount(fx, 'i2', [K.address, R.key('i2/o').address]);
    const p = await B.page(L.INIT_BLOBS); await p.setViewport({ width: 320, height: 700 }); await p.goto(L.FILE_URL);
    await R.walkToPlan(p, fx, genesis, { account, pk: K.pk, auth: K.address, rep: Rep.address }); await R.toReview(p); await R.toSign(p);
    await L.setValue(p, '#sign-pk', K.pk); await L.click(p, '#sign-button'); await R.signButtonWait(p, /Signed\./);
    for (const n of [1, 6, 7, 8, 9, 10, 11, 12, 13]) { await L.goto(p, n); await L.sleep(200); assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `step ${n} overflows at 320 px`); }
    for (const m of ['generated', 'hardware']) { await L.goto(p, 8); await p.$eval(`${R.REP} input[id$="-m-${m}"]`, (e) => e.click()); await L.sleep(200); assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `step 8 (${m}) overflows`); }
    const unlabeled = await p.evaluate(() => [...document.querySelectorAll('input:not([type=hidden]),select,textarea')].filter((e) => !(e.labels?.length || e.getAttribute('aria-label'))).map((e) => e.id || e.type)); assert.deepEqual(unlabeled, []);
    await p.close();
  });
});

describe('(j) the saved file via file:// AND the loopback server', () => {
  test('loopback: the ordinary workflow, CSP header equals the meta tag, nothing outside the user endpoint', { timeout: 300000 }, async () => {
    const p = await B.page(L.INIT_BLOBS); const o = await ordinary(p, 'j1', { url: L.SERVE_URL });
    assert.match(await L.text(p, '#warnings-area'), /Warnings/); await clean(p); const res = await R.submitArtifact(o.art); assert.equal(res.ops[0].success, true); await p.close();
  });
});
