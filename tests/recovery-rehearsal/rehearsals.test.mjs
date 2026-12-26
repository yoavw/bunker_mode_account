// R4c rehearsals. EVIDENCE LABELS used in every test title:
//   [software]  real code of this repo (CLI, extension modules, recovery.html) with software test keys, no device;
//   [mocked-hw] a hardware/wallet TEST DOUBLE (fake Ledger/Trezor of the test build, EIP-1193 mock provider): NOT hardware evidence;
//   [real-svc]  the chain is a real geth dev chain with the REAL EntryPoint v0.9 and the bundler is a REAL Rundler v0.11.
// Every rehearsal is [real-svc]; it adds [software] and/or [mocked-hw] as stated. NO physical device and NO real wallet (MetaMask etc.) is involved anywhere.
// The recovery phase never sees the primary wallet's directory: it is moved away and made unreadable (wallet.lockAway) and the browser container never mounts it.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateMnemonic, english } from 'viem/accounts';
import { readFileSync } from 'node:fs';
import * as X from './lib.mjs';
const { L, R, E, T, W } = X;

let fx, B, genesis, spyRpc, spyBundler; const cleanups = [];
const mn = () => generateMnemonic(english);
const emgPath = (c) => c.addresses["m/44'/60'/0'/9999'/1337'/0'/0'/0'"];
const rotPath = (c, i = 0) => c.addresses[`m/44'/60'/0'/9999'/1337'/0'/1'/${i}'`];
before(async () => { fx = await L.deployFixtures(); genesis = await L.genesisHash(); spyRpc = T.startProxy(T.SPY_RPC_PORT, L.GETH); spyBundler = T.startProxy(T.SPY_BUNDLER_PORT, T.RUNDLER); B = await new L.Browser().start(); await L.sleep(500); });
after(async () => { try { T.docker('start', T.RUNDLER_NAME); } catch { /* running */ } spyRpc?.close(); spyBundler?.close(); await B?.stop(); for (const c of cleanups) c(); });
const newWallet = async (name, o = {}) => { const w = W.wallet(name, { factory: fx.factory, mnemonic: mn(), ...o }); await w.init(); return w; };
const lock = (w) => { const l = W.lockAway(w); cleanups.push(l.cleanup); assert.ok(l.proveUnavailable()); return l; };

describe('(4) [software][real-svc] CLI software emergency-key export -> independent import', () => {
  test('CLI deploys; `keys export` writes an encrypted keystore; the wallet directory is unavailable; the app recovers from the keystore alone', { timeout: 600000 }, async () => {
    const w = await newWallet('r4'); const account = await w.deploy(); await W.fundNative(account, '1');
    const c = w.config(); const emg = emgPath(c), rot = rotPath(c);
    const file = X.join(w.home, 'export', 'emg.keystore.json'); const PW = 'export-password-rehearsal-4';
    const r = w.run(['keys', 'export', '--role', 'emergency', '--key', '0', '--out', file, '--password-env', 'KX_PW', ...W.SW], 'export\n', { KX_PW: PW });
    assert.match(r.out, /VERIFIED/); const ks = readFileSync(file, 'utf8');
    const rep = R.key('r4/rep'); const l = lock(w);
    // ---- recovery phase: nothing but account/chain/RPC + the keystore text + the app
    assert.ok(l.proveUnavailable());
    const p = await X.openApp(B); await X.identify(p, account); await X.importKeystore(B, p, ks, PW); await X.discover(p);
    await X.plan(p, { auth: emg, kind: 'keystore', rep: rep.address, retire: [rot] }); await X.toSigning(p);
    assert.match(await X.signKeystore(B, p, ks, PW), /Signed\./);
    const v = await X.submitAndVerify(p); assert.equal(v.status, 'complete');
    assert.ok(l.proveUnavailable(), 'the wallet directory was never needed');
    assert.deepEqual(await X.states(account, [emg, rot, rep.address]), [2, 2, 1]);
    assert.match(await T.fact(p, 'retired'), /yes/); assert.match(await T.fact(p, 'replacement'), /yes/);
    await X.audit(p); await p.close();
  });
});

const clickWhenPresent = async (p, label) => { await p.waitForFunction((t) => [...document.querySelectorAll('button')].some((b) => b.textContent.includes(t) && b.offsetParent !== null), { timeout: 60000, polling: 200 }, label); await R.clickVisible(p, label); };

describe('(1) [software setup][mocked-hw recovery][real-svc] Bunker-derived HARDWARE emergency authority (fake Ledger double)', () => {
  test('the CLI creates the account on the standard test seed and rotates once; the rotating key is "compromised"; the emergency key lives on the (double) Ledger; recovery signs through the double only', { timeout: 700000 }, async () => {
    const w = await newWallet('r1', { mnemonic: W.MNEMONIC, index: 0 }); const account = await w.deploy(); await W.fundNative(account, '1');
    const dep = w.run(['deposit', '--amount', '0.2'], 'yes\n'); assert.match(dep.out, /deposited in/);
    const rot1 = w.run(['rotate', '--yes', ...W.SW]); assert.match(rot1.out, /INCLUDED/, rot1.out.slice(-800));
    const E0 = L.bunkerAccount(0, 1337, 0, 0, 0).address, R0 = L.bunkerAccount(0, 1337, 0, 1, 0).address, R1 = L.bunkerAccount(0, 1337, 0, 1, 1).address;
    assert.deepEqual(await X.states(account, [E0, R0, R1]), [1, 2, 1]); const rep = R.key('r1/rep'); const l = lock(w);
    const p = await X.openApp(B, { hw: { ledger: {} } }); await X.identify(p, account);
    await L.goto(p, 3); await p.$eval('#m-ledger', (e) => { e.open = true; }); await L.clickText(p, 'Authorize Ledger'); await L.waitText(p, '#m-ledger', /Authorized: /);
    await L.clickText(p, 'Read addresses from the Ledger'); await L.waitText(p, '#m-ledger', /Addresses on your Ledger/, 90000); assert.ok((await L.text(p, '#m-ledger')).includes(E0));
    await X.discover(p);
    await X.plan(p, { auth: E0, kind: 'ledger', rep: rep.address, retire: [R1] }); await X.toSigning(p);
    await R.clickVisible(p, 'Authorize Ledger'); await L.waitText(p, 'section[aria-labelledby="step-h-9"]', /Authorized: /); await L.click(p, '#sign-button');
    assert.match(await R.signButtonWait(p, /Signed\.|Declined|Uncertain|refused/, 120000), /Signed\./);
    const log = (await p.evaluate(() => window.__bunkerTestLog)).filter((e) => e.fn === 'ledger.signPersonalMessage'); assert.equal(log.length, 1);
    const v = await X.submitAndVerify(p); assert.equal(v.status, 'complete'); assert.ok(l.proveUnavailable());
    assert.deepEqual(await X.states(account, [E0, R0, R1, rep.address]), [2, 2, 2, 1]);
    await X.audit(p); await p.close();
  });
});

describe('(3) [mocked-hw][real-svc] ordinary Ethereum address managed by ANOTHER wallet (EIP-1193 mock provider)', () => {
  test('account deployed with the wallet-managed address as external emergency authority; the mock wallet signs the 32 bytes via personal_sign only; no forbidden method is called', { timeout: 600000 }, async () => {
    const K = R.key('r3/walletkey'), Other = R.key('r3/other'), rep = R.key('r3/rep');
    const w = await newWallet('r3'); const account = await w.deploy(K.address, 'my browser wallet'); await W.fundNative(account, '1');
    const rot = rotPath(w.config()); const l = lock(w);
    const p = await B.page(R.WALLET, { accounts: [K.address], other: Other.address }, [L.INIT_BLOBS, T.NO_STORAGE]); await p.exposeFunction('__harnessSign', R.harnessSigner([K])); await p.goto(L.FILE_URL);
    await X.identify(p, account); await R.connectWallet(p); await X.discover(p);
    await X.plan(p, { auth: K.address, kind: 'eip1193', rep: rep.address, retire: [rot] }); await X.toSigning(p);
    await L.click(p, '#sign-button'); assert.match(await R.signButtonWait(p, /Signed\.|Declined|Uncertain|refused/), /Signed\./);
    const calls = await R.mockCalls(p); assert.equal(calls.filter((m) => m === 'personal_sign').length, 1); assert.equal(await p.evaluate(() => window.__banned ?? []).then((x) => x.length), 0);
    const v = await X.submitAndVerify(p); assert.equal(v.status, 'complete'); assert.ok(l.proveUnavailable());
    assert.deepEqual(await X.states(account, [K.address, rot, rep.address]), [2, 2, 1]);
    assert.equal(await E.pub.getBalance({ address: K.address }), 0n, 'the wallet-managed authority holds no ETH and sent no transaction');
    await p.close();
  });
});

const stepOf = (n) => `section[aria-labelledby="step-h-${n - 1}"]`;
const RPC_ = X.RPC;
describe('(8) [software][real-svc] offline unsigned export -> app RESTART (Chromium restarted) -> external signing by foundry `cast` -> signed import -> submission', () => {
  test('first session exports the UNSIGNED package and is closed; the whole browser is restarted; a new session resumes from the file alone, an independent signer signs the shown hash, the signature is imported, submitted, verified', { timeout: 900000 }, async () => {
    const K = R.key('r8/offline'); const rep = R.key('r8/rep');
    const w = await newWallet('r8'); const account = await w.deploy(K.address, 'offline signer'); await W.fundNative(account, '1'); const rot = rotPath(w.config()); const l = lock(w);
    // ---- session 1
    let p = await X.openApp(B); await X.identify(p, account); await X.discover(p);
    await R.chooseAction(p, 'secure'); await L.goto(p, 7); await p.$eval('#offline-address', (e, a) => { e.value = a; }, K.address); await L.click(p, '#auth-offline'); await L.goto(p, 8);
    await R.pasteReplacement(p, rep.address); await L.click(p, `#ret-${R.st(rot)}`);
    assert.match(await R.build(p), /The plan passed the planner/); await R.toReview(p); const hash = await L.text(p, '#review-userophash'); await R.toSign(p);
    await L.click(p, '#export-unsigned'); await L.waitText(p, stepOf(10), /Your INTENT was recorded first/);
    const unsigned = R.opBlob(await L.blobs(p), false); assert.ok(unsigned); await p.close();
    // ---- the browser is restarted: no page, no profile, no memory survives
    await B.stop(); B = await new L.Browser().start(); await L.sleep(500);
    // ---- session 2 (nothing but account/chain/RPC + the file)
    p = await X.openApp(B); await X.identify(p, account);
    await L.goto(p, 10); await (await p.$('#resume-unsigned-file')).uploadFile(B.writeShared('unsigned.json', unsigned)); await L.click(p, '#resume-unsigned-go');
    await L.waitText(p, '#resume-unsigned-view', /Verified and ready for your review/, 120000);
    await p.$eval('#resume-authorize', (e) => e.click());
    const opts = await p.$$eval('#resume-signer option', (o) => o.map((x) => `${x.value}|${x.textContent}`)); const offIdx = opts.find((o) => /offline/i.test(o))?.split('|')[0]; assert.ok(offIdx !== undefined, `an offline-signer option: ${opts.join(' ; ')}`);
    await p.select('#resume-signer', offIdx); await L.click(p, '#resume-continue'); await L.waitText(p, stepOf(10), /Authorized for ONE signing action/, 15000);
    const shown = await L.stepText(p, 10); assert.ok(shown.includes(hash), 'the page shows the same userOpHash the first session showed');
    const sig = X.offlineSigner(K.pk).sign(hash);                                  // external signer: another implementation, another process, the key only in its environment
    await L.setValue(p, '#offline-sig', sig); await L.clickText(p, 'Import the signature or the signed file'); await L.waitText(p, stepOf(10), /Valid signature/, 60000);
    assert.equal(await R.keyState(account, K.address), 1, 'nothing was sent yet');
    const v = await X.submitAndVerify(p); assert.equal(v.status, 'complete'); assert.ok(l.proveUnavailable());
    assert.deepEqual(await X.states(account, [K.address, rot, rep.address]), [2, 2, 1]); await X.audit(p); await p.close();
  });
});

describe('(2) [software][real-svc] independently generated EXTERNAL authority (account NOT recomputable from the seed): public descriptor + the external key', () => {
  test('deploy --emergency-address with a key generated outside the wallet; the descriptor is the only wallet artifact kept; the app verifies the descriptor claims against the chain and recovers with the raw external key', { timeout: 600000 }, async () => {
    const K = R.key('r2/external'); const rep = R.key('r2/rep');
    const w = await newWallet('r2'); const account = await w.deploy(K.address, 'cold storage'); await W.fundNative(account, '1'); const rot = rotPath(w.config());
    const df = X.join(w.home, 'out', 'descriptor.json'); const dr = w.run(['recovery-descriptor', 'export', '--out', df]); assert.equal(dr.code, 0, dr.out); const desc = readFileSync(df, 'utf8');
    assert.ok(!/test test|privateKey|xpub/i.test(desc)); const l = lock(w);
    const p = await X.openApp(B);
    await L.setValue(p, '#desc-text', desc); await L.clickText(p, 'Read descriptor'); await L.waitText(p, 'body', /Descriptor read\. Everything in it is a claim/);
    assert.equal((await p.$eval('#account', (e) => e.value)).toLowerCase(), account.toLowerCase()); await L.setValue(p, '#rpc1', RPC_); await L.click(p, '#advanced-view .actions .primary');
    await L.waitText(p, stepOf(2), /Claims in your descriptor file/, 90000); const s2 = await L.stepText(p, 2); assert.doesNotMatch(s2, /FAILED/, s2.slice(0, 500));
    await X.importRawKey(p, K.pk); const d = await X.discover(p); assert.match(d, new RegExp(K.address.slice(2), 'i'));
    await X.plan(p, { auth: K.address, kind: 'private-key', rep: rep.address, retire: [rot] }); await X.toSigning(p); assert.match(await R.signLocally(p, K.pk), /Signed\./);
    const v = await X.submitAndVerify(p); assert.equal(v.status, 'complete'); assert.ok(l.proveUnavailable());
    assert.deepEqual(await X.states(account, [K.address, rot, rep.address]), [2, 2, 1]); await X.audit(p); await p.close();
  });
});

describe('(6) [software][real-svc] independently generated ENCRYPTED recovery-key backup (CLI `recovery-key create`, keystore verified by a Python decryptor)', () => {
  test('recovery key created and backup-verified by the CLI before it is authorised; the keystore file (+ password) is all the user keeps', { timeout: 600000 }, async () => {
    const w = await newWallet('r6'); const PW = 'recovery-backup-password-6'; const ksFile = X.join(w.home, 'keys', 'rk.keystore.json');
    const c = w.run(['recovery-key', 'create', '--out', ksFile, '--label', 'safe deposit box', '--password-env', 'RK_PW'], '', { RK_PW: PW }); const addr = c.out.match(/recovery key address\s+(0x[0-9a-fA-F]{40})/)?.[1]; assert.ok(addr, c.out); assert.match(c.out, /backup VERIFIED/);
    const ks = readFileSync(ksFile, 'utf8'); assert.match(R.pyCheck(ksFile, PW, addr), /^PASS/);
    const account = await w.deploy(addr, 'safe deposit box'); await W.fundNative(account, '1'); const rot = rotPath(w.config()); const rep = R.key('r6/rep'); const l = lock(w);
    const p = await X.openApp(B); await X.identify(p, account); await X.importKeystore(B, p, ks, PW); await X.discover(p);
    await X.plan(p, { auth: addr, kind: 'keystore', rep: rep.address, retire: [rot] }); await X.toSigning(p); assert.match(await X.signKeystore(B, p, ks, PW), /Signed\./);
    const v = await X.submitAndVerify(p); assert.equal(v.status, 'complete'); assert.ok(l.proveUnavailable());
    assert.deepEqual(await X.states(account, [addr, rot, rep.address]), [2, 2, 1]); await X.audit(p); await p.close();
  });
});

describe('(7) [software][real-svc] RAW key import (CLI `keys export --raw`, typed confirmation)', () => {
  test('the raw emergency key file is the only artifact; pasted into the app, used for signing locally; the field is cleared and nothing is stored', { timeout: 600000 }, async () => {
    const w = await newWallet('r7'); const account = await w.deploy(); await W.fundNative(account, '1'); const c = w.config(); const emg = emgPath(c), rot = rotPath(c);
    const raw = X.join(w.home, 'export', 'emg.raw'); const r = w.run(['keys', 'export', '--role', 'emergency', '--key', '0', '--out', raw, '--raw', ...W.SW], 'export raw key\n'); assert.match(r.out, /RAW export/);
    assert.equal(W.mode(raw), '600'); const pk = readFileSync(raw, 'utf8').trim(); assert.match(pk, /^0x[0-9a-f]{64}$/); const rep = R.key('r7/rep'); const l = lock(w);
    const p = await X.openApp(B); await X.identify(p, account); await X.importRawKey(p, pk); assert.equal(await p.$eval('#pk', (e) => e.value), '', 'the field is cleared after use'); await X.discover(p);
    await X.plan(p, { auth: emg, kind: 'private-key', rep: rep.address, retire: [rot] }); await X.toSigning(p); assert.match(await R.signLocally(p, pk), /Signed\./);
    const v = await X.submitAndVerify(p); assert.equal(v.status, 'complete'); assert.ok(l.proveUnavailable());
    assert.deepEqual(await X.states(account, [emg, rot, rep.address]), [2, 2, 1]); assert.doesNotMatch(await L.text(p, 'body'), new RegExp(pk.slice(2)), 'the key is not shown anywhere'); await X.audit(p); await p.close();
  });
});

/** the CLI wallet with its emergency key exported as a raw file (the artifact), the account funded natively; returns what the recovery phase may use */
async function rawExportedWallet(name) {
  const w = await newWallet(name); const account = await w.deploy(); await W.fundNative(account, '1'); const c = w.config(); const emg = emgPath(c), rot = rotPath(c);
  const raw = X.join(w.home, 'export', 'emg.raw'); w.run(['keys', 'export', '--role', 'emergency', '--key', '0', '--out', raw, '--raw', ...W.SW], 'export raw key\n');
  return { w, account, emg, rot, pk: readFileSync(raw, 'utf8').trim() };
}
const repScope = R.REP;

describe('(9) [software][real-svc] PASTED replacement address (from another wallet)', () => {
  test('ineligible pasted addresses (the signing authority itself, a retired key, a still-active key) are refused; a fresh pasted address passes and becomes the authority', { timeout: 700000 }, async () => {
    const w = await newWallet('r9'); const account = await w.deploy(); await W.fundNative(account, '1');
    assert.match(w.run(['deposit', '--amount', '0.2'], 'yes\n').out, /deposited in/); assert.match(w.run(['rotate', '--yes', ...W.SW]).out, /INCLUDED/);
    const c = w.config(); const emg = emgPath(c), rot0 = rotPath(c, 0), rot1 = rotPath(c, 1); assert.ok(rot1, 'the config records the new rotating key');
    const raw = X.join(w.home, 'export', 'emg.raw'); w.run(['keys', 'export', '--role', 'emergency', '--key', '0', '--out', raw, '--raw', ...W.SW], 'export raw key\n'); const pk = readFileSync(raw, 'utf8').trim();
    assert.deepEqual(await X.states(account, [emg, rot0, rot1]), [1, 2, 1]); const rep = R.key('r9/rep'); const l = lock(w);
    const p = await X.openApp(B); await X.identify(p, account); await X.importRawKey(p, pk); await X.discover(p);
    await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, emg, 'private-key'); await L.goto(p, 8);
    await R.pasteReplacement(p, emg); assert.match(await L.text(p, `${repScope} .chooser-body`), /Not eligible/);
    await R.pasteReplacement(p, rot0); assert.match(await L.text(p, `${repScope} .chooser-body`), /Not eligible/);
    await R.pasteReplacement(p, rot1); assert.match(await L.text(p, `${repScope} .chooser-body`), /Not eligible/);
    await R.pasteReplacement(p, rep.address); assert.match(await L.text(p, `${repScope} .chooser-body`), /Passes the checks/);
    await L.click(p, `#ret-${R.st(rot1)}`); assert.match(await R.build(p), /The plan passed the planner/); await X.toSigning(p); assert.match(await R.signLocally(p, pk), /Signed\./);
    const v = await X.submitAndVerify(p); assert.equal(v.status, 'complete'); assert.ok(l.proveUnavailable());
    assert.deepEqual(await X.states(account, [emg, rot0, rot1, rep.address]), [2, 2, 2, 1]); await X.audit(p); await p.close();
  });
});

describe('(10) [software][real-svc] GENERATED replacement with a VERIFIED saved backup', () => {
  test('signing stays disabled until the saved file is selected back and decrypts; after recovery the backup (decrypted independently) really controls the new authority', { timeout: 700000 }, async () => {
    const { w, account, emg, rot, pk } = await rawExportedWallet('r10'); const l = lock(w); const PW = 'generated-backup-password-10';
    const p = await X.openApp(B); await X.identify(p, account); await X.importRawKey(p, pk); await X.discover(p);
    await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, emg, 'private-key'); await L.goto(p, 8);
    await p.$eval(`${repScope} input[id$="-m-generated"]`, (e) => e.click()); await L.clickText(p, 'Generate a fresh key'); await p.waitForSelector(`${repScope} [id$="-genaddr"]`);
    const gen = await p.$eval(`${repScope} [id$="-genaddr"]`, (e) => e.textContent); assert.match(gen, /^0x[0-9a-fA-F]{40}$/);
    await p.$eval(`${repScope} input[id$="-pw1"]`, (e, v) => { e.value = v; }, PW); await p.$eval(`${repScope} input[id$="-pw2"]`, (e, v) => { e.value = v; }, PW);
    await L.clickText(p, 'Create the encrypted backup file'); await L.waitText(p, `${repScope} .chooser-body`, /was offered for download/, 120000);
    const ksText = (await L.blobs(p)).find((b) => b.text.includes('"crypto"') && b.text.includes('bunker-recovery-key/1'))?.text; assert.ok(ksText);
    await L.click(p, `#ret-${R.st(rot)}`); assert.match(await R.build(p), /The plan passed the planner/); await R.toReview(p); await R.toSign(p);
    assert.match(await L.stepText(p, 10), /Signing is disabled/); assert.equal(await p.$eval('#sign-button', (e) => e.disabled), true, 'unverified backup: signing disabled');
    await L.goto(p, 8); await (await p.$(`${repScope} input[id$="-bk-file"]`)).uploadFile(B.writeShared('saved-backup.json', ksText)); await p.$eval(`${repScope} input[id$="-bk-pw"]`, (e, v) => { e.value = v; }, PW);
    await L.clickText(p, 'Verify the saved backup'); await L.waitText(p, `${repScope} .chooser-body`, /Backup verified/, 120000);
    assert.match(await R.build(p), /The plan passed the planner/); await X.toSigning(p); assert.equal(await p.$eval('#sign-button', (e) => e.disabled), false); assert.match(await R.signLocally(p, pk), /Signed\./);
    const v = await X.submitAndVerify(p); assert.equal(v.status, 'complete'); assert.ok(l.proveUnavailable());
    assert.deepEqual(await X.states(account, [emg, rot, gen]), [2, 2, 1]);
    // independent proof that the SAVED backup controls the new authority: the harness decrypts it (wallet package) and signs a real rotation on the chain with it
    const dec = W.BL && (await import('@bunker/wallet')).decryptKeystore(ksText, PW); const gk = `0x${Buffer.from(dec.privateKey).toString('hex')}`; assert.equal(dec.address.toLowerCase(), gen.toLowerCase());
    const nxt = R.key('r10/next'); await X.harnessRotate({ account, signer: { pk: gk }, next: nxt.address }); assert.deepEqual(await X.states(account, [gen, nxt.address]), [2, 1], 'the generated key, recovered from its saved backup, signed a real operation');
    await X.audit(p); await p.close();
  });
});

describe('(11) [software][mocked-hw][real-svc] HARDWARE-DERIVED replacement (fake Trezor double derives a Bunker path on the device)', () => {
  test('the double derives the replacement address (consent for the temporary Prompt mode, Strict restored); nothing is signed by the device; recovery completes and the derived address is active', { timeout: 700000 }, async () => {
    const { w, account, emg, rot, pk } = await rawExportedWallet('r11'); const l = lock(w);
    const p = await X.openApp(B, { hw: { trezor: {} } }); await X.identify(p, account); await X.importRawKey(p, pk); await X.discover(p);
    await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, emg, 'private-key'); await L.goto(p, 8);
    await p.$eval(`${repScope} input[id$="-m-hardware"]`, (e) => e.click()); await p.$eval(`${repScope} select[id$="-dev"]`, (e) => { e.value = 'trezor'; });
    await L.clickText(p, 'Authorize the device'); await L.waitText(p, `${repScope} .chooser-body`, /Authorized: /); await L.clickText(p, 'Derive the address on the device');
    await L.waitText(p, `${repScope} .consent`, /Allow temporary Prompt mode/); await L.clickText(p, 'Allow temporary Prompt mode'); await L.waitText(p, `${repScope} .chooser-body`, /Derived: 0x/, 90000);
    const derived = L.bunkerAccount(0, 1337, 0, 1, 10).address; const t = await L.text(p, `${repScope} .chooser-body`); assert.ok(t.includes(derived)); assert.match(t, /Derivation path: m\/44'\/60'\/0'\/9999'\/1337'\/0'\/1'\/10'/); assert.match(t, /Strict was restored and read back/);
    await L.click(p, `#ret-${R.st(rot)}`); assert.match(await R.build(p), /The plan passed the planner/); await X.toSigning(p); assert.match(await R.signLocally(p, pk), /Signed\./);
    assert.ok(!(await p.evaluate(() => window.__bunkerTestLog.map((e) => e.fn))).some((f) => /sign/i.test(f)), 'no signing call reached the device');
    const v = await X.submitAndVerify(p); assert.equal(v.status, 'complete'); assert.ok(l.proveUnavailable()); assert.deepEqual(await X.states(account, [emg, rot, derived]), [2, 2, 1]);
    assert.match(await L.stepText(p, 9) + await L.stepText(p, 13), /Derivation path|m\/44/); await p.close();
  });
});

import { mnemonicToAccount } from 'viem/accounts';
const seedKey = (mnemonic, role, key, index = 0) => { const pk = mnemonicToAccount(mnemonic, { path: `m/44'/60'/0'/9999'/1337'/${index}'/${role}'/${key}'` }).getHdKey().privateKey; return `0x${Buffer.from(pk).toString('hex')}`; };

describe('(12) [software][real-svc] recovery after PRIMARY-SEED COMPROMISE: independently controlled authorities retire the known compromised ones', () => {
  test('the attacker (holding the seed) rotates the emergency key to attacker keys; the user recovers with an independently added authority (raw key), retires every KNOWN compromised authority; what stays unknown is reported', { timeout: 900000 }, async () => {
    const X1 = R.key('r12/indep1'), X2 = R.key('r12/indep2'), A = R.key('r12/attacker-a'), Bk = R.key('r12/attacker-b'), rep = R.key('r12/rep');
    const w = await newWallet('r12'); const account = await w.deploy(); await W.fundNative(account, '1'); const c = w.config(); const emg = emgPath(c), rot = rotPath(c);
    assert.match(w.run(['deposit', '--amount', '0.3'], 'yes\n').out, /deposited in/);
    for (const x of [X1, X2]) { const r = w.run(['keys', 'add', '--address', x.address, '--yes', ...W.SW], `${W.PHRASE}\n`); assert.match(r.out, /INCLUDED/, r.out.slice(-600)); }
    const rots = [0, 1, 2, 3].map((i) => rotPath(w.config(), i)).filter(Boolean); let rotA = null; for (const a of rots) if ((await W.keyState(account, a)) === 1) rotA = a;   // `keys add` is a rotating operation: the active rotating key moved on
    assert.ok(rotA && rotA.toLowerCase() !== rot.toLowerCase()); assert.deepEqual(await X.states(account, [emg, rot, rotA, X1.address, X2.address]), [1, 2, 1, 1, 1]);
    const l = lock(w);          // the primary wallet is gone; the SEED is what the attacker holds
    // ---- the attack (the harness plays the attacker with the seed's emergency key): emergency key -> attacker key A, and B added
    const atk = await X.harnessRotateOnLane({ account, signer: { pk: seedKey(w.mnemonic, 0, 0) }, next: A.address, calls: [E.addCall(account, [Bk.address])], lane: 0n }); assert.equal(atk.ops[0].success, true);
    assert.deepEqual(await X.states(account, [emg, A.address, Bk.address]), [2, 1, 1]);
    // ---- recovery with the independent authority X1 only
    const p = await X.openApp(B); await X.identify(p, account); await X.importRawKey(p, X1.pk); const d = await X.discover(p);
    for (const a of [A, Bk, X1, X2]) assert.match(d, new RegExp(a.address.slice(2), 'i'), 'discovery lists the attacker keys too');
    assert.match(d, /conditional|incomplete|unknown|cannot/i, 'the discovery states its limits');
    await X.plan(p, { auth: X1.address, kind: 'private-key', rep: rep.address, retire: [rotA, A.address, Bk.address] }); await X.toSigning(p); assert.match(await R.signLocally(p, X1.pk), /Signed\./);
    const v = await X.submitAndVerify(p); assert.equal(v.status, 'complete'); assert.ok(l.proveUnavailable());
    assert.deepEqual(await X.states(account, [X1.address, rotA, A.address, Bk.address, X2.address, rep.address]), [2, 2, 2, 2, 1, 1]);
    assert.match(v.text, /No claim of exclusive control/); assert.match(v.text, new RegExp(X2.address.slice(2), 'i'), 'the independent authority that stays active is listed'); assert.match(v.text, /Limitations/);
    assert.doesNotMatch(v.text, /you are safe|is now secure/i); assert.match(v.text, /never discovered|not been discovered|cannot be ruled out|unknown authorit/i, 'what remains unknown is stated');
    await X.audit(p); await p.close();
  });
});

// ---- shared pieces of the fault-injection rehearsals (13)-(17): the page talks to recording spies in front of the chain and the real Rundler
const reset = () => { spyRpc.hook = null; spyBundler.hook = null; spyRpc.clear(); spyBundler.clear(); };
const idSpy = (p, account) => X.identify(p, account, { check: { rpc: spyRpc.url } });
const sendBundler = async (p, n) => { await L.click(p, '#send-bundler'); return T.waitEvents(p, n); };
const resumeSigned = async (p, name, text) => { await L.goto(p, 11); await (await p.$('#resume-file')).uploadFile(B.writeShared(name, text)); await L.click(p, '#resume-go'); };
const epBalAbi = [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }];
const depositOf = (a) => E.pub.readContract({ address: L.ENTRY_POINT, abi: epBalAbi, functionName: 'balanceOf', args: [a] });

describe('(15) [software][real-svc] NATIVE-BALANCE prefunding with ZERO initial EntryPoint deposit', () => {
  test('an account with a tiny native balance and no deposit is not ready (the page says funding); funded natively it is ready; the real Rundler includes the operation; the deposit stays at zero before and the account paid from its balance', { timeout: 700000 }, async () => {
    reset(); const { w, account, emg, rot, pk } = await (async () => { const x = await newWallet('r15'); const account = await x.deploy(); const c = x.config(); const emg = emgPath(c), rot = rotPath(c);
      const raw = X.join(x.home, 'export', 'emg.raw'); x.run(['keys', 'export', '--role', 'emergency', '--key', '0', '--out', raw, '--raw', ...W.SW], 'export raw key\n'); return { w: x, account, emg, rot, pk: readFileSync(raw, 'utf8').trim() }; })();
    await W.fundNative(account, '0.000000001'); assert.equal(await depositOf(account), 0n, 'ZERO initial EntryPoint deposit'); const l = lock(w); const rep = R.key('r15/rep');
    const p = await X.openApp(B); await idSpy(p, account); await X.importRawKey(p, pk); await X.discover(p);
    // the planner refuses while the account cannot pay (no deposit, tiny balance); the page says why in words about funding
    await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, emg, 'private-key'); await L.goto(p, 8); await R.pasteReplacement(p, rep.address); await L.click(p, `#ret-${R.st(rot)}`);
    const refused = await R.build(p); assert.doesNotMatch(refused, /The plan passed the planner/); assert.match(refused, /fund|prefund|balance|deposit/i, refused.slice(0, 600));
    await W.fundNative(account, '0.5'); assert.equal(await depositOf(account), 0n, 'still no EntryPoint deposit: only a native balance');
    assert.match(await R.build(p), /The plan passed the planner/); await X.toSigning(p); assert.match(await R.signLocally(p, pk), /Signed\./);
    await T.toSubmit(p, 'ready');
    const balBefore = await E.pub.getBalance({ address: account }); assert.equal(await depositOf(account), 0n);
    await T.setBundler(p, X.BUNDLER); await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted'); await T.waitIncluded(p);
    const v = await T.verify(p, 1, /^complete/); assert.equal(v.status, 'complete'); assert.ok(l.proveUnavailable());
    const balAfter = await E.pub.getBalance({ address: account }); assert.ok(balAfter < balBefore, 'the account paid its own gas from its native balance'); assert.deepEqual(await X.states(account, [emg, rot, rep.address]), [2, 2, 1]);
    await X.audit(p); await p.close();
  });
});

describe('(14) [software][real-svc] BUNDLER OUTAGE -> DIRECT fallback (real Rundler container stopped)', () => {
  test('signed once; the stopped bundler gives UNCERTAIN/transport failure; switch to direct in step 11 with an ordinary funded key; the authority is NOT asked again; the signature went to the node only; complete', { timeout: 800000 }, async () => {
    reset(); const { w, account, emg, rot, pk } = await rawExportedWallet('r14'); const l = lock(w); const rep = R.key('r14/rep'); const sub = R.key('r14/submitter');
    await W.fundNative(sub.address, '1');
    const p = await X.openApp(B); await idSpy(p, account); await X.importRawKey(p, pk); await X.discover(p);
    await X.plan(p, { auth: emg, kind: 'private-key', rep: rep.address, retire: [rot] }); await X.toSigning(p); assert.match(await R.signLocally(p, pk), /Signed\./);
    T.docker('stop', T.RUNDLER_NAME);
    try {
      await T.toSubmit(p); await T.setBundler(p, X.BUNDLER); await L.click(p, '#send-bundler'); const ev = await T.waitEvents(p, 1, 120000); assert.ok(['uncertain', 'rejected'].includes(ev[0].state), `bundler down: ${ev[0].state} ${ev[0].text}`);
      assert.equal(await W.keyState(account, emg), 1, 'nothing executed');
      await L.click(p, '#m11-direct'); await T.waitSel(p, '#s11-eoa-pk'); await p.$eval('#s11-eoa-pk', (e) => e.closest('details')?.setAttribute('open', '')); await L.setValue(p, '#s11-eoa-pk', sub.pk); await R.clickVisible(p, 'Use this key');
      await T.waitSel(p, '#s11-eoa-address'); assert.equal((await L.text(p, '#s11-eoa-address')).toLowerCase(), sub.address.toLowerCase());
      await L.setValue(p, '#s11-sub-rpc', spyRpc.url); await L.click(p, '#s11-eoa-feasibility'); await p.waitForSelector('#s11-feasibility-result[data-ready="true"]', { timeout: 60000 });
      await L.click(p, '#send-direct'); const evs = await T.waitEvents(p, 2); assert.equal(evs[1].kind, 'direct'); assert.equal(evs[1].state, 'accepted', evs[1].text);
      await T.waitIncluded(p); const v = await T.verify(p, 1, /^complete/); assert.equal(v.status, 'complete'); assert.ok(l.proveUnavailable());
      assert.deepEqual(await X.states(account, [emg, rot, rep.address]), [2, 2, 1]);
      const sig = T.sigOf(await T.signedText(p)); assert.deepEqual([...new Set(T.sigSightings(spyRpc, sig))], ['eth_sendRawTransaction'], 'the signature reached the chain node only inside the outer transaction');
      assert.equal(await E.pub.getBalance({ address: emg }), 0n, 'the recovery authority needed and spent no ETH'); await p.close();
    } finally { T.docker('start', T.RUNDLER_NAME); await L.sleep(5000); }
  });
});

import { encodeAddKeys, encodeKeys } from '@bunker/recovery-core';
describe('(16) [software][real-svc] application REVERT after validation, then a successful CONTINUATION', () => {
  test('another party adds X first; a lagging node fools the pre-check; the real Rundler includes the operation; INCOMPLETE; the continuation (authenticated by the earlier replacement, never auto-signed) completes', { timeout: 900000 }, async () => {
    reset(); const K = R.key('r16/ext'), Bk = R.key('r16/bk'), R1 = R.key('r16/r1'), R2 = R.key('r16/r2'), Xk = R.key('r16/x'), Cn = R.key('r16/cn');
    const w = await newWallet('r16'); const account = await w.deploy(K.address, 'recovery authority'); await W.fundNative(account, '1');
    assert.match(w.run(['deposit', '--amount', '0.3'], 'yes\n').out, /deposited in/); assert.match(w.run(['keys', 'add', '--address', Bk.address, '--yes', ...W.SW], `${W.PHRASE}\n`).out, /INCLUDED/);
    let rotA = null; for (let i = 0; i < 4; i++) { const a = rotPath(w.config(), i); if (a && (await W.keyState(account, a)) === 1) rotA = a; } assert.ok(rotA); const rotPk = seedKey(w.mnemonic, 1, [0, 1, 2, 3].find((i) => rotPath(w.config(), i)?.toLowerCase() === rotA.toLowerCase()));
    const l = lock(w);
    const p = await X.openApp(B); await idSpy(p, account); await X.importRawKey(p, K.pk); await X.discover(p);
    await X.plan(p, { auth: K.address, kind: 'private-key', rep: R1.address, additions: [Xk.address], retire: [Bk.address] }); await X.toSigning(p); assert.match(await R.signLocally(p, K.pk), /Signed\./);
    // another party (holding the compromised rotating key) adds X on lane 1: the planned addition will now revert at execution
    const conc = await X.harnessRotateOnLane({ account, signer: { pk: rotPk }, next: Cn.address, calls: [{ target: account, value: 0n, data: encodeAddKeys([Xk.address]) }], lane: 1n }); assert.equal(conc.ops[0].success, true);
    await T.toSubmit(p, 'ready').catch(() => undefined); await L.click(p, '#prepare-op'); await T.waitReadiness(p, 'stale-but-valid', 60000);
    assert.match(await L.text(p, '#readiness-box'), /replacement-no-longer-fresh|no longer a never-authorized/, 'an honest check refuses: X is no longer fresh');
    spyRpc.hook = (j) => (j.method === 'eth_call' && String(j.params?.[0]?.data).toLowerCase() === encodeKeys(Xk.address).toLowerCase() ? { respond: { jsonrpc: '2.0', id: j.id, result: `0x${'00'.repeat(32)}` } } : undefined);
    await L.click(p, '#prepare-op'); await T.waitReadiness(p, 'ready', 60000); await T.setBundler(p, X.BUNDLER); await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted'); spyRpc.hook = null; await T.waitIncluded(p);
    const v = await T.verify(p, 1, /^incomplete$/); assert.equal(v.status, 'incomplete'); assert.match(await T.fact(p, 'execution'), /REVERTED after validation/); assert.match(await T.fact(p, 'intended'), /NOT/); assert.match(v.text, /Nothing is signed automatically/);
    assert.deepEqual(await X.states(account, [K.address, R1.address, Bk.address]), [2, 1, 1], 'the authority that was to be retired is STILL ACTIVE');
    await L.clickText(p, 'Plan the continuation (nothing is signed)');
    await idSpy(p, account); await X.importRawKey(p, R1.pk); await X.discover(p);
    await R.chooseAction(p, 'secure'); await R.chooseAuthenticator(p, R1.address, 'private-key'); await L.goto(p, 8); await R.pasteReplacement(p, R2.address);
    assert.equal(await p.$eval(`#ret-${R.st(Bk.address)}`, (e) => e.checked), true, 'the retirement that did not happen is asked again');
    assert.match(await R.build(p), /The plan passed the planner/); await X.toSigning(p); assert.match(await R.signLocally(p, R1.pk), /Signed\./);
    await T.toSubmit(p); await T.setBundler(p, X.BUNDLER); const n0 = (await T.events(p)).length; await L.click(p, '#send-bundler'); await T.waitEvents(p, n0 + 1); await T.waitIncluded(p);
    const done = await T.verify(p, 1, /^complete/); assert.equal(done.status, 'complete'); assert.ok(l.proveUnavailable());
    assert.deepEqual(await X.states(account, [K.address, Bk.address, R1.address, R2.address, Xk.address, Cn.address]), [2, 2, 2, 1, 1, 1]);
    assert.match(done.text, new RegExp(Xk.address.slice(2), 'i'), 'X, authorized by the other party, is REPORTED as still active'); await p.close();
  });
});

describe('(17) [software][real-svc] INCOMPLETE discovery: the completion report is qualified', () => {
  test('log reads fail (discovery INCOMPLETE, said so); plan, sign, submit, verify; limitations state it; no claim of exclusive control', { timeout: 700000 }, async () => {
    reset(); const { w, account, emg, rot, pk } = await rawExportedWallet('r17'); const l = lock(w); const rep = R.key('r17/rep');
    spyRpc.hook = (j) => (j.method === 'eth_getLogs' ? { respond: { jsonrpc: '2.0', id: j.id, error: { code: -32000, message: 'logs unavailable on this node' } } } : undefined);
    const p = await X.openApp(B); await idSpy(p, account); await X.importRawKey(p, pk); const d = await X.discover(p); assert.match(await L.stepTextAll(p, 4), /INCOMPLETE|incomplete/); assert.match(d, /logs unavailable|could not be read|incomplete/i);
    await X.plan(p, { auth: emg, kind: 'private-key', rep: rep.address, retire: [] });   // with the history unreadable the page cannot even LIST the rotating key: nothing to tick
    await X.toSigning(p); assert.match(await R.signLocally(p, pk), /Signed\./);
    spyRpc.hook = (j) => (j.method === 'eth_getLogs' ? { respond: { jsonrpc: '2.0', id: j.id, error: { code: -32000, message: 'logs unavailable on this node' } } } : undefined);
    await T.toSubmit(p); await T.setBundler(p, X.BUNDLER); await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted'); await T.waitIncluded(p);
    const v = await T.verify(p, 1, /^complete/); assert.equal(v.status, 'complete'); assert.ok(l.proveUnavailable());
    assert.match(await L.text(p, '#limitations'), /discovery was INCOMPLETE/i); assert.match(v.text, /No claim of exclusive control/); assert.doesNotMatch(v.text, /you are safe|is now secure/i);
    assert.deepEqual(await X.states(account, [emg, rot, rep.address]), [2, 1, 1], 'the authority the page could not see is STILL ACTIVE: exactly what the qualified report must not hide'); assert.doesNotMatch(v.text, new RegExp(rot.slice(2), 'i'), 'the page cannot name what it could not discover'); await p.close(); spyRpc.hook = null;
  });
});

describe('(13) interrupted SIGNING and SUBMISSION, with and without retained files', () => {
  const walletPageOf = async (K, other) => { const p = await B.page(R.WALLET, { accounts: [K.address], other: other.address }, [L.INIT_BLOBS, T.NO_STORAGE]); await p.exposeFunction('__harnessSign', R.harnessSigner([K])); p.rec.posts = []; await p.goto(L.FILE_URL); return p; };
  /** wallet account K (external emergency) + independent Other (added by the CLI); session 1 is interrupted at the signing request (the wallet reports an error: UNCERTAIN) */
  async function interruptedSigning(label, keepSession) {
    const K = R.key(`${label}/wallet1`), O = R.key(`${label}/wallet2`), rep1 = R.key(`${label}/rep`), rep = keepSession ? R.key(`${label}/rep-second-session`) : rep1;   // an imported session RESERVES the replacement of the interrupted plan: the second session needs another address
    const w = await newWallet(label); const account = await w.deploy(K.address, 'wallet one'); await W.fundNative(account, '1');
    assert.match(w.run(['deposit', '--amount', '0.3'], 'yes\n').out, /deposited in/); assert.match(w.run(['keys', 'add', '--address', O.address, '--yes', ...W.SW], `${W.PHRASE}\n`).out, /INCLUDED/);
    let rotA = null; for (let i = 0; i < 4; i++) { const a = rotPath(w.config(), i); if (a && (await W.keyState(account, a)) === 1) rotA = a; } assert.ok(rotA); const l = lock(w);
    let p = await walletPageOf(K, O); await X.identify(p, account); await R.connectWallet(p); await X.discover(p);
    await X.plan(p, { auth: K.address, kind: 'eip1193', rep: rep1.address, retire: [rotA] }); await X.toSigning(p);
    await p.evaluate(() => window.__setMode('error')); await L.click(p, '#sign-button'); assert.match(await R.signButtonWait(p, /Uncertain outcome/), /UNCERTAIN/);
    let session = null; if (keepSession) { await L.goto(p, 13); await L.clickText(p, 'Download session file'); session = (await L.blobs(p)).find((b) => b.text.includes('bunker-recovery-session/1')).text; assert.match(session, new RegExp(K.address.slice(2), 'i')); }
    await p.close();                                              // the interruption: the page is gone, every in-memory fact with it
    assert.equal(await W.keyState(account, K.address), 1, 'nothing was submitted: K is still active (and possibly exposed)');
    // ---- session 2: the second wallet account signs; the possibly exposed K is retired
    p = await walletPageOf(O, K); await X.identify(p, account);
    if (keepSession) { await L.goto(p, 1); await (await p.$('#start-import-file')).uploadFile(B.writeShared('kept-session.json', session)); await p.$eval('details:has(#start-import-file)', (e) => { e.open = true; }); await L.clickText(p, 'Verify and import'); await L.waitText(p, 'details:has(#start-import-file)', /session file read/); }
    await R.connectWallet(p); const d = await X.discover(p);
    const body = await p.evaluate(() => document.body.textContent);
    await X.plan(p, { auth: O.address, kind: 'eip1193', rep: rep.address, retire: [K.address, rotA] }); await X.toSigning(p); await L.click(p, '#sign-button'); assert.match(await R.signButtonWait(p, /Signed\.|Uncertain|Declined|refused/), /Signed\./);
    const v = await X.submitAndVerify(p); assert.equal(v.status, 'complete'); assert.ok(l.proveUnavailable());
    assert.deepEqual(await X.states(account, [K.address, O.address, rotA, rep.address]), [2, 2, 2, 1]);
    await p.close(); return { body, d, K };
  }
  test('(13a) [mocked-hw][real-svc] signing interrupted (wallet error, page closed) WITH the retained session file: the new session knows the authority is possibly exposed', { timeout: 900000 }, async () => {
    const r = await interruptedSigning('r13a', true);
    assert.match(r.body, /possibly exposed|may have signed|uncertain|exposure/i, 'the imported session is reflected in the page');
  });
  test('(13b) [mocked-hw][real-svc] the same interruption WITHOUT any retained file: nothing is known about the earlier attempt (the page must not call the authority unexposed); the user retires it anyway', { timeout: 900000 }, async () => {
    const r = await interruptedSigning('r13b', false);
    assert.doesNotMatch(r.body, new RegExp(`${r.K.address.slice(2)}[^]{0,200}(is possibly exposed|exposure recorded)`, 'i'), 'no invented exposure record (the tool has no memory)');
  });

  async function signedNotSent(label) {
    const { w, account, emg, rot, pk } = await rawExportedWallet(label); const l = lock(w); const rep = R.key(`${label}/rep`); reset();
    const p = await X.openApp(B); await idSpy(p, account); await X.importRawKey(p, pk); await X.discover(p);
    await X.plan(p, { auth: emg, kind: 'private-key', rep: rep.address, retire: [rot] }); await X.toSigning(p); assert.match(await R.signLocally(p, pk), /Signed\./);
    return { p, account, emg, rot, rep, pk, l };
  }
  test('(13c) [software][real-svc] submission interrupted (request lost, page closed) WITH the retained signed file: a NEW page resumes it without the authority and completes', { timeout: 900000 }, async () => {
    const { p, account, emg, rot, rep, l } = await signedNotSent('r13c'); await T.toSubmit(p); await T.setBundler(p, spyBundler.url);
    const text = await T.signedText(p); spyBundler.hook = (j) => (j.method === 'eth_sendUserOperation' ? { drop: true } : undefined); await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'uncertain'); await p.close(); spyBundler.hook = null;
    assert.equal(await W.keyState(account, emg), 1);
    const q = await X.openApp(B); await idSpy(q, account); await resumeSigned(q, 'signed.json', text); await T.waitReadiness(q, 'ready'); assert.equal(await q.$('#sign-pk'), null, 'no signing field: the authority is not involved');
    await T.setBundler(q, X.BUNDLER); await L.click(q, '#send-bundler'); assert.equal((await T.waitEvents(q, 1))[0].state, 'accepted'); await T.waitIncluded(q); const v = await T.verify(q, 1, /^complete/); assert.equal(v.status, 'complete');
    assert.deepEqual(await X.states(account, [emg, rot, rep.address]), [2, 2, 1]); assert.ok(l.proveUnavailable()); await q.close();
  });
  test('(13d) [software][real-svc] submission interrupted WITHOUT any retained file: (i) the bundler DID get it and executed; (ii) it never arrived and the signature is lost', { timeout: 900000 }, async () => {
    // (i) forwarded, answer dropped, page closed, nothing saved
    let s = await signedNotSent('r13d1'); await T.toSubmit(s.p); await T.setBundler(s.p, spyBundler.url);
    spyBundler.hook = (j) => (j.method === 'eth_sendUserOperation' ? { forwardThenDrop: true } : undefined); await L.click(s.p, '#send-bundler'); assert.equal((await T.waitEvents(s.p, 1))[0].state, 'uncertain'); await s.p.close(); spyBundler.hook = null;
    for (let i = 0; i < 60 && (await W.keyState(s.account, s.emg)) !== 2; i++) await L.sleep(1000);
    assert.deepEqual(await X.states(s.account, [s.emg, s.rot, s.rep.address]), [2, 2, 1], 'the operation executed while nobody was watching');
    let q = await X.openApp(B); await idSpy(q, s.account); const d = await (async () => { await L.goto(q, 4); await L.clickText(q, 'Discover authorities (reads'); await L.waitText(q, stepOf(4), /Authorities examined at block/, 90000); return L.stepText(q, 4); })();
    assert.match(d, new RegExp(s.rep.address.slice(2), 'i')); assert.match(d, /[Rr]etired/, 'a fresh session sees the chain truth: the authorities are rotated'); await q.close();
    // (ii) never arrived: the signature is lost; the authority is still active; sign AGAIN
    s = await signedNotSent('r13d2'); await T.toSubmit(s.p); await T.setBundler(s.p, spyBundler.url);
    spyBundler.hook = (j) => (j.method === 'eth_sendUserOperation' ? { drop: true } : undefined); await L.click(s.p, '#send-bundler'); assert.equal((await T.waitEvents(s.p, 1))[0].state, 'uncertain'); await s.p.close(); spyBundler.hook = null;
    await L.sleep(4000); assert.equal(await W.keyState(s.account, s.emg), 1, 'nothing executed: the signed operation is lost with the page');
    q = await X.openApp(B); await idSpy(q, s.account); await X.importRawKey(q, s.pk); await X.discover(q);
    const rep2 = R.key('r13d2/rep2'); await X.plan(q, { auth: s.emg, kind: 'private-key', rep: rep2.address, retire: [s.rot] }); await X.toSigning(q); assert.match(await R.signLocally(q, s.pk), /Signed\./);
    const v = await X.submitAndVerify(q); assert.equal(v.status, 'complete'); assert.deepEqual(await X.states(s.account, [s.emg, s.rot, rep2.address]), [2, 2, 1]); await q.close();
  });
});
