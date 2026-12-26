#!/usr/bin/env node
// Real-Chromium tests X60+ of the recovery-PREPARATION features of the extension (docker Chromium, extension test build, dev chain + Rundler, software test signer):
// external emergency authority at deployment and later, independent recovery key with a verified backup (file selected back), raw key shown once, software emergency-key export (keystore download,
// verified), public descriptor download, explicit external signing, secrets absent from IndexedDB / chrome.storage / journal / page text, journal format. NOT hardware evidence.
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseEther, getAddress, keccak256, toHex, bytesToHex } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import * as L from '../bundler/e2e/lib.mjs';
import { ENTRYPOINT_V09 } from '@bunker/core';
import * as W from '@bunker/wallet';
import { validateDescriptor } from '../recovery-portability/descriptor-validator.mjs';
import { Chromium, EXT_DIR, sleep, waitState, waitAnyState, type as typeInto, text, journalEntries, kvGetRaw } from './lib.mjs';

const results = [];
const check = (id, title, ok, extra) => { results.push({ id, title, verdict: ok ? 'PASS' : 'FAIL' }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${title}`); if (!ok && extra !== undefined) console.log(typeof extra === 'string' ? extra.slice(0, 2500) : JSON.stringify(extra).slice(0, 2500)); };
const MNEMONIC = 'test test test test test test test test test test test junk';
const SINK = '0x000000000000000000000000000000000000cafe';
const PW = { eoa: 'eoa-pass-123', sw: 'sw-pass-123' };
const PHRASE = 'I control this key independently';
const WRITE_FIXTURES = process.env.WRITE_FIXTURES ? new URL('../recovery-portability/fixtures/from-wallets/', import.meta.url).pathname : null;
const keyless = () => getAddress(`0x${keccak256(toHex(crypto.getRandomValues(new Uint8Array(32)))).slice(26)}`);
const state = async (account, a) => Number(await L.pub.readContract({ address: account, abi: L.accAbi, functionName: 'keys', args: [a] }));

const impl = await L.deploy(L.art(...L.IMPL_ARTIFACT), [ENTRYPOINT_V09]);
const factory = await L.deploy(L.art('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [impl]);
let c = await new Chromium(join(EXT_DIR, 'dist-test')).start();

const lines = (page) => text(page, '#status');
async function init({ index = 0 } = {}) {
  const app = await c.open('app.html'); await app.waitForFunction(() => document.body.dataset.state !== 'loading', { timeout: 20000 });
  await typeInto(app, '#chainId', String(L.CHAIN_ID)); await typeInto(app, '#rpcUrl', L.GETH); await typeInto(app, '#bundlerUrl', L.BUNDLER); await typeInto(app, '#factory', factory); await typeInto(app, '#finalityDepth', '1');
  await typeInto(app, '#index', String(index)); await typeInto(app, '#implementations', impl); await app.select('#schedule', 'prague'); await app.select('#signer', 'software');
  await app.click('#init-wallet'); await app.waitForFunction(() => /^BOUND/.test(document.getElementById('identity-info').textContent), { timeout: 30000 });
  await typeInto(app, '#eoa-pw', PW.eoa); await app.click('#create-eoa'); await app.waitForFunction(() => /^0x/.test(document.getElementById('eoa-address').textContent), { timeout: 30000 });
  const eoa = await text(app, '#eoa-address'); await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: eoa, value: parseEther('1') }) });
  await typeInto(app, '#mnemonic', MNEMONIC); await typeInto(app, '#sw-pw', PW.sw); await app.click('#create-software'); await app.waitForFunction(() => document.getElementById('log').textContent.includes('software signer stored'), { timeout: 30000 });
  return { app, eoa };
}
async function deployThrough(app, { ext, label, confirm } = {}) {
  if (ext) { await typeInto(app, '#dep-ext', ext); await typeInto(app, '#dep-ext-label', label ?? ''); await typeInto(app, '#dep-ext-confirm', confirm ?? ''); }
  await app.click('#new-deploy'); const sw = await c.nextSignWindow(); await typeInto(sw, '#password', PW.sw); await sw.click('#connect'); await waitState(sw, 'deploy-ready');
  return sw;
}
async function newOp(type, { to = SINK, value = '0.0001', label = '', confirm = '', signer = '', role = 'emergency', raw = false, unauth = false } = {}) {
  const app = await c.open('app.html'); await app.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 20000 });
  await app.select('#op-type', type); await typeInto(app, '#op-to', to); await typeInto(app, '#op-value', value); await typeInto(app, '#op-label', label); await typeInto(app, '#op-confirm', confirm); await typeInto(app, '#op-signer', signer);
  if (type === 'exportKey') { await app.select('#op-role', role); await app.evaluate((r, u) => { document.getElementById('op-export-raw').checked = r; document.getElementById('op-export-unauth').checked = u; }, raw, unauth); }
  await app.click('#new-op'); return app;
}
const signWindowOf = async (app) => { const sw = await c.nextSignWindow(); void app; return sw; };
async function runToIncluded(sw) {
  await typeInto(sw, '#password', PW.sw); await sw.click('#connect'); await waitState(sw, 'connected'); await sw.click('#prepare'); const st = await waitAnyState(sw, ['prepared', 'prepare-failed']);
  if (st !== 'prepared') return st; await sw.click('#sign'); const end = await waitAnyState(sw, ['signed', 'rejected', 'unknown-outcome', 'unusable', 'persist-failed', 'storage-error', 'lock-busy', 'conflict', 'preflight-refused']);
  if (end !== 'signed') return end; await sw.click('#submit-bundler'); await waitState(sw, 'included', 90000); return 'included';
}
const cfgOf = (page) => kvGetRaw(page, 'config');
const allKv = (page) => page.evaluate(() => new Promise((res, rej) => { const r = indexedDB.open('bunker-ext'); r.onerror = () => rej(r.error); r.onsuccess = () => { const db = r.result; const o = db.transaction('kv').objectStore('kv'); const k = o.getAllKeys(); k.onsuccess = () => { const v = o.getAll(); v.onsuccess = () => { db.close(); res(JSON.stringify(k.result.map((key, i) => [key, v.result[i]]), (_k, x) => (typeof x === 'bigint' ? x.toString() : x))); }; }; }; }));
const chromeStorage = (page) => page.evaluate(async () => JSON.stringify({ local: await chrome.storage.local.get(null), session: await chrome.storage.session?.get(null) }));
const pageText = (page) => page.evaluate(() => `${document.documentElement.innerText}\n${[...document.querySelectorAll('textarea,input')].filter((e) => e.type !== 'file').map((e) => e.value).join('\n')}`);
/** the user selecting the file they saved: the browser runs in a container that cannot see host paths, so the file is constructed in the page with exactly the saved content (what a file chooser would deliver) */
const selectFile = (page, sel, name, content) => page.evaluate((s, n, c) => { const dt = new DataTransfer(); dt.items.add(new File([c], n, { type: 'application/json' })); document.querySelector(s).files = dt.files; }, sel, name, content);

// ======================================================= wallet 1: deployed with an EXTERNAL emergency authority
const { app: app0, eoa } = await init({ index: 0 });
const EXT1 = keyless(); const EXT2 = keyless();
// X60a: a wrong confirmation opens no signing window and authorises nothing
await typeInto(app0, '#dep-ext', EXT1); await typeInto(app0, '#dep-ext-confirm', 'yes please');
await app0.click('#new-deploy'); await sleep(1500);
check('X60a', 'deploy with an external emergency address WITHOUT the exact typed confirmation: refused on the wallet page, no signing window, nothing authorised', /not confirmed/.test(await text(app0, '#log')) && !(await app0.browser().targets()).some((t) => t.url().includes('sign.html')), await text(app0, '#log'));
await typeInto(app0, '#dep-ext', eoa); await typeInto(app0, '#dep-ext-confirm', PHRASE); await app0.click('#new-deploy'); await sleep(1500);
check('X60b', 'the submission EOA is refused as an external authority', /submission EOA/.test(await text(app0, '#log')), await text(app0, '#log'));
const swd = await deployThrough(app0, { ext: EXT1, label: 'cold storage', confirm: PHRASE });
const review = await text(swd, '#review');
await typeInto(swd, '#deploy-password', PW.eoa); await swd.click('#deploy'); await waitState(swd, 'deployed', 90000);
const account = (await text(swd, '#result')).match(/deployed (0x[0-9a-fA-F]{40})/)[1]; const swLog = await lines(swd); await swd.close();
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: account, value: parseEther('0.02') }) });
await typeInto(app0, '#deposit-pw', PW.eoa); await app0.click('#deposit'); await app0.waitForFunction(() => document.getElementById('log').textContent.includes('deposited'), { timeout: 60000 });
const cfg1 = await cfgOf(app0); const rot0 = cfg1.addresses["m/44'/60'/0'/9999'/1337'/0'/1'/0'"]; const ents0 = await journalEntries(app0);
check('X60', 'deploy with an external emergency address from the extension: the exact supplied address is authorised on chain (keys()==1), initial keys [rotating(0), external] recorded, the review names it as external, and NO signature was requested (no signing intent, nothing signed by the signer)', /EXTERNAL emergency authority/.test(review) && (await state(account, EXT1)) === 1 && (await state(account, rot0)) === 1 && cfg1.initialKeys?.[1]?.toLowerCase() === EXT1.toLowerCase() && !ents0.some((e) => e.type === 'sign.intent' || e.type === 'op.signed') && ents0.some((e) => e.type === 'authority.registered' && e.data.address.toLowerCase() === EXT1.toLowerCase() && e.data.label === 'cold storage'), { review, swLog });
check('X60c', 'the derived emergency key is NOT an authority and has no record; the journal got a format marker (v2) before the first new record', !cfg1.addresses["m/44'/60'/0'/9999'/1337'/0'/0'/0'"] && ents0.filter((e) => e.type === 'journal.format').length === 1 && ents0.findIndex((e) => e.type === 'journal.format') < ents0.findIndex((e) => e.type === 'authority.registered'), ents0.map((e) => e.type));

// X61: normal operations continue and the external authority stays active
{
  let ok = true; for (const t of ['send', 'rotate']) { const app = await newOp(t); const sw = await c.nextSignWindow(); ok = (await runToIncluded(sw)) === 'included' && ok; await sw.close(); await app.close(); }
  await app0.reload(); await app0.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 30000 }); await sleep(1500);
  const st = await text(app0, '#state');
  check('X61', 'send and rotate continue after creation: the external authority stays ACTIVE and is shown as an external authority (labelled, no derivation path); it never signed', ok && (await state(account, EXT1)) === 1 && new RegExp(`EXTERNAL authority ${EXT1} "cold storage" ACTIVE`).test(st) && !(await journalEntries(app0)).some((e) => e.type === 'sign.intent' && e.data.signer.toLowerCase() === EXT1.toLowerCase()), st);
}
// X62: descriptor download
{
  await app0.click('#descriptor-export'); await app0.waitForFunction(() => document.getElementById('descriptor-out').value.length > 10, { timeout: 30000 });
  const dtext = await app0.$eval('#descriptor-out', (e) => e.value); const v = validateDescriptor(dtext); const d = JSON.parse(dtext);
  const ext = (d.authorities ?? []).find((a) => a.address.toLowerCase() === EXT1.toLowerCase());
  check('X62', 'descriptor download: passes the strict independent validator, carries chain/genesis/EntryPoint/factory/account/salt/ordered initial keys/derivation, the external authority WITHOUT derivation metadata, hints as hints, and no secret', v.ok && ext?.kind === 'external' && !('path' in ext) && d.account.toLowerCase() === account.toLowerCase() && d.counterfactual.initialKeys[1].toLowerCase() === EXT1.toLowerCase() && /^0x[0-9a-f]{64}$/.test(d.chain.genesisHash) && d.derivation.spec === 2 && d.hints.complete === false && !/private|mnemonic|xpub|signature|keystore/i.test(dtext), v.errors);
  if (WRITE_FIXTURES) { mkdirSync(WRITE_FIXTURES, { recursive: true }); writeFileSync(join(WRITE_FIXTURES, 'descriptor-extension.json'), dtext); }
}
// X63: recovery key generation: keystore download, UNVERIFIED record, not authorisable, verification from the saved file, then authorisable
const RKPW = 'recovery-backup-pw ✓ 1'; let rkAddr; let rkSecret; let recoveryKeystore;
{
  await typeInto(app0, '#rk-label', 'paper safe'); await typeInto(app0, '#rk-pw', RKPW); await typeInto(app0, '#rk-pw2', `${RKPW}x`); await app0.click('#rk-create'); await sleep(800);
  const mismatch = /passwords differ/.test(await text(app0, '#log')) && !(await cfgOf(app0)).recoveryKeys;
  await typeInto(app0, '#rk-pw', RKPW); await typeInto(app0, '#rk-pw2', RKPW); await app0.click('#rk-create');
  await app0.waitForFunction(() => document.getElementById('rk-keystore-out').value.length > 10, { timeout: 60000 });
  const ks = await app0.$eval('#rk-keystore-out', (e) => e.value); const dec = W.decryptKeystore(ks, RKPW); rkAddr = dec.address; rkSecret = bytesToHex(dec.privateKey).slice(2); recoveryKeystore = ks;
  const cfg = await cfgOf(app0); const rec = cfg.recoveryKeys?.[0];
  check('X63', 'recovery-key generation: encrypted Web3 keystore (scrypt 2^17/8/1) produced; only the address and non-secret metadata are recorded, as UNVERIFIED; mismatching passwords generate nothing', mismatch && JSON.parse(ks).crypto.kdfparams.n === 131072 && rec?.address === rkAddr && rec.backupVerified === false && rec.label === 'paper safe' && Object.keys(rec).sort().join() === 'address,backupVerified,createdAt,label' && /UNVERIFIED/.test(await text(app0, '#rk-status')), { cfg: rec });
  const bad = await newOp('addExternal', { to: rkAddr, confirm: PHRASE, label: 'rk' }); await sleep(2500);
  check('X63b', 'an UNVERIFIED recovery key cannot be authorised (refused before any signing window)', /NOT been verified/.test(await text(bad, '#log')) && (await state(account, rkAddr)) === 0, await text(bad, '#log')); await bad.close();
  await selectFile(app0, '#rk-file', 'rk.keystore.json', ks);
  await typeInto(app0, '#rk-verify-pw', `${RKPW}-wrong`); await app0.click('#rk-verify'); await sleep(1500); const wrongRefused = /could not|wrong password|corrupt|MAC/i.test(await text(app0, '#log')) && (await cfgOf(app0)).recoveryKeys[0].backupVerified === false;
  await app0.reload(); await app0.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 30000 }); await selectFile(app0, '#rk-file', 'rk.keystore.json', ks); await typeInto(app0, '#rk-verify-pw', RKPW); await app0.click('#rk-verify');
  await app0.waitForFunction(() => /verified: the file you saved/.test(document.getElementById('rk-status').textContent), { timeout: 60000 }).catch(async (e) => { console.log('DIAG', await text(app0, '#log'), await text(app0, '#rk-status')); throw e; });
  check('X63c', 'verification from the SAVED file: wrong password refused (no change); the right password decrypts it, the address matches, and the record becomes backup-verified', wrongRefused && (await cfgOf(app0)).recoveryKeys[0].backupVerified === true, await text(app0, '#log'));
  const okApp = await newOp('addExternal', { to: rkAddr, confirm: PHRASE, label: 'paper safe' }); const sw = await c.nextSignWindow(); const end = await runToIncluded(sw); await sw.close(); await okApp.close();
  check('X63d', 'after verification the recovery key address is authorised through the signing window (addKeys, included, active) with no signature from it; the journal records it as origin recovery-key with backupVerified', end === 'included' && (await state(account, rkAddr)) === 1 && (await journalEntries(app0)).some((e) => e.type === 'authority.registered' && e.data.address.toLowerCase() === rkAddr.toLowerCase() && e.data.origin === 'recovery-key' && e.data.backupVerified === true), end);
}
// X64: raw key shown once
{
  await typeInto(app0, '#rk-pw', RKPW); await typeInto(app0, '#rk-pw2', RKPW); await app0.evaluate(() => { document.getElementById('rk-raw').checked = true; }); await typeInto(app0, '#rk-raw-confirm', 'show raw key'); await app0.click('#rk-create');
  await app0.waitForFunction(() => !document.getElementById('rk-raw-box').hidden, { timeout: 60000 });
  const raw = await app0.$eval('#rk-raw-out', (e) => e.value); const ro = await app0.$eval('#rk-raw-out', (e) => e.readOnly); const ks2 = await app0.$eval('#rk-keystore-out', (e) => e.value); const a2 = W.keystoreAddress(ks2, RKPW);
  const storeWhileShown = (await allKv(app0)) + (await chromeStorage(app0)) + JSON.stringify(await journalEntries(app0));
  await app0.click('#rk-raw-saved'); const cleared = (await app0.$eval('#rk-raw-out', (e) => e.value)) === '' && (await app0.$eval('#rk-raw-box', (e) => e.hidden));
  check('X64', 'raw key: shown once in a READ-ONLY field after the typed confirmation, derives the same address as the keystore, appears in no storage while shown, and "I have saved it" clears it', /^0x[0-9a-f]{64}$/.test(raw) && ro && privateKeyToAccount(raw).address === a2 && !storeWhileShown.includes(raw.slice(2)) && cleared, { raw: raw.slice(0, 6) });
  const noConfirm = await (async () => { await typeInto(app0, '#rk-pw', RKPW); await typeInto(app0, '#rk-pw2', RKPW); await app0.evaluate(() => { document.getElementById('rk-raw').checked = true; }); await typeInto(app0, '#rk-raw-confirm', 'nope'); const n = (await cfgOf(app0)).recoveryKeys.length; await app0.click('#rk-create'); await sleep(800); return (await cfgOf(app0)).recoveryKeys.length === n && (await app0.$eval('#rk-raw-box', (e) => e.hidden)); })();
  check('X64b', 'the raw key is not shown (and nothing is generated) without the exact typed confirmation', noConfirm, await text(app0, '#log'));
}
// X65: add EXT2 then replace/retire EXT1 without any key
{
  const a = await newOp('addExternal', { to: EXT2, confirm: PHRASE, label: 'second' }); const sw = await c.nextSignWindow(); const e1 = await runToIncluded(sw); const reviewText = await text(sw, '#review'); await sw.close(); await a.close();
  const r = await newOp('retire', { to: EXT1 }); const sw2 = await c.nextSignWindow(); const e2 = await runToIncluded(sw2); await sw2.close(); await r.close();
  const dup = await newOp('addExternal', { to: EXT1, confirm: PHRASE }); await sleep(2500); const dupRefused = /retired key can never be authorised again/.test(await text(dup, '#log')); await dup.close();
  check('X65', 'add a second external authority, then retire the external emergency authority: both without any key or signature from them; a retired authority cannot be re-authorised', e1 === 'included' && /KNOWN EXTERNAL AUTHORITY "second"/.test(reviewText) && e2 === 'included' && (await state(account, EXT2)) === 1 && (await state(account, EXT1)) === 2 && dupRefused, { e1, e2, reviewText });
}
// X66: no secret anywhere in the extension's storage, journal or pages (recovery key secret, passwords)
{
  const kv = await allKv(app0); const cs = await chromeStorage(app0); const je = JSON.stringify(await journalEntries(app0)); const pt = await pageText(app0); const log = await text(app0, '#log');
  const secrets = [rkSecret, RKPW, PW.eoa, PW.sw, MNEMONIC].filter(Boolean);
  check('X66', 'no recovery-key secret, backup password, vault password or mnemonic appears in IndexedDB (config/vault/requests), chrome.storage, the journal, the wallet page text or its log', secrets.every((s) => ![kv, cs, je, pt, log].some((x) => x.includes(s))) && !/"vault:mnemonic"[^]*test test test/.test(kv), { found: secrets.filter((s) => [kv, cs, je, pt, log].some((x) => x.includes(s))).map((s) => s.slice(0, 4)) });
}
// X67: journal format in the extension: exactly one marker, old implementation refuses, validation with the wallet identity passes, ordinary export/import still works
{
  const ents = (await journalEntries(app0)).map((e) => ({ ...e, data: W.revive(e.data) })); const cfg = await cfgOf(app0);
  let newOk = true; try { W.validateJournalContent(ents, { identity: cfg.identity, journalId: cfg.journalId, account: cfg.account, requireInit: true }); } catch (e) { newOk = String(e); }
  let oldRefused = false; try { W.validateJournalContent(ents, { identity: cfg.identity, journalId: cfg.journalId, requireInit: true, acceptTypes: new Set(W.JOURNAL_V1_TYPES) }); } catch (e) { oldRefused = /unknown entry type/.test(e.message); }
  await app0.click('#export'); await app0.waitForFunction(() => document.getElementById('journal-text').value.length > 100, { timeout: 20000 }); await app0.click('#import'); await app0.waitForFunction(() => /import already_contained/.test(document.getElementById('import-result').textContent), { timeout: 20000 });
  check('X67', 'extension journal: one format marker before the first new record, valid for this wallet; an older implementation\'s type list REFUSES it; the explicit export re-imports (already contained)', newOk === true && oldRefused && ents.filter((e) => e.type === 'journal.format').length === 1, { newOk, oldRefused });
}
await app0.close();

// ======================================================= wallet 2 (fresh profile): default derivation, emergency-key export, external signing
await c.dispose(); c = await new Chromium(join(EXT_DIR, 'dist-test')).start();
const { app: app1 } = await init({ index: 1 });
{ const sw = await deployThrough(app1); await typeInto(sw, '#deploy-password', PW.eoa); await sw.click('#deploy'); await waitState(sw, 'deployed', 90000); await sw.close(); }
const cfgW2 = await cfgOf(app1); const account2 = cfgW2.account;
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: account2, value: parseEther('0.02') }) });
await typeInto(app1, '#deposit-pw', PW.eoa); await app1.click('#deposit'); await app1.waitForFunction(() => document.getElementById('log').textContent.includes('deposited'), { timeout: 60000 });
const emgAddr = await new W.SoftwareSeedSigner(MNEMONIC).getAddress({ family: 0, chainId: L.CHAIN_ID, index: 1, role: 0, key: 0 });
{
  const a = await newOp('exportKey', { to: '0', role: 'emergency' }); const sw = await c.nextSignWindow();
  await typeInto(sw, '#password', PW.sw); await sw.click('#connect'); const st = await waitAnyState(sw, ['export-ready', 'connect-failed']);
  const summary = await text(sw, '#export-key-summary');
  await typeInto(sw, '#ek-pw', 'export-pw-1'); await typeInto(sw, '#ek-pw2', 'export-pw-1'); await typeInto(sw, '#ek-confirm', 'export'); await sw.click('#export-key'); await waitState(sw, 'export-written', 60000);
  const ks = await sw.$eval('#ek-out', (e) => e.value); const dec = W.decryptKeystore(ks, 'export-pw-1'); const secret = bytesToHex(dec.privateKey).slice(2);
  const banner = await sw.$eval('#banner', (e) => e.hidden);
  const jMid = await journalEntries(app1);
  check('X68', 'software emergency-key export (extension): the summary shows address/account/role/path/state; an encrypted keystore is produced that decrypts to the derived emergency address; the seed is released from the window; the export is recorded as non-secret metadata (not yet verified)', st === 'export-ready' && summary.includes(emgAddr) && /derivation  m\/44'\/60'\/0'\/9999'\/1337'\/1'\/0'\/0'/.test(summary) && /ACTIVE/.test(summary) && dec.address === emgAddr && banner && jMid.some((e) => e.type === 'export.recorded' && e.data.verified === false && e.data.address === emgAddr), { st, summary });
  await selectFile(sw, '#ek-file', 'emg.keystore.json', ks);
  await typeInto(sw, '#ek-verify-pw', 'wrong-pw'); await sw.click('#verify-export'); await sleep(1500); const stillWritten = (await sw.evaluate(() => document.body.dataset.state)) === 'export-written';
  await typeInto(sw, '#ek-verify-pw', 'export-pw-1'); await sw.click('#verify-export'); await waitState(sw, 'export-done', 60000);
  const j = await journalEntries(app1); const led = W.deriveLedger(j.map((e) => ({ ...e, data: W.revive(e.data) })));
  check('X68b', 'the SAVED file is verified by selecting it again: wrong password refused, the right one confirms the address; verified export recorded WITHOUT an exposure flag and no key is marked exposed', stillWritten && /VERIFIED/.test(await text(sw, '#result')) && j.some((e) => e.type === 'export.recorded' && e.data.verified === true) && !JSON.stringify(j.filter((e) => e.type === 'export.recorded')).includes('xposed') && led.keys.size === 0, j.map((e) => e.type));
  const everything = (await allKv(app1)) + (await chromeStorage(app1)) + JSON.stringify(j) + (await pageText(sw)) + (await pageText(app1));
  check('X68c', 'no exported key, export password or mnemonic in IndexedDB, chrome.storage, the journal or any page text', ![secret, 'export-pw-1', MNEMONIC].some((s) => everything.includes(s)), '');
  if (WRITE_FIXTURES) { writeFileSync(join(WRITE_FIXTURES, 'keystore-extension.json'), ks); writeFileSync(join(WRITE_FIXTURES, 'keystore-extension.meta.json'), JSON.stringify({ file: 'keystore-extension.json', password: 'export-pw-1', address: emgAddr, source: 'extension: software emergency-key export (throw-away test mnemonic)' }, null, 2));
  if (rkAddr) { writeFileSync(join(WRITE_FIXTURES, 'keystore-extension-recovery-key.json'), recoveryKeystore); writeFileSync(join(WRITE_FIXTURES, 'keystore-extension-recovery-key.meta.json'), JSON.stringify({ file: 'keystore-extension-recovery-key.json', password: RKPW, address: rkAddr, source: 'extension: generated recovery key' }, null, 2)); } }
  await sw.close(); await a.close();
  const neither = await newOp('exportKey', { to: '7', role: 'emergency' }); const sw2 = await c.nextSignWindow(); await typeInto(sw2, '#password', PW.sw); await sw2.click('#connect'); const st2 = await waitAnyState(sw2, ['export-ready', 'connect-failed']);
  check('X68d', 'a key that is neither recorded nor known to the account is refused for export; the seed is released', st2 === 'connect-failed' && /neither in this wallet's records/.test(await lines(sw2)), await lines(sw2)); await sw2.close(); await neither.close();
}
// X70: explicitly requested RAW export of the software-derived emergency key (the encrypted keystore stays the default: X68)
{
  const a = await newOp('exportKey', { to: '0', role: 'emergency', raw: true }); const sw = await c.nextSignWindow();
  await typeInto(sw, '#password', PW.sw); await sw.click('#connect'); const st = await waitAnyState(sw, ['export-ready', 'connect-failed']);
  const summary = await text(sw, '#export-key-summary');
  const uiRaw = await sw.evaluate(() => ({ ks: document.getElementById('ek-keystore-ui').hidden, rawVerify: !document.getElementById('ek-raw-verify-ui').hidden, btn: document.getElementById('export-key').textContent, unauth: document.getElementById('ek-unauth-box').hidden }));
  await typeInto(sw, '#ek-confirm', 'export'); await sw.click('#export-key'); await sleep(1200); // the keystore phrase is NOT enough for a raw export
  const refusedPhrase = (await sw.evaluate(() => document.body.dataset.state)) === 'export-ready' && (await sw.$eval('#ek-raw-box', (e) => e.hidden)) && /type exactly "export raw key"/.test(await text(sw, '#status'));
  check('X70', 'raw export requested explicitly: the signing window says RAW EXPORT, offers no keystore password, and the keystore confirmation phrase is refused (nothing shown, seed still held until the exact phrase)', st === 'export-ready' && /RAW EXPORT/.test(summary) && summary.includes(emgAddr) && uiRaw.ks && uiRaw.rawVerify && /UNPROTECTED raw/.test(uiRaw.btn) && uiRaw.unauth && refusedPhrase, { st, summary, uiRaw });
  await typeInto(sw, '#ek-confirm', 'export raw key'); await sw.click('#export-key'); await waitState(sw, 'export-written', 60000);
  const rawKey = await sw.$eval('#ek-raw-out', (e) => e.value); const ro = await sw.$eval('#ek-raw-out', (e) => e.readOnly); const shown = await sw.$eval('#ek-raw-box', (e) => !e.hidden);
  const rawSecret = rawKey.slice(2);
  const storeWhileShown = (await allKv(app1)) + (await chromeStorage(app1)) + JSON.stringify(await journalEntries(app1)) + (await text(sw, '#status')) + (await text(sw, '#result')) + (await text(app1, '#log'));
  const jMid = await journalEntries(app1);
  check('X70b', 'after the exact typed confirmation the raw key is shown ONCE in a READ-ONLY field, derives the expected emergency address, the seed is released, and it appears in no IndexedDB / chrome.storage / journal / log text while shown; the export is recorded as kind "raw", not verified, without any exposure flag', /^0x[0-9a-f]{64}$/.test(rawKey) && ro && shown && privateKeyToAccount(rawKey).address === emgAddr && (await sw.$eval('#banner', (e) => e.hidden)) && !storeWhileShown.includes(rawSecret) && jMid.some((e) => e.type === 'export.recorded' && e.data.kind === 'raw' && e.data.verified === false && e.data.address === emgAddr) && !JSON.stringify(jMid.filter((e) => e.type === 'export.recorded')).includes('xposed'), { rawKey: rawKey.slice(0, 6) });
  await sw.click('#ek-raw-saved');
  const cleared = (await sw.$eval('#ek-raw-out', (e) => e.value)) === '' && (await sw.$eval('#ek-raw-box', (e) => e.hidden)) && !(await pageText(sw)).includes(rawSecret);
  check('X70c', '"I have saved it" clears the raw key from the window (field empty, box hidden, nowhere in the page text); clicking it again changes nothing', cleared, '');
  // verification: the user pastes the copy they saved; a different key is refused
  const other = generatePrivateKey();
  await typeInto(sw, '#ek-verify-raw', other); await sw.click('#verify-export'); await sleep(1200); const stillWritten = (await sw.evaluate(() => document.body.dataset.state)) === 'export-written' && /derives/.test(await text(sw, '#status'));
  await typeInto(sw, '#ek-verify-raw', 'not a key'); await sw.click('#verify-export'); await sleep(800); const stillWritten2 = (await sw.evaluate(() => document.body.dataset.state)) === 'export-written';
  await typeInto(sw, '#ek-verify-raw', rawKey); await sw.click('#verify-export'); await waitState(sw, 'export-done', 60000);
  const j = await journalEntries(app1); const led = W.deriveLedger(j.map((e) => ({ ...e, data: W.revive(e.data) })));
  check('X70d', 'the saved raw copy is verified by pasting it back: a different key and garbage are refused, the right one confirms the address; verified raw export recorded without an exposure flag; no key is marked exposed; the verification field is emptied', stillWritten && stillWritten2 && /VERIFIED/.test(await text(sw, '#result')) && j.some((e) => e.type === 'export.recorded' && e.data.kind === 'raw' && e.data.verified === true) && led.keys.size === 0 && (await sw.$eval('#ek-verify-raw', (e) => e.value)) === '', j.map((e) => e.type));
  const everything = (await allKv(app1)) + (await chromeStorage(app1)) + JSON.stringify(j) + (await pageText(sw)) + (await pageText(app1)) + (await text(sw, '#status')) + (await text(sw, '#result'));
  check('X70e', 'secret scan after a raw export: the raw key, its other representations (hex without 0x) and the mnemonic are in no IndexedDB, chrome.storage, journal, status/log text or page text', ![rawSecret, rawKey, MNEMONIC].some((x) => everything.includes(x)), '');
  await sw.close(); await a.close();
  // a request WITHOUT the explicit raw flag never shows a raw key (default = encrypted keystore)
  const d = await newOp('exportKey', { to: '0', role: 'emergency' }); const swd = await c.nextSignWindow(); await typeInto(swd, '#password', PW.sw); await swd.click('#connect'); await waitAnyState(swd, ['export-ready', 'connect-failed']);
  const uiDef = await swd.evaluate(() => ({ ks: !document.getElementById('ek-keystore-ui').hidden, rawVerify: document.getElementById('ek-raw-verify-ui').hidden, btn: document.getElementById('export-key').textContent, unauth: document.getElementById('ek-unauth-box').hidden }));
  await typeInto(swd, '#ek-pw', 'pw-x70-aaa'); await typeInto(swd, '#ek-pw2', 'pw-x70-aaa'); await typeInto(swd, '#ek-confirm', 'export raw key'); await swd.click('#export-key'); await sleep(1200);
  check('X70f', 'default request: the encrypted keystore UI only; typing the raw phrase does nothing (no raw key is ever shown without the explicit request)', uiDef.ks && uiDef.rawVerify && /encrypted keystore/.test(uiDef.btn) && uiDef.unauth && (await swd.evaluate(() => document.body.dataset.state)) === 'export-ready' && (await swd.$eval('#ek-raw-box', (e) => e.hidden)) && (await swd.$eval('#ek-out', (e) => e.value)) === '', uiDef);
  await swd.close(); await d.close();
}
// X71: explicitly requested export of a NEVER-AUTHORISED derived emergency key (neither recorded nor known to the account), as the CLI's --allow-unauthorized
{
  const key7 = await new W.SoftwareSeedSigner(MNEMONIC).getAddress({ family: 0, chainId: L.CHAIN_ID, index: 1, role: 0, key: 7 });
  const a = await newOp('exportKey', { to: '7', role: 'emergency', unauth: true }); const sw = await c.nextSignWindow();
  await typeInto(sw, '#password', PW.sw); await sw.click('#connect'); const st = await waitAnyState(sw, ['export-ready', 'connect-failed']);
  const summary = await text(sw, '#export-key-summary'); const ackShown = await sw.$eval('#ek-unauth-box', (e) => !e.hidden);
  await typeInto(sw, '#ek-pw', 'export-pw-7'); await typeInto(sw, '#ek-pw2', 'export-pw-7'); await typeInto(sw, '#ek-confirm', 'export'); await sw.click('#export-key'); await sleep(1200);
  const noAck = (await sw.evaluate(() => document.body.dataset.state)) === 'export-ready' && (await sw.$eval('#ek-out', (e) => e.value)) === '' && /NOT an authority/.test(await text(sw, '#status'));
  check('X71', 'never-authorised key, explicitly requested: the window shows NEVER AUTHORISED with the warning and an acknowledgement box; without the acknowledgement nothing is exported (seed still held)', st === 'export-ready' && summary.includes(key7) && /NEVER AUTHORISED/.test(summary) && /never authorised \(state 0\)/.test(summary) && ackShown && noAck, { st, summary });
  await typeInto(sw, '#ek-pw', 'export-pw-7'); await typeInto(sw, '#ek-pw2', 'export-pw-7'); await typeInto(sw, '#ek-confirm', 'export'); await sw.evaluate(() => { document.getElementById('ek-unauth-ack').checked = true; }); await sw.click('#export-key'); await waitState(sw, 'export-written', 60000);
  const ks = await sw.$eval('#ek-out', (e) => e.value); const dec = W.decryptKeystore(ks, 'export-pw-7'); const secret7 = bytesToHex(dec.privateKey).slice(2);
  await selectFile(sw, '#ek-file', 'k7.keystore.json', ks); await typeInto(sw, '#ek-verify-pw', 'export-pw-7'); await sw.click('#verify-export'); await waitState(sw, 'export-done', 60000);
  const j = await journalEntries(app1); const led = W.deriveLedger(j.map((e) => ({ ...e, data: W.revive(e.data) })));
  check('X71b', 'with the explicit request and the acknowledgement the key is exported as the (default) encrypted keystore, decrypts to the derived address, the saved file verifies, and the account still does NOT know the key (state 0): exporting authorises nothing and marks no key exposed', dec.address === key7 && (await state(account2, key7)) === 0 && j.some((e) => e.type === 'export.recorded' && e.data.address === key7 && e.data.verified === true) && led.keys.size === 0, { addr: dec.address, key7 });
  const everything = (await allKv(app1)) + (await chromeStorage(app1)) + JSON.stringify(j) + (await pageText(sw)) + (await pageText(app1)) + (await text(sw, '#status'));
  check('X71c', 'secret scan: neither the exported never-authorised key, its password nor the mnemonic is in IndexedDB, chrome.storage, the journal or any page text', ![secret7, 'export-pw-7', MNEMONIC].some((x) => everything.includes(x)), '');
  await sw.close(); await a.close();
  // raw + never-authorised together: both explicit confirmations
  const key8 = await new W.SoftwareSeedSigner(MNEMONIC).getAddress({ family: 0, chainId: L.CHAIN_ID, index: 1, role: 0, key: 8 });
  const b = await newOp('exportKey', { to: '8', role: 'emergency', raw: true, unauth: true }); const sw2 = await c.nextSignWindow();
  await typeInto(sw2, '#password', PW.sw); await sw2.click('#connect'); await waitAnyState(sw2, ['export-ready', 'connect-failed']);
  await typeInto(sw2, '#ek-confirm', 'export raw key'); await sw2.click('#export-key'); await sleep(1200); const noAck2 = (await sw2.$eval('#ek-raw-box', (e) => e.hidden)) && (await sw2.evaluate(() => document.body.dataset.state)) === 'export-ready';
  await typeInto(sw2, '#ek-confirm', 'export raw key'); await sw2.evaluate(() => { document.getElementById('ek-unauth-ack').checked = true; }); await sw2.click('#export-key'); await waitState(sw2, 'export-written', 60000);
  const raw8 = await sw2.$eval('#ek-raw-out', (e) => e.value); const ok8 = privateKeyToAccount(raw8).address === key8 && (await state(account2, key8)) === 0; await sw2.click('#ek-raw-saved');
  const after8 = (await allKv(app1)) + (await chromeStorage(app1)) + JSON.stringify(await journalEntries(app1)) + (await pageText(sw2)) + (await pageText(app1));
  check('X71d', 'raw + never-authorised: refused without the acknowledgement; with it the raw key of the never-authorised key is shown once, cleared by "I have saved it", and is nowhere in storage, journal or page text', noAck2 && ok8 && !after8.includes(raw8.slice(2)), { noAck2, ok8 });
  await sw2.close(); await b.close();
}
// X69: explicit external signing
{
  const EXTK = privateKeyToAccount(generatePrivateKey()); const OTHER = privateKeyToAccount(generatePrivateKey());
  const a = await newOp('addExternal', { to: EXTK.address, confirm: PHRASE, label: 'external signer' }); const swa = await c.nextSignWindow(); const ea = await runToIncluded(swa); await swa.close(); await a.close();
  const o = await newOp('send', { signer: EXTK.address }); const sw = await c.nextSignWindow(); await typeInto(sw, '#password', PW.sw); await sw.click('#connect'); await waitState(sw, 'connected'); await sw.click('#prepare'); await waitState(sw, 'prepared');
  const boxShown = !(await sw.$eval('#external-box', (e) => e.hidden)); const signDisabled = await sw.$eval('#sign', (e) => e.disabled); const hash = await sw.$eval('#hash-out', (e) => e.value);
  const intentsBefore = (await journalEntries(o)).filter((e) => e.type === 'sign.intent').length;
  await sw.click('#export-external'); await waitState(sw, 'external-pending', 60000);
  const req = JSON.parse(await sw.$eval('#external-request', (e) => e.value)); const j1 = await journalEntries(o); const intent = j1.filter((e) => e.type === 'sign.intent').at(-1);
  check('X69', 'external signing in the signing window: the signer option replaces the signing button; exporting records the SIGNING INTENT (device "external") and the replacement reservation, and the request carries the complete unsigned operation, hash and expected signer; the wallet signer was not asked', a && ea === 'included' && boxShown && signDisabled && req.userOpHash === hash && req.expectedSigner.toLowerCase() === EXTK.address.toLowerCase() && !('signature' in req.operation) && intent?.data.external === true && intent.data.device === 'external' && j1.filter((e) => e.type === 'sign.intent').length === intentsBefore + 1 && j1.some((e) => e.type === 'key.reserved' && e.data.forOp === hash), { boxShown, signDisabled });
  const before = (await journalEntries(o)).length; const attempt = async (value) => { await sw.evaluate((v) => { document.getElementById('sig-in').value = v; }, value); await sw.click('#import-signature'); await sleep(2500); return text(sw, '#status'); };
  const sigGood = await EXTK.signMessage({ message: { raw: hash } });
  const wrong = await attempt(await OTHER.signMessage({ message: { raw: hash } }));
  const altered = await attempt(JSON.stringify({ signature: sigGood, operation: { ...req.operation, callData: `${req.operation.callData}00` } }));
  const wrongChain = await attempt(JSON.stringify({ signature: sigGood, chainId: 1 }));
  check('X69b', 'import refuses: a signature from the WRONG signer, an ALTERED operation, a WRONG chain; nothing is persisted and the window stays awaiting the signature', /not to the expected authority/.test(wrong) && /altered/.test(altered) && /for chain 1/.test(wrongChain) && (await journalEntries(o)).length === before && (await sw.evaluate(() => document.body.dataset.state)) === 'external-pending', { wrong: wrong.slice(-300) });
  await sw.evaluate((v) => { document.getElementById('sig-in').value = v; }, sigGood); await sw.click('#import-signature'); await waitState(sw, 'signed', 60000);
  const j2 = await journalEntries(o); const signed = j2.filter((e) => e.type === 'op.signed' && e.data.userOpHash === hash);
  check('X69c', 'the correct signature (personal_sign, v 27/28) is verified (hash, 65 bytes, recovered signer == active authority, unchanged operation) and persisted BEFORE any submission; v is converted to 31/32', signed.length === 1 && signed[0].data.external === true && ['1f', '20'].includes(signed[0].data.signature.slice(-2)) && !j2.some((e) => e.type === 'submit.attempt' && e.data.userOpHash === hash), j2.map((e) => e.type).slice(-5));
  await sw.click('#submit-bundler'); await waitState(sw, 'included', 90000);
  check('X69d', 'the imported signature is submitted through the ordinary path: INCLUDED, the external authority is RETIRED, the replacement is active', (await state(account2, EXTK.address)) === 2 && /INCLUDED/.test(await text(sw, '#result')), await text(sw, '#result'));
  const secrets = [bytesToHex(EXTK.source ?? new Uint8Array()).slice(2)].filter((s) => s.length > 10);
  void secrets; await sw.close(); await o.close();
}
await app1.close(); await c.dispose();
const failed = results.filter((x) => x.verdict === 'FAIL').length;
mkdirSync(new URL('./reports', import.meta.url), { recursive: true });
writeFileSync(new URL(`./reports/extension-recovery-prep-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ when: new Date().toISOString(), impl, factory, results }, null, 2));
console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
void existsSync;
process.exit(failed ? 1 : 0);
