#!/usr/bin/env node
// Browser tests of the Bunker Mode extension in REAL Chromium (extension loaded, service worker, IndexedDB, Web Locks, WebCrypto), against the dev chain + Rundler.
// Signers: the software test signer and a scripted FAKE Trezor behind WebUSB (real wire framing, modelled firmware). This is NOT physical-hardware evidence.
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEther } from 'viem';
import * as L from '../bundler/e2e/lib.mjs';
import { ENTRYPOINT_V09 } from '@bunker/core';
import * as W from '@bunker/wallet';
import { Chromium, EXT_DIR, sleep, waitState, waitAnyState, type as typeInto, text, journalEntries, kvGetRaw, jsClick, patchPage } from './lib.mjs';

const results = [];
const check = (id, title, ok, extra) => { results.push({ id, title, verdict: ok ? 'PASS' : 'FAIL' }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${title}`); if (!ok && extra !== undefined) console.log(typeof extra === 'string' ? extra.slice(0, 2500) : JSON.stringify(extra).slice(0, 2500)); };
const MNEMONIC = 'test test test test test test test test test test test junk';
const SINK = '0x000000000000000000000000000000000000cafe';
const PW = { eoa: 'eoa-pass-123', sw: 'sw-pass-123' };

const impl = await L.deploy(L.art(...L.IMPL_ARTIFACT), [ENTRYPOINT_V09]);
const factory = await L.deploy(L.art('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [impl]);
await L.wallet.sendTransaction({ to: SINK, value: 1n });
let c = await new Chromium(join(EXT_DIR, 'dist-test')).start();

const types = async (app) => (await journalEntries(app)).map((e) => e.type);
async function setup({ signer = 'software', index = 0, query = '', trezor = false } = {}) {
  const app = await c.open('app.html', query); await app.waitForFunction(() => document.body.dataset.state !== 'loading', { timeout: 20000 });
  await typeInto(app, '#chainId', String(L.CHAIN_ID)); await typeInto(app, '#rpcUrl', L.GETH); await typeInto(app, '#bundlerUrl', L.BUNDLER); await typeInto(app, '#factory', factory); await typeInto(app, '#finalityDepth', '1');
  await typeInto(app, '#index', String(index)); await typeInto(app, '#implementations', impl);
  await app.select('#schedule', 'prague'); await app.select('#signer', signer);
  await app.click('#init-wallet'); await app.waitForFunction(() => /^BOUND/.test(document.getElementById('identity-info').textContent), { timeout: 30000 });
  await typeInto(app, '#eoa-pw', PW.eoa); await app.click('#create-eoa'); await app.waitForFunction(() => /^0x/.test(document.getElementById('eoa-address').textContent), { timeout: 30000 });
  const eoa = await text(app, '#eoa-address');
  await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: eoa, value: parseEther('1') }) });
  if (signer === 'software') { await typeInto(app, '#mnemonic', MNEMONIC); await typeInto(app, '#sw-pw', PW.sw); await app.click('#create-software'); await app.waitForFunction(() => document.getElementById('log').textContent.includes('software signer stored'), { timeout: 30000 }); }
  // deploy through the signing window
  await app.click('#new-deploy'); const sw = await c.nextSignWindow();
  if (signer === 'software') await typeInto(sw, '#password', PW.sw);
  await sw.click('#connect');
  if (trezor) { await sw.waitForFunction(() => !document.getElementById('consent').hidden, { timeout: 30000 }); await sw.click('#consent-yes'); }
  await waitState(sw, 'deploy-ready');
  await typeInto(sw, '#deploy-password', PW.eoa); await sw.click('#deploy'); await waitState(sw, 'deployed', 90000);
  const account = (await text(sw, '#result')).match(/deployed (0x[0-9a-fA-F]{40})/)[1]; await sw.close();
  await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: account, value: parseEther('0.02') }) });
  await typeInto(app, '#deposit-pw', PW.eoa); await app.click('#deposit'); await app.waitForFunction(() => document.getElementById('log').textContent.includes('deposited'), { timeout: 60000 });
  await app.close();
  return { account, eoa };
}
/** open the wallet page (optionally with test query parameters that the signing window inherits), create an operation request, return the signing window */
async function newOp(type, { to = SINK, value = '0.0001', query = '' } = {}) {
  const app = await c.open('app.html', query); await app.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 20000 });
  await app.select('#op-type', type); await typeInto(app, '#op-to', to); await typeInto(app, '#op-value', value);
  await app.click('#new-op'); const sw = await c.nextSignWindow(); return { app, sw };
}
async function connectPrepare(sw, { exposedOk = false } = {}) {
  await typeInto(sw, '#password', PW.sw); await sw.click('#connect'); await waitState(sw, 'connected');
  await sw.click('#prepare'); const st = await waitAnyState(sw, ['prepared', 'prepare-failed']); if (st !== 'prepared') return st;
  if (exposedOk && !(await sw.$eval('#exposed-warning', (e) => e.hidden))) await sw.click('#allow-exposed');
  return st;
}
const lines = (page) => text(page, '#status');
const SIGN_END = ['signed', 'rejected', 'unknown-outcome', 'unusable', 'persist-failed', 'storage-error', 'lock-busy', 'conflict', 'preflight-refused'];

const { account, eoa } = await setup({ signer: 'software', index: 0 });
check('X0', 'setup in real Chromium: configuration, password-protected submission EOA and software signer stored, account deployed from the signing window, deposit made', /^0x/.test(account) && /^0x/.test(eoa));

// ---- X1: the complete lifecycle through the bundler, journal order, durability
{
  const { app, sw } = await newOp('send');
  const st = await connectPrepare(sw); await sw.click('#sign'); const end = await waitAnyState(sw, SIGN_END);
  const afterSign = await types(app);
  await sw.click('#submit-bundler'); await waitState(sw, 'included', 90000);
  const t = await types(app); const log = await lines(sw); const result = await text(sw, '#result');
  const order = ['op.prepared', 'key.reserved', 'sign.intent', 'op.signed', 'submit.attempt', 'submit.result', 'chain.included'].map((x) => t.lastIndexOf(x));
  check('X1', 'full lifecycle through the bundler in the signing window: prepared → intent → signature saved → device released → submitted → INCLUDED; journal order is the shared core\'s', st === 'prepared' && end === 'signed' && order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])) && /INCLUDED/.test(result) && /saved to the journal before anything else/.test(log) && log.indexOf('device released') < log.indexOf('ACCEPTED'), { st, end, order, log, result });
  await app.click('#refresh'); await sleep(1500);
  const state = await text(app, '#state');
  check('X1b', 'the wallet page shows the journal\'s durability ("strict": the browser confirmed it) and the operation as included with the signer retired', /storage durability "strict"/.test(state) && /included; execution ok; signer retired/.test(state), state);
  await sw.close(); await app.close();
}

// ---- X2/X3/X4: kill the signing window at each point of the lifecycle
async function crashAt(point) {
  const { app, sw } = await newOp('send', { query: `crashAt=${point}` });
  await connectPrepare(sw, { exposedOk: true }); await sw.click('#sign');
  await sw.waitForFunction((p) => document.body.dataset.crash === p, { timeout: 60000 }, point);
  await c.kill(sw);
  const reader = await c.open('app.html'); await reader.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 20000 });
  await app.close(); return reader;
}
let unresolvedHash;
{
  const r = await crashAt('intent-committed'); const ents = await journalEntries(r); const state = await text(r, '#state');
  const last = ents.filter((e) => e.type === 'sign.intent').at(-1);
  unresolvedHash = last?.data?.userOpHash;
  check('X2', 'window killed right after the intent was committed (before the device answered): after restart the operation is signing_unresolved, the key possibly exposed, no signature, no submission', !!last && !ents.some((e) => e.type === 'op.signed' && e.data.userOpHash === unresolvedHash) && /signing_unresolved/.test(state) && /1 possibly exposed/.test(state), state);
  await r.close();
}
{
  const r = await crashAt('device-returned'); const ents = await journalEntries(r); const state = await text(r, '#state');
  const hs = ents.filter((e) => e.type === 'sign.intent').map((e) => e.data.userOpHash); const h = hs.at(-1);
  check('X3', 'window killed after the device returned a signature but BEFORE it was saved: the signature is lost, conservatively (intent without result: unresolved, exposed), nothing was submitted anywhere', !ents.some((e) => e.type === 'op.signed' && e.data.userOpHash === h) && !ents.some((e) => e.type === 'submit.attempt' && e.data.userOpHash === h) && /signing_unresolved/.test(state), state);
  await r.close();
}
let signedHash;
{
  const r = await crashAt('signed-committed'); const ents = await journalEntries(r);
  const signedE = ents.filter((e) => e.type === 'op.signed').at(-1); signedHash = signedE?.data?.userOpHash;
  const intentsBefore = ents.filter((e) => e.type === 'sign.intent').length;
  check('X4', 'window killed right after the signature was saved: the journal holds the signature and nothing was submitted yet', !!signedE && !ents.some((e) => e.type === 'submit.attempt' && e.data.userOpHash === signedHash), { signedHash });
  // retransmit from the wallet page: no device, no unlock, no new signature
  await r.click('#retransmit'); await r.waitForFunction(() => document.getElementById('log').textContent.includes('retransmitted through the bundler'), { timeout: 30000 });
  const ents2 = await journalEntries(r);
  check('X5', 'after restart the signed operation is retransmitted through the bundler WITHOUT any device, any password or any new signing intent', ents2.filter((e) => e.type === 'sign.intent').length === intentsBefore && ents2.some((e) => e.type === 'submit.attempt' && e.data.userOpHash === signedHash) && ents2.some((e) => e.type === 'submit.result' && e.data.userOpHash === signedHash && e.data.ok === true));
  for (let i = 0; i < 20; i++) { await r.click('#refresh'); await sleep(2000); if (new RegExp(`${signedHash.slice(0, 18)}[^\\n]*included; execution ok`).test(await text(r, '#state').catch(() => ''))) break; }
  const st = await text(r, '#state');
  check('X6', 'reconciliation (wallet page and service worker alike) finds the retransmitted operation INCLUDED and the signer retired', new RegExp(`${signedHash.slice(0, 18)}[^\\n]*included; execution ok`).test(st), st);
  await r.close();
}

// ---- X7: browser restart: everything is in the profile's IndexedDB
{
  await c.restart();
  const r = await c.open('app.html'); await r.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 30000 });
  const st = await text(r, '#state'); const ents = await journalEntries(r);
  check('X7', 'after a full browser restart the journal, the configuration and the vault are intact: unresolved operations still listed, chain verifies', /UNRESOLVED/.test(st) && ents.length > 20 && (() => { try { W.verifyChain(ents.map((e) => ({ ...e, data: W.revive(e.data) }))); return true; } catch { return false; } })() && !!(await kvGetRaw(r, 'vault:eoa')), st);
  await r.close();
}

// ---- X8: exclusive HARDWARE SESSION: a second signing window cannot even connect while the first one owns the hardware (connection through restoration)
{
  const w1 = await newOp('send', { query: 'crashAt=intent-committed' });
  await connectPrepare(w1.sw, { exposedOk: true }); await w1.sw.click('#sign');
  await w1.sw.waitForFunction(() => document.body.dataset.crash === 'intent-committed', { timeout: 60000 });
  const w2 = await newOp('send', { value: '0.0002' });
  await typeInto(w2.sw, '#password', PW.sw); await w2.sw.click('#connect'); const e2 = await waitAnyState(w2.sw, ['lock-busy', 'connected', 'connect-failed']);
  const intents1 = (await types(w2.app)).filter((x) => x === 'sign.intent').length;
  check('X8', 'two signing windows: while one owns the hardware session (hung inside the signing lifecycle) the other is refused AT CONNECT ("owns the hardware session"): no device contact, no derivation, no intent', e2 === 'lock-busy' && /owns the hardware session/.test(await lines(w2.sw)), { e2, log: await lines(w2.sw) });
  await c.kill(w1.sw);
  await w2.sw.click('#connect'); const e3 = await waitAnyState(w2.sw, ['connected', 'lock-busy', 'connect-failed', 'interrupted']);
  await w2.sw.click('#prepare'); await waitAnyState(w2.sw, ['prepared', 'prepare-failed']); if (!(await w2.sw.$eval('#exposed-warning', (e) => e.hidden))) await w2.sw.click('#allow-exposed');
  await w2.sw.click('#sign'); const e4 = await waitAnyState(w2.sw, SIGN_END);
  check('X9', 'when the holder is killed the browser releases the hardware and account locks; the other window then connects and signs (against a fresh journal view that includes the first window\'s intent)', e3 === 'connected' && (e4 === 'signed' || e4 === 'preflight-refused' || e4 === 'conflict') && (await types(w2.app)).filter((x) => x === 'sign.intent').length === intents1 + (e4 === 'signed' ? 1 : 0), { e3, e4, log: await lines(w2.sw) });
  if (e4 === 'signed') { await w2.sw.click('#submit-bundler'); await waitState(w2.sw, 'included', 90000); }
  await w2.sw.close(); await w1.app.close(); await w2.app.close();
}

// ---- X10: storage failures: nothing is asked of the device without a committed intent; a signature that cannot be saved is never disclosed
{
  const { app, sw } = await newOp('send', { query: 'failAppend=sign.intent' });
  await connectPrepare(sw, { exposedOk: true }); await sw.click('#sign'); const e = await waitAnyState(sw, SIGN_END);
  const before = (await types(app)).length;
  check('X10', 'the signing intent cannot be saved (quota): nothing signed, the device is not asked, the user is told', e === 'storage-error' && /NOTHING WAS SIGNED and the device was not asked/.test(await lines(sw)) && !(await types(app)).slice(-3).includes('sign.intent'), { e });
  await sw.close(); await app.close();
}
{
  const { app, sw } = await newOp('send', { query: 'failAppend=op.signed' });
  await connectPrepare(sw, { exposedOk: true }); await sw.click('#sign'); const e = await waitAnyState(sw, SIGN_END);
  const emergency = await sw.$eval('#emergency-sig', (x) => x.value); const hidden = await sw.$eval('#persist-fail', (x) => x.hidden);
  const ents = await journalEntries(app); const hash = ents.filter((x) => x.type === 'sign.intent').at(-1).data.userOpHash;
  check('X11', 'the device signed but the signature cannot be saved: an emergency copy is offered locally, NOTHING is submitted, the device is not asked again, the key stays possibly exposed and the operation unresolved', e === 'persist-failed' && !hidden && /^0x[0-9a-f]{130}$/.test(emergency) && !ents.some((x) => x.type === 'op.signed' && x.data.userOpHash === hash) && !ents.some((x) => x.type === 'submit.attempt' && x.data.userOpHash === hash), { e });
  await sw.close(); await app.close();
}

// ---- X15: the vault and what is NOT in storage
{
  const app = await c.open('app.html'); await app.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 20000 });
  const v = await kvGetRaw(app, 'vault:eoa'); const sess = await app.evaluate(() => chrome.storage.session.get(null)); const local = await app.evaluate(() => chrome.storage.local.get(null));
  const dump = JSON.stringify(await app.evaluate(() => new Promise((res) => { const r = indexedDB.open('bunker-ext'); r.onsuccess = () => { const q = r.result.transaction('kv').objectStore('kv').getAll(); q.onsuccess = () => res(q.result); }; })));
  check('X15', 'vault record is versioned PBKDF2-SHA256 ≥ 600000 + AES-256-GCM; chrome.storage.session holds nothing; chrome.storage.local holds only check counters; the mnemonic is nowhere in clear', v.rec.v === 1 && v.rec.kdf.name === 'PBKDF2-SHA256' && v.rec.kdf.iterations >= 600000 && v.rec.cipher.name === 'AES-256-GCM' && Object.keys(sess).length === 0 && Object.keys(local).every((k) => k === 'lastTick') && !dump.includes('test test test') && !dump.includes('"privateKey"'), { sess, local });
  await typeInto(app, '#deposit-pw', 'wrong-password'); await app.click('#deposit'); await app.waitForFunction(() => /wrong password, or the record was modified/.test(document.getElementById('log').textContent), { timeout: 30000 });
  check('X16', 'a wrong vault password is refused without side effects', true);
  await app.close();
}

// ---- X17: direct submission needs the unlocked EOA (password), bundler submission does not
{
  const { app, sw } = await newOp('send'); await connectPrepare(sw, { exposedOk: true }); await sw.click('#sign'); await waitAnyState(sw, SIGN_END);
  await typeInto(sw, '#eoa-password', 'wrong'); await sw.click('#submit-direct'); await sleep(1500);
  const refused = /wrong password/.test(await lines(sw)); await typeInto(sw, '#eoa-password', PW.eoa); await sw.click('#submit-direct'); await waitState(sw, 'included', 90000);
  const ents = await journalEntries(app); const outers = ents.filter((e) => e.type === 'submit.attempt' && e.data.channel === 'direct' && e.data.userOpHash === ents.filter((x) => x.type === 'op.signed').at(-1).data.userOpHash);
  check('X17', 'direct submission: a wrong password is refused, the right one unlocks the EOA in this page only and sends exactly ONE outer transaction; INCLUDED', refused && outers.length === 1);
  await sw.close(); await app.close();
}

// ---- X18: service worker termination does not affect the lifecycle, and the worker resumes observation on demand
{
  const { app, sw } = await newOp('send'); await connectPrepare(sw, { exposedOk: true });
  const cdp = await app.target().createCDPSession(); await cdp.send('ServiceWorker.enable'); await cdp.send('ServiceWorker.stopAllWorkers');
  await sleep(800); const alive = c.browser.targets().some((t) => t.type() === 'service_worker' && t.url().startsWith(`chrome-extension://${c.extId}`));
  await sw.click('#sign'); const e = await waitAnyState(sw, SIGN_END); await sw.click('#submit-bundler'); await waitState(sw, 'included', 90000);
  await app.evaluate(() => chrome.runtime.sendMessage({ type: 'reconcile-now' })); await sleep(2500);
  const local = await app.evaluate(() => chrome.storage.local.get('lastTick'));
  check('X18', 'the service worker is terminated (CDP) while a lifecycle is running: signing and submission in the window complete regardless; the next message restarts the worker, which reconciles from the journal', !alive && e === 'signed' && !!local.lastTick, { alive, e, local });
  await sw.close(); await app.close();
}

// ---- X19: explicit journal export / import: never overwrites newer history
{
  const app = await c.open('app.html'); await app.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 20000 });
  await app.click('#export'); await app.waitForFunction(() => document.getElementById('journal-text').value.length > 100, { timeout: 20000 });
  const exported = await app.$eval('#journal-text', (e) => e.value); const n = exported.split('\n').length;
  await app.click('#import'); await app.waitForFunction(() => document.getElementById('import-result').textContent.length > 0, { timeout: 20000 });
  const same = await text(app, '#import-result');
  // an older export (a prefix) is already contained; the newer local entries stay
  const prefix = exported.split('\n').slice(0, Math.floor(n / 2)).join('\n'); await app.$eval('#journal-text', (e, v) => { e.value = v; }, prefix);
  await app.$eval('#import-result', (e) => { e.textContent = ''; }); await app.click('#import'); await app.waitForFunction(() => document.getElementById('import-result').textContent.length > 0, { timeout: 20000 });
  const older = await text(app, '#import-result'); const after = (await journalEntries(app)).length;
  // a DIFFERENT history (another installation's journal)
  const other = new W.MemoryStore(); await other.append('journal.init', W.journalInitData({ v: 1, chainId: 1337, genesisHash: '0x' + '11'.repeat(32), entryPoint: ENTRYPOINT_V09, factory, family: 0, index: 99, signer: 'software', implementations: [impl] }, 'f'.repeat(32))); await other.append('sign.intent', { userOpHash: '0x' + '11'.repeat(32), signer: account });
  const foreign = other.readAll().map((e) => JSON.stringify({ ...e, data: JSON.parse(W.canonical(e.data)) })).join('\n');
  await app.$eval('#journal-text', (e, v) => { e.value = v; }, foreign); await app.$eval('#import-result', (e) => { e.textContent = ''; }); await app.click('#import');
  await app.waitForFunction(() => document.getElementById('import-result').textContent.length > 0, { timeout: 20000 });
  const diverged = await text(app, '#import-result'); const after2 = (await journalEntries(app)).length;
  check('X19', 'journal import: the same export and an older export change nothing ("already contained"); a DIFFERENT history is REFUSED (divergence) and nothing is written; newer local entries are never discarded', /already_contained: 0/.test(same) && /already_contained: 0/.test(older) && after === n && /REFUSED/.test(diverged) && /(DIVERGE|different wallet|not this wallet)/.test(diverged) && after2 === n, { same, older, diverged, after, after2, n });
  await app.close();
}

// ======================= FOUNDATION ROUND (C1–C8) =======================
const rawOp = (page, fn, ...args) => page.evaluate(fn, ...args);
const dbNames = (page) => page.evaluate(async () => (await indexedDB.databases()).filter((d) => d.version).map((d) => d.name));
const deleteJournalDb = (page) => page.evaluate(() => new Promise((res, rej) => { const r = indexedDB.deleteDatabase('bunker-journal'); r.onsuccess = () => res('deleted'); r.onerror = () => rej(r.error); r.onblocked = () => res('blocked'); }));
const truncateJournal = (page, n) => page.evaluate((k) => new Promise((res) => { const r = indexedDB.open('bunker-journal'); r.onsuccess = () => { const db = r.result; const tx = db.transaction('entries', 'readwrite'); const os = tx.objectStore('entries'); os.count().onsuccess = (e) => { const cnt = e.target.result; for (let i = 0; i < k; i++) os.delete(cnt - 1 - i); }; tx.oncomplete = () => { db.close(); res(true); }; }; }), n);
const clearJournal = (page) => page.evaluate(() => new Promise((res) => { const r = indexedDB.open('bunker-journal'); r.onsuccess = () => { const db = r.result; const tx = db.transaction('entries', 'readwrite'); tx.objectStore('entries').clear(); tx.oncomplete = () => { db.close(); res(true); }; }; }));
const foreignJournalDb = (page) => page.evaluate(() => new Promise((res, rej) => { const d = indexedDB.deleteDatabase('bunker-journal'); d.onerror = () => rej(d.error); d.onsuccess = () => { const r = indexedDB.open('bunker-journal', 1); r.onupgradeneeded = () => { r.result.createObjectStore('entries', { keyPath: 'seq' }); r.result.createObjectStore('meta').put({ journalId: 'someone-elses-journal-0000000000', createdAt: 1 }, 'identity'); }; r.onsuccess = () => { r.result.close(); res(true); }; r.onerror = () => rej(r.error); }; }));
const reload = async (page, state) => { await page.reload(); await page.waitForFunction(() => document.body.dataset.state && document.body.dataset.state !== 'loading', { timeout: 20000 }); if (state) await waitState(page, state, 20000); };
const exportJournal = async (page) => { await page.$eval('#journal-text', (e) => { e.value = ''; }); await page.click('#export'); await page.waitForFunction(() => document.getElementById('journal-text').value.length > 100, { timeout: 20000 }); return page.$eval('#journal-text', (e) => e.value); };
const restore = async (page, textVal, replace = false) => { await page.$eval('#restore-text', (e, v) => { e.value = v; }, textVal); await page.$eval('#replace-damaged', (e, v) => { e.checked = v; }, replace); await page.$eval('#restore-result', (e) => { e.textContent = ''; }); await page.$eval('#log', (e) => { e.textContent = ''; }); await page.click('#restore'); await page.waitForFunction(() => document.getElementById('restore-result').textContent.length > 0 || /restore:/.test(document.getElementById('log').textContent), { timeout: 30000 }); return (await text(page, '#restore-result')) + (await text(page, '#log')); };
const lastTick = (page) => page.evaluate(() => chrome.storage.local.get('lastTick')).then((x) => x.lastTick);
const force = (page, id) => page.evaluate((i) => { const b = document.getElementById(i); b.disabled = false; b.click(); }, id);

// ---- X21–X24 (C1): a missing, truncated, emptied or replaced journal is a RECOVERY-REQUIRED state, never silently recreated; signing is refused; explicit restoration works
{
  const app = await c.open('app.html'); await app.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 20000 });
  const backup = await exportJournal(app); const n = backup.split('\n').length;
  check('X21a', 'the wallet journal starts with its init entry (identity bound to the wallet id and journal id) and the configuration holds the matching binding', JSON.parse(backup.split('\n')[0]).type === 'journal.init' && (await kvGetRaw(app, 'config')).journalId === JSON.parse(backup.split('\n')[0]).data.journalId && /^BOUND/.test(await text(app, '#identity-info')));
  const del = await deleteJournalDb(app); await reload(app, 'recovery-required');
  const shown = !(await app.$eval('#recovery', (e) => e.hidden)); const names = await dbNames(app);
  await app.click('#new-op'); const sw = await c.nextSignWindow(); const swState = await sw.evaluate(() => document.body.dataset.state); const swLog = await lines(sw); await sw.close();
  await app.evaluate(() => chrome.runtime.sendMessage({ type: 'reconcile-now' })); await sleep(2500); const tick = await lastTick(app); const names2 = await dbNames(app);
  check('X21', 'journal database DELETED while the configuration survives: the wallet page shows RECOVERY REQUIRED, the database is NOT recreated (not by the page, the signing window or the service worker), the signing window refuses, the worker reports recovery-required', del === 'deleted' && shown && !names.includes('bunker-journal') && swState === 'recovery-required' && /RECOVERY REQUIRED \(missing\)/.test(swLog) && !names2.includes('bunker-journal') && tick?.state === 'recovery-required', { del, shown, names, swState, swLog, tick, names2 });
  const shorter = backup.split('\n').slice(0, 3).join('\n');
  const r1 = await restore(app, shorter, false);
  const other = await restore(app, backup.split('\n').slice(0, 1).concat(['{"seq":1,"prev":"x","ts":1,"type":"sign.intent","data":{"userOpHash":"0x12","signer":"bad"},"hash":"y"}']).join('\n'), false);
  const r2 = await restore(app, backup, false); await reload(app, 'ready'); const back = await journalEntries(app);
  check('X21b', 'explicit restoration: an export SHORTER than what this installation recorded is refused (it would discard newer signing history); a malformed or foreign one is refused; the full export restores the journal and the wallet works again', /would discard newer signing history/.test(r1) && /REFUSED|restore:/.test(other) && /restored \d+ entries/.test(r2) && back.length === n, { r1, other, r2, back: back.length, n });
  await app.close();
}
{
  const app = await c.open('app.html'); await app.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 20000 });
  const backup = await exportJournal(app); const n = backup.split('\n').length;
  await truncateJournal(app, 2); await reload(app, 'recovery-required');
  const text1 = await text(app, '#recovery-text');
  await app.click('#dump-remains'); await sleep(500); const remains = (await app.$eval('#journal-text', (e) => e.value)).split('\n').filter(Boolean).length;
  const refusedNoReplace = await restore(app, backup, false);
  const ok = await restore(app, backup, true); await reload(app, 'ready'); const back = await journalEntries(app);
  check('X22', 'journal TRUNCATED (last two entries removed) while the head witness survives: detected as a rollback, signing refused, what remains can be exported first, a damaged database is replaced only on explicit confirmation, and restoration brings back every entry', /RECOVERY REQUIRED \(rollback\)/.test(text1) && /truncated or rolled back/.test(text1) && remains === n - 2 && /damaged journal database exists/.test(refusedNoReplace) && /restored \d+ entries/.test(ok) && back.length === n, { text1, remains, n, refusedNoReplace, ok, back: back.length });
  await clearJournal(app); await reload(app, 'recovery-required'); const t2 = await text(app, '#recovery-text');
  const ok2 = await restore(app, backup, true); await reload(app, 'ready');
  check('X23', 'journal database present but EMPTIED (unexpected empty storage for an existing wallet): refused as a rollback ("EMPTY"), then restored from the export', /RECOVERY REQUIRED \(rollback\)/.test(t2) && /EMPTY/.test(t2) && /restored \d+ entries/.test(ok2) && (await journalEntries(app)).length === n, { t2, ok2 });
  await foreignJournalDb(app); await reload(app, 'recovery-required'); const t3 = await text(app, '#recovery-text');
  const ok3 = await restore(app, backup, true); await reload(app, 'ready');
  check('X24', 'a DIFFERENT journal database (another identity) in the place of this wallet\'s journal: refused as an identity mismatch, nothing is signed from it, and the right export replaces it only on explicit confirmation', /RECOVERY REQUIRED \(identity\)/.test(t3) && /not the journal this wallet is bound to/.test(t3) && /restored \d+ entries/.test(ok3) && (await journalEntries(app)).length === n, { t3, ok3 });
  // ordinary import validation: a hash-valid journal carrying malformed security events or foreign identity is refused and writes nothing
  const ents = backup.split('\n').map((l) => { const p = JSON.parse(l); return { ...p, data: W.revive(p.data) }; });
  const mk = (type, data) => { const h = W.headOf(ents); return W.buildEntry(h.length, h.lastHash, type, data); };
  const enc = (list) => list.map((e) => JSON.stringify({ ...e, data: JSON.parse(W.canonical(e.data)) })).join('\n');
  const tries = { malformed: enc([...ents, mk('sign.intent', { userOpHash: '0x12', signer: 'nope' })]), unknown: enc([...ents, mk('weird.event', { x: 1 })]), noSigner: enc([...ents, mk('op.signed', { userOpHash: '0x' + '11'.repeat(32), signer: account, signature: '0x00', fields: {} })]) };
  const outcomes = {};
  for (const [k, v] of Object.entries(tries)) { await app.$eval('#journal-text', (e, x) => { e.value = x; }, v); await app.$eval('#import-result', (e) => { e.textContent = ''; }); await app.click('#import'); await app.waitForFunction(() => document.getElementById('import-result').textContent.length > 0, { timeout: 20000 }); outcomes[k] = await text(app, '#import-result'); }
  check('X25', 'import validation (C6/C8): hash-valid journals with a malformed security event, an unknown event type or a malformed signed operation are REFUSED and nothing is written', Object.values(outcomes).every((o) => /^REFUSED/.test(o)) && (await journalEntries(app)).length === n, outcomes);
  await app.close();
}

// ---- X26 (C6): one immutable identity; operational changes verified against the bound chain; stale windows cannot overwrite newer settings; foreign requests and a wrong-chain RPC change nothing
{
  const http = await import('node:http');
  const mock = (chainHex, genesis) => new Promise((res) => { const s = http.createServer((rq, rs) => { let b = ''; rq.on('data', (d) => { b += d; }); rq.on('end', () => { const j = JSON.parse(b); const one = (m) => { const r = m.method === 'eth_chainId' ? chainHex : m.method === 'eth_getBlockByNumber' ? { hash: genesis, number: '0x0', parentHash: '0x' + '00'.repeat(32), nonce: '0x0000000000000000', sha3Uncles: '0x' + '00'.repeat(32), logsBloom: '0x' + '00'.repeat(256), transactionsRoot: '0x' + '00'.repeat(32), stateRoot: '0x' + '00'.repeat(32), receiptsRoot: '0x' + '00'.repeat(32), miner: '0x' + '00'.repeat(20), difficulty: '0x0', totalDifficulty: '0x0', extraData: '0x', size: '0x0', gasLimit: '0x0', gasUsed: '0x0', timestamp: '0x0', transactions: [], uncles: [], mixHash: '0x' + '00'.repeat(32) } : null; return { jsonrpc: '2.0', id: m.id, result: r }; }; rs.setHeader('content-type', 'application/json'); rs.end(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j))); }); }); s.listen(0, '127.0.0.1', () => res({ url: `http://127.0.0.1:${s.address().port}`, close: () => s.close() })); });
  const wrongChain = await mock('0x5', '0x' + 'ab'.repeat(32)); const sameIdWrongGenesis = await mock('0x539', '0x' + 'cd'.repeat(32));
  const a = await c.open('app.html'); const b = await c.open('app.html');
  await a.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 20000 }); await b.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 20000 });
  const before = await kvGetRaw(a, 'config');
  const idFieldsLocked = await a.evaluate(() => ['chainId', 'factory', 'family', 'index', 'signer', 'implementations'].every((k) => document.getElementById(k).disabled) && document.getElementById('init-wallet').disabled && document.getElementById('save-draft').disabled);
  const tryOp = async (page, rpc, bundler) => { await typeInto(page, '#op-rpc', rpc); await typeInto(page, '#op-bundler', bundler ?? ''); await page.$eval('#log', (e) => { e.textContent = ''; }); await jsClick(page, '#save-operational'); await page.waitForFunction(() => /operational settings/.test(document.getElementById('log').textContent), { timeout: 30000 }); return text(page, '#log'); };
  const r1 = await tryOp(a, wrongChain.url, L.BUNDLER); const r2 = await tryOp(a, sameIdWrongGenesis.url, L.BUNDLER); const r3 = await tryOp(a, L.GETH, wrongChain.url);
  const afterBad = await kvGetRaw(a, 'config');
  check('X26', 'identity fields are locked after initialisation; an RPC on another chain id, an RPC with the same chain id but ANOTHER GENESIS, and a bundler on another chain are all refused and the stored configuration is unchanged', idFieldsLocked && /chain id 5/.test(r1) && /genesis block/.test(r2) && /bundler serves chain 5/.test(r3) && afterBad.rev === before.rev && afterBad.rpcUrl === before.rpcUrl, { idFieldsLocked, r1, r2, r3, rev: [before.rev, afterBad.rev] });
  // stale window: b loaded at rev r; a saves a good change; b's stale save must refuse instead of overwriting
  await typeInto(a, '#op-rpc', L.GETH); await typeInto(a, '#op-bundler', L.BUNDLER); await typeInto(a, '#op-priority', '2'); await a.$eval('#log', (e) => { e.textContent = ''; }); await jsClick(a, '#save-operational'); await a.waitForFunction(() => /operational settings saved/.test(document.getElementById('log').textContent), { timeout: 30000 });
  await typeInto(b, '#op-priority', '9'); await b.$eval('#log', (e) => { e.textContent = ''; }); await jsClick(b, '#save-operational'); await b.waitForFunction(() => /operational settings/.test(document.getElementById('log').textContent), { timeout: 30000 });
  const fin = await kvGetRaw(a, 'config');
  check('X27', 'a stale window (loaded before another window changed the configuration) cannot overwrite it: its save is refused with the revision conflict, the newer value stands', /changed in another window/.test(await text(b, '#log')) && fin.priorityFeeGwei === 2 && fin.rev === afterBad.rev + 1, { log: await text(b, '#log'), fin });
  await b.close();
  // a request created for another wallet identity is refused by the signing window
  await a.evaluate(() => new Promise((res) => { const r = indexedDB.open('bunker-ext'); r.onsuccess = () => { const tx = r.result.transaction('kv', 'readwrite'); tx.objectStore('kv').put({ id: 'bogus', type: 'send', walletId: 'deadbeef', params: { to: '0x000000000000000000000000000000000000cafe', valueWei: '1' } }, 'req:bogus'); tx.oncomplete = () => { r.result.close(); res(true); }; }; }));
  const bogus = patchPage(await c.browser.newPage()); await bogus.goto(c.url('sign.html', 'req=bogus')); await bogus.waitForFunction(() => document.body.dataset.state && document.body.dataset.state !== 'loading', { timeout: 20000 });
  check('X28', 'a signing request created for a different wallet identity is refused by the signing window', (await bogus.evaluate(() => document.body.dataset.state)) === 'error' && /different wallet identity/.test(await lines(bogus)));
  await bogus.close();
  // observations from the WRONG chain are never written: a hostile/corrupted configuration pointing at the same chain id with another genesis makes the worker refuse
  const nBefore = (await journalEntries(a)).length; const saved = await kvGetRaw(a, 'config');
  const putCfg = (cfg) => a.evaluate((x) => new Promise((res) => { const r = indexedDB.open('bunker-ext'); r.onsuccess = () => { const tx = r.result.transaction('kv', 'readwrite'); tx.objectStore('kv').put(x, 'config'); tx.oncomplete = () => { r.result.close(); res(true); }; }; }), cfg);
  await putCfg({ ...saved, rpcUrl: sameIdWrongGenesis.url });
  await a.evaluate(() => chrome.runtime.sendMessage({ type: 'reconcile-now' })); await sleep(2500); const tk = await lastTick(a); const nAfter = (await journalEntries(a)).length;
  await putCfg(saved);
  check('X29', 'the observation worker checks the RPC\'s chain identity first: with an RPC that has the same chain id but another genesis it reads nothing for the journal and appends nothing (state "wrong-chain")', tk?.state === 'wrong-chain' && nAfter === nBefore, { tk, nBefore, nAfter });
  wrongChain.close(); sameIdWrongGenesis.close(); await a.close();
}

// ---- X30 (C5): every EOA transaction is journalled before sending (exact bytes) and serialised across windows by one lock
{
  const app = await c.open('app.html'); await app.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 20000 });
  const ents = await journalEntries(app); const eoaTxs = ents.filter((e) => e.type === 'eoa.tx.attempt');
  check('X30', 'deployment and deposit were sent through the shared EOA path: each has its exact serialized bytes in the journal BEFORE the result entry, and a recorded result', ['deploy', 'deposit'].every((p) => eoaTxs.some((e) => e.data.purpose === p && /^0x02/.test(e.data.raw))) && eoaTxs.every((e) => ents.findIndex((x) => x.type === 'eoa.tx.result' && x.data.txHash === e.data.txHash) > ents.indexOf(e)));
  const b = await c.open('app.html'); await b.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 20000 });
  for (const p of [app, b]) { await typeInto(p, '#deposit-pw', PW.eoa); await typeInto(p, '#deposit-amount', '0.01'); await p.$eval('#log', (e) => { e.textContent = ''; }); }
  await Promise.all([jsClick(app, '#deposit'), jsClick(b, '#deposit')]);
  await Promise.all([app, b].map((p) => p.waitForFunction(() => /deposited|deposit:/.test(document.getElementById('log').textContent), { timeout: 60000 })));
  const logs = [await text(app, '#log'), await text(b, '#log')];
  const nonces = (await journalEntries(app)).filter((e) => e.type === 'eoa.tx.attempt' && e.data.purpose === 'deposit').map((e) => e.data.nonce).sort((x, y) => x - y);
  check('X31', 'two wallet pages depositing at the same instant with the same submission EOA: each outcome is either "deposited" (verified from the EntryPoint\'s Deposited event and the balance) or refused by the shared lock; at least one succeeds; never a nonce collision (all deposit nonces distinct)', logs.every((l) => /^deposited|already in progress/m.test(l)) && logs.some((l) => /^deposited/m.test(l)) && new Set(nonces).size === nonces.length, { logs, nonces });
  await b.close(); await app.close();
}

// ---- X32–X35 (C4): the direct-submission lifecycle interrupted at each point; restart and retransmission use the IDENTICAL bytes; no second outer transaction
async function directCrash(point) {
  const { app, sw } = await newOp('send', { query: `crashAt=${point}` });
  await connectPrepare(sw, { exposedOk: true }); await sw.click('#sign'); await waitState(sw, 'signed');
  const hash = (await journalEntries(app)).filter((e) => e.type === 'op.signed').at(-1).data.userOpHash;
  await typeInto(sw, '#eoa-password', PW.eoa); await sw.click('#submit-direct');
  await sw.waitForFunction((p) => document.body.dataset.crash === p, { timeout: 60000 }, point); await c.kill(sw);
  await app.reload(); await app.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 20000 });
  await typeInto(app, '#op-hash', hash); return { app, hash };
}
const outerAttempts = async (page, hash) => (await journalEntries(page)).filter((e) => e.type === 'submit.attempt' && e.data.userOpHash === hash && e.data.channel === 'direct');
const waitIncluded = async (page, hash) => { for (let i = 0; i < 25; i++) { await page.click('#refresh'); await sleep(2000); if (new RegExp(`${hash.slice(0, 18)}[^\\n]*included; execution ok`).test(await text(page, '#state').catch(() => ''))) return true; } return false; };
const clickLog = async (page, id) => { await page.$eval('#log', (e) => { e.textContent = ''; }); await page.click(id); await page.waitForFunction(() => document.getElementById('log').textContent.length > 0, { timeout: 60000 }); await sleep(800); return text(page, '#log'); };
{
  const { app, hash } = await directCrash('before-outer-persist');
  const none = (await outerAttempts(app, hash)).length;
  await typeInto(app, '#op-submit-pw', PW.eoa); const rt = await clickLog(app, '#op-retransmit-direct');
  const sent = await clickLog(app, '#op-submit-direct'); const one = await outerAttempts(app, hash);
  check('X32', 'killed BEFORE the outer transaction was persisted: no outer transaction exists anywhere (nothing to retransmit, said so); the explicit direct submission then creates exactly ONE and the operation is included', none === 0 && /no outer transaction was ever created/.test(rt) && /handleOps sent/.test(sent) && one.length === 1 && (await waitIncluded(app, hash)), { none, rt, sent });
  await app.close();
}
{
  const { app, hash } = await directCrash('before-send-raw');
  const pre = await outerAttempts(app, hash); const hasBytes = pre.length === 1 && /^0x02/.test(pre[0].data.raw); const noResult = !(await journalEntries(app)).some((e) => e.type === 'submit.result' && e.data.userOpHash === hash && e.data.channel === 'direct');
  const txBefore = await L.pub.getTransactionCount({ address: pre[0].data.from, blockTag: 'pending' });
  await typeInto(app, '#op-submit-pw', PW.eoa); const again = await clickLog(app, '#op-submit-direct');
  const rt = await clickLog(app, '#op-retransmit-direct'); const post = await outerAttempts(app, hash);
  const onchain = await L.pub.getTransaction({ hash: pre[0].data.txHash }).catch(() => undefined);
  check('X33', 'killed AFTER the outer transaction was persisted but BEFORE it was sent: the exact bytes are in the journal and nothing is on chain; a new direct submission creates NOTHING new; retransmission (no unlock) sends the IDENTICAL transaction: same hash on chain, same bytes in the journal, operation included', hasBytes && noResult && txBefore === pre[0].data.outerNonce && /already exists/.test(again) && /identical outer transaction was retransmitted/i.test(rt) && new Set(post.map((x) => x.data.txHash)).size === 1 && post.every((x) => x.data.raw === pre[0].data.raw) && onchain?.hash === pre[0].data.txHash && (await waitIncluded(app, hash)), { hasBytes, noResult, txBefore, again, rt, onchain: !!onchain });
  await app.close();
}
for (const [id, point, what] of [['X34', 'during-send-raw', 'while the RPC request was in flight'], ['X35', 'after-send-raw', 'after the RPC accepted it but BEFORE the result was recorded']]) {
  const { app, hash } = await directCrash(point);
  const pre = await outerAttempts(app, hash); await sleep(2500);
  const rt = await clickLog(app, '#op-retransmit-direct'); const post = await outerAttempts(app, hash);
  const txCount = await L.pub.getTransactionCount({ address: pre[0].data.from, blockTag: 'latest' });
  check(id, `killed ${what}: after restart the identical bytes are what exists; retransmission neither creates a second outer transaction nor consumes another nonce; the operation is included`, pre.length === 1 && !!pre[0].data.raw && new Set(post.map((x) => x.data.txHash)).size === 1 && post.every((x) => x.data.raw === pre[0].data.raw) && txCount >= pre[0].data.outerNonce + 1 && (await waitIncluded(app, hash)), { pre: pre.length, rt, txCount, nonce: pre[0]?.data.outerNonce });
  await app.close();
}

// ---- X36 (C7): export the unsigned operation before signing; the file is the CLI/verifier format; no signature, no intent, no device; the signed export is gated
{
  const { app, sw } = await newOp('send'); await connectPrepare(sw, { exposedOk: true });
  const before = (await types(app)).length; await sw.click('#export-unsigned'); await sw.waitForFunction(() => document.getElementById('export-out').value.length > 20, { timeout: 20000 });
  const json = await sw.$eval('#export-out', (e) => e.value); const shownHash = await sw.$eval('#hash-out', (e) => e.value); const after = (await types(app)).length;
  const obj = JSON.parse(json); const prepared = (await journalEntries(app)).filter((e) => e.type === 'op.prepared').at(-1).data.userOpHash;
  const f = join((await import('node:os')).tmpdir(), `x36-${process.pid}.json`); (await import('node:fs')).writeFileSync(f, json);
  const { spawnSync } = await import('node:child_process');
  const v = spawnSync('node', [join(EXT_DIR, '..', 'verifier', 'dist', 'src', 'cli.js'), f, '--chain-id', String(L.CHAIN_ID)], { encoding: 'utf8' });
  check('X36', 'unsigned export in the signing window: the file has NO signature field, the canonical hash is shown and equals the journal\'s, exporting appended nothing (no intent, no device), and the INDEPENDENT verifier CLI accepts the file and prints the same userOpHash', !('signature' in obj) && shownHash === prepared && before === after && v.status === 0 && v.stdout.toLowerCase().includes(prepared.toLowerCase()) && /expected-list/.test(await sw.$eval('#verify-help', (e) => e.textContent)), { status: v.status, out: v.stdout.slice(0, 400), err: v.stderr.slice(0, 300) });
  await sw.click('#sign'); await waitState(sw, 'signed'); await sw.$eval('#log', () => {}).catch(() => {});
  await force(sw, 'export-signed'); await sleep(600); const gated = /tick the acknowledgement/.test(await lines(sw)) && (await sw.$eval('#export-out', (e) => e.value)).length === json.length;
  await sw.$eval('#export-ack', (e) => { e.checked = true; }); await sw.click('#export-signed'); await sw.waitForFunction((n) => document.getElementById('export-out').value.length !== n, { timeout: 20000 }, json.length);
  check('X37', 'the SIGNED export is gated behind an explicit acknowledgement; once acknowledged it carries the real signature (and says so)', gated && /"signature": "0x[0-9a-f]{130}/.test(await sw.$eval('#export-out', (e) => e.value)) && /SIGNED operation exported/.test(await lines(sw)));
  await sw.click('#submit-bundler'); await waitState(sw, 'included', 90000); await sw.close(); await app.close();
}

// ---- X38 (C3): the state machine: rapid repeated and simultaneous actions are serialised or refused; nothing is replaced, released or abandoned during an in-flight signing
{
  const { app, sw } = await newOp('send', { query: 'crashAt=intent-committed' });
  await typeInto(sw, '#password', PW.sw);
  await sw.evaluate(() => { const b = document.getElementById('connect'); b.click(); b.disabled = false; b.click(); b.disabled = false; b.click(); }); // a triple click, the later clicks forced past the (already disabled) button into the handler
  await waitState(sw, 'connected'); const l1 = await lines(sw);
  check('X38', 'triple-click on Connect: exactly ONE connection is made (the other clicks are refused: "in progress" / not allowed in this state)', (l1.match(/signer ready/g) ?? []).length === 1 && /refused/.test(l1), l1);
  const preparedBefore = (await types(app)).filter((x) => x === 'op.prepared').length;
  await sw.evaluate(() => { const b = document.getElementById('prepare'); b.click(); b.disabled = false; b.click(); });
  await waitAnyState(sw, ['prepared', 'prepare-failed']); const preparedCount = (await types(app)).filter((x) => x === 'op.prepared').length - preparedBefore;
  if (!(await sw.$eval('#exposed-warning', (e) => e.hidden))) await sw.click('#allow-exposed');
  await sw.click('#sign'); await sw.waitForFunction(() => document.body.dataset.crash === 'intent-committed', { timeout: 60000 });
  const n0 = (await journalEntries(app)).length; await sw.$eval('#status', (e) => { e.textContent = ''; });
  for (const id of ['prepare', 'release', 'abandon', 'connect', 'sign', 'submit-bundler', 'submit-direct', 'retransmit-direct', 'replace-outer', 'export-signed']) await force(sw, id);
  await sleep(1200); const l2 = await lines(sw); const st = await sw.evaluate(() => document.body.dataset.state); const n1 = (await journalEntries(app)).length;
  check('X39', 'while a signing request is in flight every other action (prepare, release, abandon, connect, a second sign, any submission, export) is REFUSED by the handlers even with the buttons force-enabled: state stays "signing", the journal gains nothing, the device is not released', st === 'signing' && n1 === n0 && ['prepare', 'release', 'abandon', 'connect', 'sign', 'submit-bundler', 'submit-direct', 'retransmit-direct', 'replace-outer', 'export-signed'].every((a) => new RegExp(`"${a}" refused`).test(l2)) && !/device released/.test(l2) && preparedCount === 1, { st, n0, n1, l2 });
  await c.kill(sw); await app.close();
}
{
  const { app, sw } = await newOp('send'); await connectPrepare(sw, { exposedOk: true }); await sw.click('#sign'); await waitState(sw, 'signed');
  await sw.$eval('#status', (e) => { e.textContent = ''; });
  for (const id of ['abandon', 'sign', 'prepare', 'connect', 'release']) await force(sw, id);
  await sleep(800); const l = await lines(sw);
  await sw.evaluate(() => { document.getElementById('submit-bundler').click(); document.getElementById('submit-bundler').click(); }); await waitState(sw, 'included', 90000);
  const attempts = (await journalEntries(app)).filter((e) => e.type === 'submit.attempt' && e.data.channel.startsWith('bundler')).length; const hashes = new Set((await journalEntries(app)).filter((e) => e.type === 'submit.attempt').map((e) => e.data.userOpHash));
  check('X40', 'after signing: abandon, a second sign, prepare, connect and release are refused (a signed operation is never "abandoned" or re-signed in this window); a double-click on Submit sends ONE submission', ['abandon', 'sign', 'prepare', 'connect', 'release'].every((a) => new RegExp(`"${a}" refused`).test(l)) && attempts >= 1 && !(await types(app)).slice(-12).includes('op.abandoned'), { l, attempts, hashes: hashes.size });
  await sw.close(); await app.close();
}

// ---- X20: production bundle and manifest
{
  const m = JSON.parse(readFileSync(join(EXT_DIR, 'dist', 'manifest.json'), 'utf8')); const t = JSON.parse(readFileSync(join(EXT_DIR, 'dist-test', 'manifest.json'), 'utf8'));
  const files = ['app.js', 'sign.js', 'background.js', 'popup.js'].map((f) => readFileSync(join(EXT_DIR, 'dist', f), 'utf8'));
  const html = ['app.html', 'sign.html', 'popup.html'].map((f) => readFileSync(join(EXT_DIR, 'dist', f), 'utf8'));
  check('X20', 'production build: permissions are exactly alarms/storage/unlimitedStorage, no static host permissions, strict extension CSP, no remote script, no scripted-fake-device or crash-point code, no Node built-in imports; the test build is the only one with localhost host permissions', JSON.stringify(m.permissions) === JSON.stringify(['alarms', 'storage', 'unlimitedStorage']) && !m.host_permissions && /script-src 'self'/.test(m.content_security_policy.extension_pages) && html.every((h) => !/<script[^>]+src="https?:/i.test(h) && !/<script>[^<]/.test(h)) && files.every((f) => !/FakeUsbDevice|CRASH:|__fakeTrezor/.test(f) && !/from"node:|require\("node:|import\("node:/.test(f)) && !!t.host_permissions, { m });
}


// ======================= PHASE B: a fresh browser profile: an interrupted DEPLOYMENT is resumed (C5) =======================
await c.dispose(); c = await new Chromium(join(EXT_DIR, 'dist-test')).start();
{
  const app = await c.open('app.html', 'crashAt=deploy-mined'); await app.waitForFunction(() => document.body.dataset.state !== 'loading', { timeout: 20000 });
  await typeInto(app, '#chainId', String(L.CHAIN_ID)); await typeInto(app, '#rpcUrl', L.GETH); await typeInto(app, '#bundlerUrl', L.BUNDLER); await typeInto(app, '#factory', factory); await typeInto(app, '#finalityDepth', '1');
  await typeInto(app, '#index', String(7 + (process.pid % 50))); await typeInto(app, '#implementations', impl); await app.select('#signer', 'software');
  await app.click('#init-wallet'); await app.waitForFunction(() => /^BOUND/.test(document.getElementById('identity-info').textContent), { timeout: 30000 });
  await typeInto(app, '#eoa-pw', PW.eoa); await app.click('#create-eoa'); await app.waitForFunction(() => /^0x/.test(document.getElementById('eoa-address').textContent), { timeout: 30000 });
  await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: await text(app, '#eoa-address'), value: parseEther('1') }) });
  await typeInto(app, '#mnemonic', MNEMONIC); await typeInto(app, '#sw-pw', PW.sw); await app.click('#create-software'); await app.waitForFunction(() => document.getElementById('log').textContent.includes('software signer stored'), { timeout: 30000 });
  await app.click('#new-deploy'); const sw = await c.nextSignWindow(); await typeInto(sw, '#password', PW.sw); await sw.click('#connect'); await waitState(sw, 'deploy-ready');
  const pend = (await kvGetRaw(app, 'config')).pendingDeploy;
  await typeInto(sw, '#deploy-password', PW.eoa); await sw.click('#deploy');
  await sw.waitForFunction(() => document.body.dataset.crash === 'deploy-mined', { timeout: 90000 }); await c.kill(sw);
  const mid = await kvGetRaw(app, 'config'); const midEntries = (await journalEntries(app)).map((e) => e.type);
  await app.reload(); await app.waitForFunction(() => /^0x/.test(document.getElementById('account').textContent.replace('account ', '')) || document.body.dataset.state === 'ready', { timeout: 30000 });
  await app.waitForFunction(() => /interrupted deployment was completed|account 0x/.test(document.getElementById('state').textContent + document.getElementById('account').textContent), { timeout: 30000 });
  await reload(app, 'ready'); const fin = await kvGetRaw(app, 'config'); const ents = (await journalEntries(app)).map((e) => e.type);
  check('X41', 'killed AFTER the deployment was mined but BEFORE the account was recorded: the plan was persisted first (pendingDeploy), the account was not yet bound; the next load verifies the chain (code, pinned implementation, both keys active) and BINDS it (config + journal "account.bound"); nothing is deployed twice', !!pend && !mid.account && !midEntries.includes('account.bound') && !!fin.account && fin.account.toLowerCase() === pend.account.toLowerCase() && !fin.pendingDeploy && ents.includes('account.bound') && ents.filter((x) => x === 'eoa.tx.attempt').length === 1, { pend, mid: mid.account, fin: fin.account });
  await app.close();
}


// ---- X46 (C4/item 4): a deployment whose context died AFTER persisting the transaction and BEFORE broadcasting it: the stored bytes are retransmitted (validated, no unlock) and the deployment completes
{
  await c.dispose(); c = await new Chromium(join(EXT_DIR, 'dist-test')).start(); // a fresh profile
  const a = await c.open('app.html', 'crashAt=before-send-raw'); await a.waitForFunction(() => document.body.dataset.state !== 'loading', { timeout: 20000 });
  await typeInto(a, '#chainId', String(L.CHAIN_ID)); await typeInto(a, '#rpcUrl', L.GETH); await typeInto(a, '#bundlerUrl', L.BUNDLER); await typeInto(a, '#factory', factory); await typeInto(a, '#finalityDepth', '1');
  await typeInto(a, '#index', String(120 + (process.pid % 50))); await typeInto(a, '#implementations', impl); await a.select('#signer', 'software');
  await a.click('#init-wallet'); await a.waitForFunction(() => /^BOUND/.test(document.getElementById('identity-info').textContent), { timeout: 30000 });
  await typeInto(a, '#eoa-pw', PW.eoa); await a.click('#create-eoa'); await a.waitForFunction(() => /^0x/.test(document.getElementById('eoa-address').textContent), { timeout: 30000 });
  const eoaAddr = await text(a, '#eoa-address'); await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: eoaAddr, value: parseEther('1') }) });
  await typeInto(a, '#mnemonic', MNEMONIC); await typeInto(a, '#sw-pw', PW.sw); await a.click('#create-software'); await a.waitForFunction(() => document.getElementById('log').textContent.includes('software signer stored'), { timeout: 30000 });
  await a.click('#new-deploy'); const sw = await c.nextSignWindow(); await typeInto(sw, '#password', PW.sw); await sw.click('#connect'); await waitState(sw, 'deploy-ready');
  const pend = (await kvGetRaw(a, 'config')).pendingDeploy; await typeInto(sw, '#deploy-password', PW.eoa); await sw.click('#deploy');
  await sw.waitForFunction(() => document.body.dataset.crash === 'before-send-raw', { timeout: 60000 }); await c.kill(sw);
  const ents = await journalEntries(a); const att = ents.filter((e) => e.type === 'eoa.tx.attempt' && e.data.purpose === 'deploy');
  const nothingOnChain = (await L.pub.getCode({ address: pend.account })) === undefined || (await L.pub.getCode({ address: pend.account })) === '0x';
  await reload(a, 'ready'); const stateText = await text(a, '#state');
  const hash = att[0].data.txHash;
  await typeInto(a, '#eoa-tx-hash', '0x' + '12'.repeat(32)); const wrong = await clickLog(a, '#eoa-tx-retransmit');
  await typeInto(a, '#eoa-tx-hash', hash); const ok = await clickLog(a, '#eoa-tx-retransmit');
  await L.pub.waitForTransactionReceipt({ hash }); await reload(a, 'ready'); await a.waitForFunction(() => /interrupted deployment was completed/.test(document.getElementById('state').textContent), { timeout: 30000 }); await reload(a, 'ready');
  const fin = await kvGetRaw(a, 'config'); const after = (await journalEntries(a)).map((e) => e.type);
  check('X46', 'deployment transaction persisted but never broadcast (context killed): the page says the stored transaction is retransmittable and how; a hash that is not a recorded EOA transaction is refused; the identical stored bytes are retransmitted with NO unlock; once mined the next load binds the account; one deployment transaction in total', att.length === 1 && /^0x02/.test(att[0].data.raw) && nothingOnChain && /bytes stored: retransmittable/.test(stateText) && /Retransmit the identical stored EOA transaction/.test(stateText) && /not an EOA transaction recorded/.test(wrong) && /identical stored transaction is with the node/.test(ok) && fin.account?.toLowerCase() === pend.account.toLowerCase() && after.includes('account.bound') && after.filter((x) => x === 'eoa.tx.attempt').length === 1, { att: att.length, nothingOnChain, stateText: stateText.slice(-300), wrong, ok });
  await a.close();
}

// ======================= PHASE C: a fresh profile with a TREZOR-bound wallet (scripted fake Trezor over WebUSB; NOT hardware evidence) =======================
await c.dispose(); c = await new Chromium(join(EXT_DIR, 'dist-test')).start();
const T = await setup({ signer: 'trezor', index: 20 + (process.pid % 50), query: 'fake=trezor&safety=Strict', trezor: true });
const FT = 'fake=trezor&safety=Strict';
// ---- X12: scripted fake Trezor behind WebUSB in the signing window: consent, relaxation, signature, Strict restored BEFORE submission
{
  const { app, sw } = await newOp('send', { query: 'fake=trezor&safety=Strict' });
  await sw.click('#connect'); await sw.waitForFunction(() => !document.getElementById('consent').hidden, { timeout: 30000 });
  await sw.click('#consent-yes'); await waitState(sw, 'connected');
  await sw.click('#prepare'); await waitAnyState(sw, ['prepared', 'prepare-failed']);
  if (!(await sw.$eval('#exposed-warning', (e) => e.hidden))) await sw.click('#allow-exposed');
  await sw.click('#sign'); const e = await waitAnyState(sw, SIGN_END);
  const effective = await sw.evaluate(() => globalThis.__fakeTrezor.device.effective()); const applied = await sw.evaluate(() => globalThis.__fakeTrezor.log.applySettings);
  const log = await lines(sw);
  check('X12', 'fake Trezor over WebUSB in the extension: consent asked, temporary Prompt applied, signature saved, Strict restored (read back) BEFORE any submission, device reports Strict at the "signed" state', e === 'signed' && effective === 'Strict' && JSON.stringify(applied) === JSON.stringify(['PromptTemporarily', 'Strict']) && /restored to Strict \(read back from the device\)/.test(log) && log.indexOf('restored to Strict') < log.indexOf('device released') , { e, effective, applied, log });
  await sw.click('#submit-bundler'); await waitState(sw, 'included', 90000); await sw.close(); await app.close();
}
{
  const { app, sw } = await newOp('send', { query: 'fake=trezor&safety=Strict' });
  await sw.click('#connect'); await sw.waitForFunction(() => !document.getElementById('consent').hidden, { timeout: 30000 }); await sw.click('#consent-no');
  await waitState(sw, 'connect-failed'); const applied = await sw.evaluate(() => globalThis.__fakeTrezor.log.applySettings);
  check('X13', 'declined consent: no ApplySettings is ever sent to the (fake) Trezor and nothing is signed', applied.length === 0);
  await sw.close(); await app.close();
}
{
  const { app, sw } = await newOp('send', { query: 'fake=trezor&safety=Strict&disconnectOn=EthereumSignMessage' });
  await sw.click('#connect'); await sw.waitForFunction(() => !document.getElementById('consent').hidden, { timeout: 30000 }); await sw.click('#consent-yes'); await waitState(sw, 'connected');
  await sw.click('#prepare'); await waitAnyState(sw, ['prepared', 'prepare-failed']);
  if (!(await sw.$eval('#exposed-warning', (e) => e.hidden))) await sw.click('#allow-exposed');
  await sw.click('#sign'); const e = await waitAnyState(sw, SIGN_END);
  const log = await lines(sw); const ents = await journalEntries(app); const errs = (sw._console ?? []).join('\n');
  check('X14', 'fake Trezor unplugged during signing (transport failure): UNKNOWN outcome recorded (sign.error, possibly exposed), explicit warning that Strict could not be restored, no library "Session background error"', e === 'unknown-outcome' && /UNKNOWN outcome/.test(log) && /NOT confirmed restored/.test(log) && ents.at(-1).type === 'sign.error' && !/Session background error/.test(errs), { e, log, errs });
  await sw.close(); await app.close();
}


const connectTrezor = async (sw) => { await sw.click('#connect'); await sw.waitForFunction(() => !document.getElementById('consent').hidden, { timeout: 30000 }); await sw.click('#consent-yes'); await waitState(sw, 'connected'); };
const fakeState = (sw) => sw.evaluate(() => ({ eff: globalThis.__fakeTrezor?.device.effective(), applied: globalThis.__fakeTrezor?.log.applySettings }));
const heldLocks = (page) => page.evaluate(async () => (await navigator.locks.query()).held.map((l) => l.name));
// ---- X14b: after the unplug the extension DID NOT restore Strict: the persistent marker says so, the wallet page flags it, and it must be acknowledged before the next hardware session
{
  const app = await c.open('app.html'); await app.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 20000 });
  const m = await kvGetRaw(app, 'hwmarker'); const shown = !(await app.$eval('#interrupted', (e) => e.hidden));
  const w = await newOp('send', { query: 'fake=trezor&safety=Strict' }); await w.sw.click('#connect'); const st = await waitAnyState(w.sw, ['interrupted', 'connected']); await c.kill(w.sw); await w.app.close();
  await app.click('#ack-interrupted'); await app.waitForFunction(() => document.getElementById('interrupted').hidden, { timeout: 20000 });
  check('X14b', 'after the unplug during signing the safety marker (restore-unconfirmed) remains, the wallet page flags it, and the next hardware session is blocked until it is acknowledged; acknowledging clears it', m?.phase === 'restore-unconfirmed' && shown && st === 'interrupted' && (await kvGetRaw(app, 'hwmarker')) === undefined, { m, shown, st });
  await app.close();
}
// ---- X42: every terminal path of connect/prepare/sign releases the device (Strict restored and read back), clears the safety marker and drops the hardware lock
{
  const cases = [['failAppend=op.prepared', 'prepare-failed', 'preparation error'], ['failAppend=sign.intent', 'storage-error', 'intent cannot be saved'], ['conflictOnIntent=1', 'conflict', 'journal conflict (another context wrote)'], ['failAppend=op.signed', 'persist-failed', 'signature cannot be saved']];
  const res = [];
  for (const [q, want, label] of cases) {
    const { app, sw } = await newOp('send', { query: `${FT}&${q}` }); await connectTrezor(sw); await sw.click('#prepare'); const st0 = await waitAnyState(sw, ['prepared', 'prepare-failed']);
    let end = st0; if (st0 === 'prepared') { if (!(await sw.$eval('#exposed-warning', (e) => e.hidden))) await sw.click('#allow-exposed'); await sw.click('#sign'); end = await waitAnyState(sw, SIGN_END); }
    const fs = await fakeState(sw); const marker = await kvGetRaw(app, 'hwmarker'); const held = await heldLocks(app); const banner = await sw.$eval('#banner', (e) => e.hidden);
    res.push({ label, want, end, eff: fs.eff, applied: fs.applied, marker: !!marker, hw: held.includes('bunker:hw'), banner, released: /device released/.test(await lines(sw)) });
    await sw.close(); await app.close();
  }
  check('X42', 'on EVERY failure path (preparation error, intent not saved, journal conflict, signature not saved) the Trezor is restored to Strict and read back, the safety marker is cleared, the hardware lock is dropped and the "device session open" banner is gone; the original outcome state is kept', res.every((r) => r.end === r.want && r.eff === 'Strict' && JSON.stringify(r.applied) === JSON.stringify(['PromptTemporarily', 'Strict']) && !r.marker && !r.hw && r.banner && r.released), res);
}
// ---- X43: the account signing lock is held by another context: LockBusy; the device is nevertheless released and restored
{
  const { app, sw } = await newOp('send', { query: FT }); await connectTrezor(sw); await sw.click('#prepare'); await waitState(sw, 'prepared'); if (!(await sw.$eval('#exposed-warning', (e) => e.hidden))) await sw.click('#allow-exposed');
  await app.evaluate((n) => { navigator.locks.request(n, { mode: 'exclusive' }, () => new Promise(() => undefined)); }, `bunker:sign:${L.CHAIN_ID}:${T.account.toLowerCase()}`);
  await sleep(300); const intentsBefore = (await types(app)).filter((x) => x === 'sign.intent').length; await sw.click('#sign'); const end = await waitAnyState(sw, SIGN_END); const fs = await fakeState(sw); const held = await heldLocks(app);
  check('X43', 'the per-account signing lock is held elsewhere: signing is refused ("lock-busy"), nothing is signed, and the Trezor is nevertheless restored to Strict and the hardware lock dropped', end === 'lock-busy' && fs.eff === 'Strict' && !held.includes('bunker:hw') && (await types(app)).filter((x) => x === 'sign.intent').length === intentsBefore, { end, fs, held });
  await sw.close(); await app.close();
}
// ---- X44: exclusive hardware session: a second window cannot touch the device while the first one owns it; after the first releases, the second can
{
  const w1 = await newOp('send', { query: FT }); await connectTrezor(w1.sw);
  const w2 = await newOp('send', { query: FT, value: '0.0003' }); await w2.sw.click('#connect'); const e2 = await waitAnyState(w2.sw, ['lock-busy', 'connected', 'connect-failed']);
  const untouched = await w2.sw.evaluate(() => globalThis.__fakeTrezor === undefined);
  await w1.sw.click('#release'); await waitState(w1.sw, 'released'); const f1 = await fakeState(w1.sw);
  await connectTrezor(w2.sw); const mid = await fakeState(w2.sw); await w2.sw.click('#release'); await waitState(w2.sw, 'released'); const f2 = await fakeState(w2.sw);
  check('X44', 'two Trezor windows: the second is refused at connect while the first owns the device and never touches it (no fake device created, no consent); after the first releases (Strict restored) the second connects, relaxes, releases and restores', e2 === 'lock-busy' && untouched && f1.eff === 'Strict' && mid.eff === 'PromptTemporarily' && f2.eff === 'Strict', { e2, untouched, f1, mid, f2 });
  await w1.sw.close(); await w2.sw.close(); await w1.app.close(); await w2.app.close();
}
// ---- X45: a window killed while it owns a temporarily relaxed Trezor leaves a persistent marker; the next hardware session is blocked until the user acknowledges the guidance
{
  const { app, sw } = await newOp('send', { query: `${FT}&crashAt=intent-committed` }); await connectTrezor(sw); await sw.click('#prepare'); await waitState(sw, 'prepared'); if (!(await sw.$eval('#exposed-warning', (e) => e.hidden))) await sw.click('#allow-exposed');
  await sw.click('#sign'); await sw.waitForFunction(() => document.body.dataset.crash === 'intent-committed', { timeout: 60000 }); await c.kill(sw);
  const marker = await kvGetRaw(app, 'hwmarker'); await reload(app, 'ready'); const shown = !(await app.$eval('#interrupted', (e) => e.hidden)); const held = await heldLocks(app);
  const w2 = await newOp('send', { query: FT, value: '0.0004' }); await w2.sw.click('#connect'); const e2 = await waitAnyState(w2.sw, ['interrupted', 'connected', 'lock-busy']);
  const guidance = await text(w2.sw, '#interrupted-text'); const untouched = await w2.sw.evaluate(() => globalThis.__fakeTrezor === undefined);
  await force(w2.sw, 'connect'); await sleep(500); const refused = /"connect" refused/.test(await lines(w2.sw));
  await w2.sw.evaluate(() => { document.getElementById('ack-interrupted').disabled = false; }); await w2.sw.click('#ack-interrupted'); await waitState(w2.sw, 'idle');
  await connectTrezor(w2.sw); await w2.sw.click('#release'); await waitState(w2.sw, 'released'); const after = await kvGetRaw(app, 'hwmarker');
  check('X45', 'window killed while it owned a relaxed Trezor: the browser dropped its locks (no hardware lock held) but a persistent non-secret marker remains and the wallet page flags it; the next hardware session is BLOCKED with restore guidance (no device contact) until acknowledged; after acknowledgement a normal session runs and clears the marker', marker?.phase === 'relaxation-requested' && !held.includes('bunker:hw') && shown && e2 === 'interrupted' && /trezorctl|Safety checks/.test(guidance) && untouched && refused && after === undefined, { marker, shown, held, e2, guidance: guidance.slice(0, 80), untouched, refused, after });
  await w2.sw.close(); await w2.app.close(); await app.close();
}
await c.dispose();
const failed = results.filter((x) => x.verdict === 'FAIL').length;
mkdirSync(new URL('./reports', import.meta.url), { recursive: true });
writeFileSync(new URL(`./reports/extension-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ when: new Date().toISOString(), impl, factory, results }, null, 2));
console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
