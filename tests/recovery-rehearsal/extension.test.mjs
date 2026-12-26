// R4c rehearsal (5) [software][real-svc]: the REAL browser extension (production code, TEST build with the software test signer) in headless Chromium sets an account up and EXPORTS its emergency key
// (the extension's own export window: typed confirmation, encrypted keystore, saved file verified by selecting it back). The extension's Chromium (and with it its IndexedDB wallet/journal) is then DISPOSED;
// the recovery runs in a different Chromium with only account/chain/RPC + the downloaded keystore + the app. Run strictly after the app rehearsals (one Chromium container at a time).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parseEther } from 'viem';
import * as BL from '../bundler/e2e/lib.mjs';
import { ENTRYPOINT_V09 } from '@bunker/core';
import * as WL from '@bunker/wallet';
import { Chromium, EXT_DIR, waitState, waitAnyState, type as typeInto, text, journalEntries } from '../extension/lib.mjs';
import * as X from './lib.mjs';
const { L, R, T, W } = X;

const MNEMONIC = W.MNEMONIC; const PW = { eoa: 'eoa-pass-123', sw: 'sw-pass-123' };
describe('(5) [software][real-svc] EXTENSION software emergency-key export -> independent import (real extension in Chromium; its profile is destroyed before recovery)', () => {
  test('init + deploy + export through the extension UI; extension Chromium disposed; recovery from the keystore alone', { timeout: 900000 }, async () => {
    const impl = await BL.deploy(BL.art(...BL.IMPL_ARTIFACT), [ENTRYPOINT_V09]); const factory = await BL.deploy(BL.art('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [impl]);
    let c = new Chromium(join(EXT_DIR, 'dist-test')); c.name = process.env.BUNKER_TEST_CHROMIUM_NAME ?? c.name; await c.start();
    let account, emg, rot, ks; const EXPW = 'extension-export-password-5';
    try {
      const app = await c.open('app.html'); await app.waitForFunction(() => document.body.dataset.state !== 'loading', { timeout: 20000 });
      await typeInto(app, '#chainId', String(BL.CHAIN_ID)); await typeInto(app, '#rpcUrl', BL.GETH); await typeInto(app, '#bundlerUrl', BL.BUNDLER); await typeInto(app, '#factory', factory); await typeInto(app, '#finalityDepth', '1');
      await typeInto(app, '#index', '7'); await typeInto(app, '#implementations', impl); await app.select('#schedule', 'prague'); await app.select('#signer', 'software');
      await app.click('#init-wallet'); await app.waitForFunction(() => /^BOUND/.test(document.getElementById('identity-info').textContent), { timeout: 30000 });
      await typeInto(app, '#eoa-pw', PW.eoa); await app.click('#create-eoa'); await app.waitForFunction(() => /^0x/.test(document.getElementById('eoa-address').textContent), { timeout: 30000 });
      const eoa = await text(app, '#eoa-address'); await BL.pub.waitForTransactionReceipt({ hash: await BL.wallet.sendTransaction({ to: eoa, value: parseEther('1') }) });
      await typeInto(app, '#mnemonic', MNEMONIC); await typeInto(app, '#sw-pw', PW.sw); await app.click('#create-software'); await app.waitForFunction(() => document.getElementById('log').textContent.includes('software signer stored'), { timeout: 30000 });
      await app.click('#new-deploy'); let sw = await c.nextSignWindow(); await typeInto(sw, '#password', PW.sw); await sw.click('#connect'); await waitState(sw, 'deploy-ready');
      await typeInto(sw, '#deploy-password', PW.eoa); await sw.click('#deploy'); await waitState(sw, 'deployed', 90000); await sw.close();
      const cfg = await app.evaluate(() => new Promise((res, rej) => { const r = indexedDB.open('bunker-ext'); r.onerror = () => rej(r.error); r.onsuccess = () => { const q = r.result.transaction('kv').objectStore('kv').get('config'); q.onsuccess = () => { r.result.close(); res(q.result); }; }; }));
      const parsed = typeof cfg === 'string' ? JSON.parse(cfg) : cfg; account = parsed.account; assert.match(account, /^0x[0-9a-fA-F]{40}$/);
      const signer = new WL.SoftwareSeedSigner(MNEMONIC); emg = await signer.getAddress({ family: 0, chainId: BL.CHAIN_ID, index: 7, role: 0, key: 0 }); rot = await signer.getAddress({ family: 0, chainId: BL.CHAIN_ID, index: 7, role: 1, key: 0 });
      await BL.pub.waitForTransactionReceipt({ hash: await BL.wallet.sendTransaction({ to: account, value: parseEther('1') }) });
      // ---- the extension's export window
      const opApp = await c.open('app.html'); await opApp.waitForFunction(() => document.body.dataset.state === 'ready', { timeout: 20000 });
      await opApp.select('#op-type', 'exportKey'); await typeInto(opApp, '#op-to', '0'); await opApp.select('#op-role', 'emergency'); await opApp.click('#new-op'); sw = await c.nextSignWindow();
      await typeInto(sw, '#password', PW.sw); await sw.click('#connect'); assert.equal(await waitAnyState(sw, ['export-ready', 'connect-failed']), 'export-ready');
      await typeInto(sw, '#ek-pw', EXPW); await typeInto(sw, '#ek-pw2', EXPW); await typeInto(sw, '#ek-confirm', 'export'); await sw.click('#export-key'); await waitState(sw, 'export-written', 60000);
      ks = await sw.$eval('#ek-out', (e) => e.value); assert.equal(WL.keystoreAddress(ks, EXPW).toLowerCase(), emg.toLowerCase());
      await sw.evaluate((c2) => { const dt = new DataTransfer(); dt.items.add(new File([c2], 'emg.json', { type: 'application/json' })); document.querySelector('#ek-file').files = dt.files; }, ks);
      await typeInto(sw, '#ek-verify-pw', EXPW); await sw.click('#verify-export'); await waitState(sw, 'export-done', 60000); assert.match(await text(sw, '#result'), /VERIFIED/);
      assert.ok((await journalEntries(app)).some((e) => e.type === 'export.recorded'));
    } finally { await c.dispose(); }            // the extension's Chromium and its whole profile (IndexedDB: config, journal, vault) are gone
    // ---- recovery phase: a different Chromium, nothing of the extension
    const B = await new L.Browser().start();
    try {
      const rep = R.key('r5/rep'); const p = await X.openApp(B); await X.identify(p, account); await X.importKeystore(B, p, ks, EXPW); await X.discover(p);
      await X.plan(p, { auth: emg, kind: 'keystore', rep: rep.address, retire: [rot] }); await X.toSigning(p); assert.match(await X.signKeystore(B, p, ks, EXPW), /Signed\./);
      const v = await X.submitAndVerify(p); assert.equal(v.status, 'complete'); assert.deepEqual(await X.states(account, [emg, rot, rep.address]), [2, 2, 1]); await X.audit(p); await p.close();
    } finally { await B.stop(); }
  });
});
