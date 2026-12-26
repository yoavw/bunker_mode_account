// Real-Chromium (headless, docker) evidence for the BUILT artifacts, against an own geth dev chain with a real EntryPoint, factory, implementation and accounts.
// Headless limits: no real device chooser, no real wallet, not stable Chrome (see docs/recovery/R1C_STATUS.md).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { parseDescriptor, serializeSession, newSession, addPlan, updatePlan } from '@bunker/recovery-core';
import { Keystore } from 'ox';
import * as L from './lib.mjs';

let fx, B, noCors, serve, genesis;
before(async () => {
  fx = await L.deployFixtures(); genesis = await L.genesisHash();
  B = await new L.Browser().start(); noCors = L.startNoCorsProxy(); serve = L.startServe(); await L.sleep(500);
});
after(async () => { noCors?.close(); serve?.close(); await B?.stop(); });

/** nothing else was contacted, no console errors, no CSP violations */
async function clean(p, endpoints = [L.GETH]) {
  const urls = p.rec.requests.filter((u) => !/^(blob:|data:|about:)/.test(u) && !u.startsWith('file:///app/') && !u.startsWith(L.SERVE_URL));
  const stray = urls.filter((u) => !endpoints.some((e) => u.startsWith(e)));
  assert.deepEqual(stray, [], 'requests outside the user-entered endpoints');
  assert.deepEqual(p.rec.errors, [], 'console/page errors');
  assert.deepEqual(await L.csp(p), [], 'CSP violations');
}
const addr = (s) => s.toLowerCase();

/** the complete read-only flow; returns the texts of each step */
async function fullFlow(p, opts = {}) {
  const out = {};
  await L.checkAccount(p, { account: fx.main, factory: fx.factory, genesis, ...opts.check });
  out.s2 = await L.stepTextAll(p, 2);
  await L.goto(p, 3);
  await L.setValue(p, '#mn-phrase', L.MNEMONIC);
  await L.clickText(p, 'Derive addresses (addresses only)');
  await L.waitText(p, '#m-mn', /Addresses from your recovery phrase/);
  out.s3 = await L.text(p, '#m-mn');
  await L.goto(p, 4); await L.clickText(p, 'Discover authorities (reads');
  await L.waitText(p, 'section[aria-labelledby="step-h-3"]', /Authorities examined at block/);
  out.s4 = await L.stepTextAll(p, 4);
  await L.goto(p, 5); await L.waitText(p, 'section[aria-labelledby="step-h-4"]', /Summary/);
  out.s5 = await L.stepText(p, 5);
  await L.goto(p, 13);
  await L.clickText(p, 'Download recovery descriptor'); await L.clickText(p, 'Download plain-text summary');
  out.blobs = await L.blobs(p); out.s6 = await L.stepText(p, 13);
  return out;
}
function assertFlow(o) {
  assert.match(o.s2, /Known Bunker Mode code/); assert.match(o.s2, /No problem found in these checks/); assert.match(o.s2, /EntryPoint v0\.9[\s\S]*Passed/); assert.match(o.s2, /This group of checks was read at one block: \d+/);
  assert.match(o.s3, /Active in the account/); assert.match(o.s3, /Retired/); assert.ok(o.s3.includes(fx.E0) && o.s3.includes(fx.R0) && o.s3.includes(fx.R1));
  assert.match(o.s4, /CONDITIONAL, not complete/); for (const a of [fx.E0, fx.R0, fx.R1, fx.X]) assert.ok(o.s4.includes(a), `discovery lists ${a}`);
  assert.match(o.s4, /Unknown authorities may still exist/); assert.match(o.s4, /Block re-checked \(not final\)/); assert.match(o.s4, /Unknown authorities possible\s*Always/); assert.match(o.s4, /Observed gaps\s*none observed \(this does not mean there are none\)/); assert.match(o.s4, /Conditions this result depends on/);
  assert.match(o.s4, /Log ranges that FAILED\s*none/); assert.match(o.s4, /only the initial implementation was seen/);
  assert.match(o.s5, /3 active and 1 retired/); assert.match(o.s5, /2 of the 3 active one\(s\) can be reached/); assert.match(o.s5, /1 active authority cannot be reached/);
  assert.match(o.s5, /no special on-chain privilege/); assert.doesNotMatch(o.s4 + o.s5, /you are safe|is now secure|\[ok\]/i);
  const desc = o.blobs.find((b) => b.type === 'application/json'), sum = o.blobs.find((b) => b.type === 'text/plain');
  assert.ok(desc && sum, 'both files were generated');
  const d = parseDescriptor(desc.text).descriptor;     // our own strict parser accepts the export
  assert.equal(addr(d.account), addr(fx.main)); assert.equal(d.chain.chainId, 1337); assert.equal(d.hints.complete, false);
  assert.deepEqual(d.authorities.map((a) => addr(a.address)).sort(), [fx.E0, fx.R0, fx.R1, fx.X].map(addr).sort());
  const kinds = Object.fromEntries(d.authorities.map((a) => [addr(a.address), a.kind])); assert.equal(kinds[addr(fx.E0)], 'derived'); assert.equal(kinds[addr(fx.X)], 'external');
  assert.ok(!/priv|mnemonic|test test/i.test(desc.text) && !desc.text.includes('junk'), 'no secrets in the descriptor');
  assert.match(sum.text, /CONDITIONAL/); assert.match(sum.text, /nothing was signed or sent/);
}

describe('(a) full read-only flow against the dev chain', () => {
  test('file:// production artifact', async () => {
    const p = await B.page(L.INIT_BLOBS); await p.goto(L.FILE_URL);
    assert.equal(await p.evaluate(() => window.__BUNKER_TEST_HOOK__), undefined, 'production page has no test hook');
    assertFlow(await fullFlow(p)); await clean(p); await p.close();
  });
  test('loopback server (serve.mjs) with the same CSP as a header', async () => {
    const p = await B.page(L.INIT_BLOBS); const res = await p.goto(L.SERVE_URL);
    assert.match(res.headers()['content-security-policy'], /default-src 'none'.*connect-src http: https:/);
    assertFlow(await fullFlow(p)); await clean(p, [L.GETH]); await p.close();
  });
  test('exported descriptor re-imported: claims verified against the chain', async () => {
    let p = await B.page(L.INIT_BLOBS); await p.goto(L.FILE_URL); const o = await fullFlow(p); await p.close();
    const text = o.blobs.find((b) => b.type === 'application/json').text;
    p = await B.page(); await p.goto(L.FILE_URL);
    await L.setValue(p, '#desc-text', text); await L.clickText(p, 'Read descriptor');
    await L.waitText(p, 'body', /Descriptor read\. Everything in it is a claim/);
    assert.equal(await p.$eval('#account', (e) => e.value), fx.main); assert.equal(await p.$eval('#chain', (e) => e.value), '1337');
    await L.setValue(p, '#rpc1', L.GETH); await L.click(p, '#advanced-view .actions .primary');
    await L.waitText(p, 'section[aria-labelledby="step-h-1"]', /Claims in your descriptor file/);
    const s2 = await L.stepText(p, 2); assert.match(s2, /File: implementation address[\s\S]*Passed/); assert.match(s2, /File: code hash[\s\S]*Passed/); assert.doesNotMatch(s2, /FAILED/);
    await clean(p); await p.close();
  });
});

describe('(b) no persistent storage', () => {
  const STUBS = () => {
    window.__touch = [];
    const trap = (obj, name) => { try { Object.defineProperty(obj, name, { configurable: true, get() { window.__touch.push(name); throw new Error(`${name} is disabled`); } }); } catch (e) { window.__touch.push(`cannot-stub:${name}`); } };
    for (const n of ['indexedDB', 'localStorage', 'sessionStorage', 'caches']) trap(window, n);
    trap(document, 'cookie');
    for (const n of ['storage', 'serviceWorker']) trap(navigator, n);   // Web Locks are NOT a storage API: best-effort coordination, tested separately in r2b.test.mjs (never required)
    for (const n of ['showSaveFilePicker', 'showOpenFilePicker', 'showDirectoryPicker']) window[n] = () => { window.__touch.push(n); throw new Error('disabled'); };
    window.openDatabase = () => { window.__touch.push('openDatabase'); throw new Error('disabled'); };
  };
  test('the complete flow works with every storage API throwing, and nothing touched them', async () => {
    const q = await B.page(STUBS, undefined, [L.INIT_BLOBS]);
    await q.goto(L.FILE_URL);
    assertFlow(await fullFlow(q));
    assert.deepEqual(await q.evaluate(() => window.__touch), [], 'no storage API was touched'); await clean(q); await q.close();
  });
});

describe('(c) CORS', () => {
  test('a node without CORS headers gives a clear, actionable message', async () => {
    const p = await B.page(); await p.goto(L.FILE_URL);
    await L.checkAccount(p, { account: fx.main, rpc: noCors.url }).catch(() => undefined);
    await L.waitText(p, 'section[aria-labelledby="step-h-0"]', /Could not reach the node/);
    const t = await L.stepText(p, 1);
    assert.match(t, /CORS/); assert.match(t, /--http\.corsdomain/); assert.match(t, /tools\/serve\.mjs --rpc/); assert.match(t, /tools\/serve\.py --rpc/); assert.match(t, /\/rpc/);
    assert.deepEqual(await L.csp(p), []); await p.close();
  });
  test('the same-origin forwarder (serve.mjs --proxy) works from the loopback origin with /rpc', async () => {
    serve.close(); const s2 = L.startServe(['--proxy', L.GETH]); await L.sleep(500);
    const p = await B.page(); await p.goto(L.SERVE_URL);
    await L.checkAccount(p, { account: fx.main, factory: fx.factory, rpc: '/rpc', genesis });
    assert.match(await L.stepText(p, 2), /Known Bunker Mode code/);
    await clean(p, [`${L.SERVE_URL}rpc`]); await p.close(); s2.close(); serve = L.startServe(); await L.sleep(500);
  });
  test('/rpc is refused on file:// with a plain explanation', async () => {
    const p = await B.page(); await p.goto(L.FILE_URL); await L.checkAccount(p, { account: fx.main, rpc: '/rpc' }).catch(() => undefined);
    await L.waitText(p, 'section[aria-labelledby="step-h-0"]', /only works when this page is served by the local server/); await p.close();
  });
});

describe('(d) things that must NOT verify', () => {
  const check = async (o) => { const p = await B.page(); await p.goto(L.FILE_URL); await L.checkAccount(p, { genesis, ...o }); const t = await L.stepText(p, 2); await p.close(); return t; };
  test('untrusted implementation (wrong EntryPoint inside) is reported as unrecognised', async () => {
    const t = await check({ account: fx.untrusted, factory: fx.badFactory });
    assert.match(t, /Unrecognised code/); assert.match(t, /Something does not match/); assert.match(t, /Do not rely on the key states/);
    assert.match(t, /Factory's account implementation[\s\S]*FAILED/);
  });
  test('wrong chain id', async () => { const t = await check({ account: fx.main, chain: '1' }); assert.match(t, /Network \(chain id\)[\s\S]*FAILED/); assert.match(t, /expected 1/); });
  test('wrong factory', async () => { const t = await check({ account: fx.main, factory: L.ENTRY_POINT }); assert.match(t, /Account factory[\s\S]*FAILED/); });
  test('address without code', async () => { const t = await check({ account: fx.noCode, factory: fx.factory }); assert.match(t, /No Bunker account here/); });
  test('descriptor of another account does not belong to this one', async () => {
    const p = await B.page(); await p.goto(L.FILE_URL);
    await L.setValue(p, '#desc-text', JSON.stringify({ format: 'bunker-recovery-descriptor/1', account: fx.fresh, chain: { chainId: 1337 } })); await L.clickText(p, 'Read descriptor');
    await L.waitText(p, 'body', /Descriptor read/);
    await L.setValue(p, '#account', fx.main); await L.setValue(p, '#rpc1', L.GETH); await L.click(p, '#advanced-view .actions .primary');
    await L.waitText(p, 'section[aria-labelledby="step-h-1"]', /does not belong to this account/); await p.close();
  });
  test('hostile descriptors are refused whole and never echoed', async () => {
    const p = await B.page(); await p.goto(L.FILE_URL);
    for (const bad of ['{"format":"bunker-recovery-descriptor/1","account":"0x0000000000000000000000000000000000000001","evil":"<img src=x onerror=alert(1)>"}', 'not json', JSON.stringify({ format: 'bunker-recovery-descriptor/1', account: fx.main, counterfactual: { salt: `0x${'11'.repeat(32)}`, initialKeys: [fx.E0] }, factory: fx.factory, implementation: { address: fx.impl } })]) {
      await L.setValue(p, '#desc-text', bad); await L.clickText(p, 'Read descriptor');
      await L.waitText(p, '#desc-text', /^/); await L.sleep(300);
      const t = await p.$eval('details:has(#desc-text)', (e) => e.textContent); assert.match(t, /File refused|Cannot continue/); assert.doesNotMatch(t, /onerror/);
    }
    assert.equal(await p.$eval('#account', (e) => e.value), '', 'a refused descriptor fills nothing'); assert.equal(await p.$$eval('img', (i) => i.length), 0); await p.close();
  });
  test('an imported trust list is shown as the USER\'s decision; a malformed one is refused', async () => {
    const p = await B.page(); await p.goto(L.FILE_URL);
    await L.setValue(p, '#trust-text', '{"format":"x"}'); await L.clickText(p, 'Import trust list'); await L.waitText(p, 'body', /File refused/);
    await L.setValue(p, '#trust-text', JSON.stringify({ format: 'bunker-implementation-trust/1', entries: [{ codeHashMasked: `0x${'ab'.repeat(32)}`, entryPoint: L.ENTRY_POINT, note: 'my own build' }] })); await L.clickText(p, 'Import trust list');
    await L.waitText(p, 'body', /trusted because YOU imported them/); await p.close();
  });
});

describe('(e) EIP-1193 provider mocks (never asked to sign)', () => {
  const MOCK = (cfg) => {
    const calls = []; window.__mockCalls = calls; const listeners = {}; let accounts = cfg.accounts;
    const BANNED = ['personal_sign', 'eth_sign', 'eth_signTypedData', 'eth_signTypedData_v4', 'eth_sendTransaction', 'wallet_switchEthereumChain', 'eth_signTransaction'];
    const provider = {
      async request({ method }) {
        calls.push(method);
        if (BANNED.includes(method)) { window.__banned = (window.__banned ?? []).concat(method); throw Object.assign(new Error('mock: signing is forbidden'), { code: 4001 }); }
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return accounts;
        if (method === 'eth_chainId') return '0x539';
        throw new Error(`mock: unsupported ${method}`);
      },
      on(ev, f) { (listeners[ev] ??= []).push(f); }, removeListener(ev, f) { listeners[ev] = (listeners[ev] ?? []).filter((x) => x !== f); },
    };
    window.__emit = (ev, v) => { if (ev === 'accountsChanged') accounts = v; (listeners[ev] ?? []).forEach((f) => f(v)); };
    const info = { uuid: 'mock-1', name: 'Mock Wallet', icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=', rdns: 'test.mock' };
    window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) })));
  };
  async function open(accounts) {
    const p = await B.page(MOCK, { accounts }); await p.goto(L.FILE_URL);
    await L.checkAccount(p, { account: fx.main, factory: fx.factory, genesis });
    await L.goto(p, 3);
    await L.clickText(p, 'Look for browser wallets'); await L.waitText(p, '#m-wallet', /Mock Wallet/);
    return p;
  }
  const noSign = async (p) => { assert.equal(await p.evaluate(() => window.__banned), undefined, 'the provider was asked to sign'); assert.ok(!(await p.evaluate(() => window.__mockCalls)).some((m) => /sign|sendTransaction|switch/i.test(m))); };
  test('connect shows the address and verifies it through OUR node; account change and disconnect are handled', async () => {
    const p = await open([fx.E0]);
    await L.clickText(p, 'Connect Mock Wallet'); await L.waitText(p, '#m-wallet', /Active authority of this account/);
    assert.match(await L.text(p, '#m-wallet'), new RegExp(fx.E0));
    await p.evaluate((a) => window.__emit('accountsChanged', [a]), fx.R0); await L.waitText(p, '#m-wallet', /Retired authority/);
    await p.evaluate(() => window.__emit('accountsChanged', [])); await L.waitText(p, '#m-wallet', /no longer shares any account/);
    await p.evaluate((a) => window.__emit('accountsChanged', [a]), fx.R1); await L.waitText(p, '#m-wallet', /Active authority of this account/);
    await p.evaluate(() => window.__emit('disconnect')); await L.waitText(p, '#m-wallet', /disconnected from this page/);
    await noSign(p); await clean(p); await p.close();
  });
  test('an account that is not an authority is reported as such', async () => {
    const p = await open([fx.fresh]); await L.clickText(p, 'Connect Mock Wallet'); await L.waitText(p, '#m-wallet', /Not an authority of this account/); await noSign(p); await p.close();
  });
  test('a contract-account style provider address only produces a warning', async () => {
    const p = await open([fx.factory]); await L.clickText(p, 'Connect Mock Wallet'); await L.waitText(p, '#m-wallet', /contract account/); await noSign(p); await p.close();
  });
  test('step 5 uses eth_accounts (no prompt) to tell which active authority the wallet reaches', async () => {
    const p = await open([fx.E0]); await L.clickText(p, 'Connect Mock Wallet'); await L.waitText(p, '#m-wallet', /Active authority/);
    await L.goto(p, 4); await L.clickText(p, 'Discover authorities (reads'); await L.waitText(p, 'section[aria-labelledby="step-h-3"]', /Authorities examined/);
    await L.goto(p, 5); await L.waitText(p, 'section[aria-labelledby="step-h-4"]', /Summary/);
    assert.match(await L.stepText(p, 5), /1 of the 3 active one\(s\) can be reached/); await noSign(p); await p.close();
  });
});

describe('(f) keystore, raw key and recovery phrase', () => {
  const upload = async (p, path) => { const h = await p.$('#ks-file'); await h.uploadFile(path); };
  test('raw key: valid, invalid, field cleared, nothing persisted', async () => {
    const p = await B.page(); await p.goto(L.FILE_URL); await L.goto(p, 3);
    const pk = `0x${'7a'.repeat(32)}`; const want = privateKeyToAccount(pk).address;
    await L.setValue(p, '#pk', pk); await L.clickText(p, 'Use this key'); await L.waitText(p, '#m-key', /controls 0x/);
    assert.ok((await L.text(p, '#m-key')).includes(want)); assert.equal(await p.$eval('#pk', (e) => e.value), '');
    assert.ok(!(await p.evaluate(() => document.body.innerText)).includes('7a7a7a7a'), 'the key is not displayed');
    await L.setValue(p, '#pk', 'abc'); await L.clickText(p, 'Use this key'); await L.waitText(p, '#m-key', /64 hex digits/);
    assert.equal(await p.$eval('#pk', (e) => e.value), ''); await clean(p, []); await p.close();
  });
  test('keystore: right password (scrypt r8p1, pbkdf2), wrong password, fields cleared, worker used', async () => {
    const p = await B.page(); await p.goto(L.FILE_URL); await L.goto(p, 3);
    await upload(p, '/fixtures/keystore-scrypt-r8p1.json'); await L.waitText(p, '#m-ks', /Valid structure\. Unlocking uses scrypt/);
    await L.setValue(p, '#ks-pw', 'wrong-password'); await L.clickText(p, 'Unlock'); await L.waitText(p, '#m-ks', /Wrong password, or the file is damaged/);
    assert.equal(await p.$eval('#ks-pw', (e) => e.value), '');
    await L.setValue(p, '#ks-pw', 'test-password-1'); await L.clickText(p, 'Unlock'); await L.waitText(p, '#m-ks', /The keystore controls 0x/);
    const t = await L.text(p, '#m-ks'); assert.match(t, /0x3e20ab25eb721dd4b691516238df14f0f5d3f7a3/i); assert.doesNotMatch(t, /could not start a background worker/, 'ran in a Web Worker'); assert.equal(await p.$eval('#ks-pw', (e) => e.value), '');
    await upload(p, '/fixtures/keystore-pbkdf2.json'); await L.waitText(p, '#m-ks', /pbkdf2-hmac-sha256/); await L.setValue(p, '#ks-pw', 'test-password-3'); await L.clickText(p, 'Unlock');
    await L.waitText(p, '#m-ks', /The keystore controls 0x[0-9a-fA-F]{40}[\s\S]*Address of this keystore/);
    await clean(p, []); await p.close();
  });
  test('keystore: wrong structure and oversized KDF parameters are refused BEFORE any heavy work', async () => {
    const p = await B.page(); await p.goto(L.FILE_URL); await L.goto(p, 3);
    const good = JSON.parse(readFileSync(join(L.REPO, 'packages/recovery-core/test/fixtures/keystore-scrypt-r8p1.json'), 'utf8'));
    const big = structuredClone(good); big.crypto.kdfparams.n = 2 ** 22;
    const huge = structuredClone(good); huge.crypto.kdfparams.n = 2 ** 20; huge.crypto.kdfparams.r = 16; huge.crypto.kdfparams.p = 4;
    const pb = JSON.parse(readFileSync(join(L.REPO, 'packages/recovery-core/test/fixtures/keystore-pbkdf2.json'), 'utf8')); pb.crypto.kdfparams.c = 4_000_000_000;
    for (const [name, obj] of [['big', big], ['huge', huge], ['pbkdf2', pb], ['shape', { version: 3 }], ['array', []]]) {
      await upload(p, B.writeShared(`ks-${name}.json`, JSON.stringify(obj)).replace('/shared/', '/shared/'));
      const t0 = Date.now(); await L.waitText(p, '#m-ks', /(outside the safe range|structure of a keystore|not have the structure|Only Web3|crypto section|refused)/i); assert.ok(Date.now() - t0 < 3000, 'refused quickly');
      assert.equal(await p.$$eval('#m-ks progress', (e) => e.length), 0);
    }
    await L.setValue(p, '#ks-pw', 'x'); await L.clickText(p, 'Unlock'); await L.waitText(p, '#m-ks', /choose a keystore file first|No file/i).catch(() => undefined);
    await p.close();
  });
  test('recovery phrase: bad checksum refused; good phrase derives addresses and clears both fields', async () => {
    const p = await B.page(); await p.goto(L.FILE_URL); await L.goto(p, 3);
    await L.setValue(p, '#mn-phrase', 'test test test test test test test test test test test test'); await L.clickText(p, 'Derive addresses'); await L.waitText(p, '#m-mn', /not a valid BIP-39/);
    await L.setValue(p, '#mn-phrase', L.MNEMONIC); await L.setValue(p, '#mn-pass', 'pw'); await L.clickText(p, 'Derive addresses'); await L.waitText(p, '#m-mn', /Addresses from your recovery phrase/);
    assert.equal(await p.$eval('#mn-phrase', (e) => e.value), ''); assert.equal(await p.$eval('#mn-pass', (e) => e.value), '');
    assert.ok(!(await L.text(p, '#m-mn')).includes(fx.E0), 'a passphrase changes every address'); await p.close();
  });
});

describe('(g) hardware flows with test doubles (separate TEST build)', () => {
  const CFG = (cfg) => { window.__bunkerTestConfig = cfg; };
  const open = async (cfg, verify = true) => { const p = await B.page(CFG, cfg); await p.goto(L.TEST_FILE_URL); assert.equal(await p.evaluate(() => window.__BUNKER_TEST_HOOK__), 'test-build'); if (verify) await L.checkAccount(p, { account: fx.main, factory: fx.factory, genesis }); await L.goto(p, 3); return p; };
  const log = (p) => p.evaluate(() => window.__bunkerTestLog ?? []);
  test('Ledger: requestDevice is the first await of the click; addresses derived with display=false, chainCode=false; states read from the chain', async () => {
    const p = await open({ ledger: {} });
    await L.clickText(p, 'Authorize Ledger'); await L.waitText(p, '#m-ledger', /Authorized: Nano S Plus/);
    await L.clickText(p, 'Read addresses from the Ledger'); await L.waitText(p, '#m-ledger', /Addresses on your Ledger/);
    const t = await L.text(p, '#m-ledger'); for (const a of [fx.E0, fx.R0, fx.R1]) assert.ok(t.includes(a)); assert.match(t, /Active in the account/); assert.match(t, /Retired/); assert.match(t, /No signature was requested/);
    const lg = await log(p); const rd = lg.find((x) => x.fn === 'hid.requestDevice'); assert.ok(rd.sync, 'requestDevice ran synchronously inside the click handler'); assert.deepEqual(rd.args, { filters: [{ vendorId: 0x2c97 }] });
    const gets = lg.filter((x) => x.fn === 'ledger.getAddress'); assert.equal(gets.length, 8); assert.ok(gets.every((g) => g.args.display === false && g.args.chainCode === false)); assert.equal(gets[0].args.path, "44'/60'/0'/9999'/1337'/0'/0'/0'");
    assert.ok(lg.some((x) => x.fn === 'ledger.close')); await clean(p); await p.close();
  });
  test('Ledger: dismissed chooser means nothing changed; Ethereum app closed gives advice', async () => {
    let p = await open({ ledger: { cancelChooser: true } }, false); await L.clickText(p, 'Authorize Ledger'); await L.waitText(p, '#m-ledger', /Nothing changed: no device was chosen/); assert.deepEqual(p.rec.errors, []); await p.close();
    p = await open({ ledger: { status: 0x6e00 } }, false); await L.clickText(p, 'Authorize Ledger'); await L.waitText(p, '#m-ledger', /Authorized/); await L.clickText(p, 'Read addresses from the Ledger'); await L.waitText(p, '#m-ledger', /Open the Ethereum app on your Ledger/); await p.close();
  });
  test('Ledger: custom path and an oversized range are validated before the device is touched', async () => {
    const p = await open({ ledger: {} }, false);
    await L.setValue(p, '#ledger-k1', '500'); await L.clickText(p, 'Read addresses from the Ledger'); await L.waitText(p, '#m-ledger', /at most 64 can be read/);
    assert.equal((await log(p)).filter((x) => x.fn === 'ledger.open').length, 0);
    await L.setValue(p, '#ledger-custom', "m/44'/60'/0'/0/0"); await L.clickText(p, 'Authorize Ledger'); await L.waitText(p, '#m-ledger', /Authorized/); await L.clickText(p, 'Read addresses from the Ledger'); await L.waitText(p, '#m-ledger', /custom path|single key|\(single key\)|m\/44'\/60'\/0'\/0\/0/);
    await p.close();
  });
  test('Trezor (fake): authorize first-await, consent for temporary Prompt, addresses, Strict restored and read back', async () => {
    const p = await open({ trezor: {} });
    await L.clickText(p, 'Authorize Trezor'); await L.waitText(p, '#m-trezor', /Authorized: TREZOR/);
    assert.ok((await log(p)).find((x) => x.fn === 'usb.requestDevice').sync, 'requestDevice ran synchronously inside the click handler');
    await L.clickText(p, 'Read addresses from the Trezor'); await L.waitText(p, '#m-trezor', /Allow temporary Prompt mode/);
    assert.match(await L.text(p, '#m-trezor'), /Cancel: change nothing/); assert.match(await L.text(p, '#m-trezor'), /hold-to-confirm|HOLD|hold/i);
    await L.clickText(p, 'Allow temporary Prompt mode'); await L.waitText(p, '#m-trezor', /Addresses on your Trezor/, 90000);
    const t = await L.text(p, '#m-trezor'); for (const a of [fx.E0, fx.R0, fx.R1]) assert.ok(t.includes(a)); assert.match(t, /Strict was restored and read back from the device: Strict/);
    await clean(p); await p.close();
  });
  test('Trezor (fake): refusing consent changes nothing and reads nothing; dismissed chooser is not an error', async () => {
    let p = await open({ trezor: {} }, false);
    await L.clickText(p, 'Authorize Trezor'); await L.waitText(p, '#m-trezor', /Authorized/); await L.clickText(p, 'Read addresses from the Trezor'); await L.waitText(p, '#m-trezor', /Cancel: change nothing/);
    await L.clickText(p, 'Cancel: change nothing'); await L.waitText(p, '#m-trezor', /(Cannot continue|Something went wrong|refused|declined|consent|Nothing)/i);
    assert.ok(!(await L.text(p, '#m-trezor')).includes('Addresses on your Trezor')); await p.close();
    p = await open({ trezor: { cancelChooser: true } }, false); await L.clickText(p, 'Authorize Trezor'); await L.waitText(p, '#m-trezor', /Nothing changed: no device was chosen/); assert.deepEqual(p.rec.errors, []); await p.close();
  });
  test('Trezor (fake) already in Prompt mode: nothing is changed or restored', async () => {
    const p = await open({ trezor: { initialSafety: 'PromptAlways' } }, false);
    await L.clickText(p, 'Authorize Trezor'); await L.waitText(p, '#m-trezor', /Authorized/); await L.clickText(p, 'Read addresses from the Trezor'); await L.waitText(p, '#m-trezor', /Addresses on your Trezor/, 90000);
    assert.match(await L.text(p, '#m-trezor'), /was PromptAlways and was not changed|already was in PromptAlways|not changed/i); await p.close();
  });
});

describe('(i) review follow-ups: weak keystores, discovery honesty, session files', () => {
  const weakPbkdf2 = (iterations) => {
    const iv = `0x${'11'.repeat(16)}`, salt = `0x${'22'.repeat(16)}`;
    const [key, o] = Keystore.pbkdf2({ password: 'weak-pw', iterations, salt, iv });
    const ks = Keystore.encrypt(new Uint8Array(32).fill(0x5c), key, { id: '00000000-0000-4000-8000-000000000000', iv: o.iv, kdf: o.kdf, kdfparams: o.kdfparams });
    return JSON.stringify({ version: 3, id: ks.id, crypto: ks.crypto });
  };
  test('weak keystore: accepted but flagged; below the default floor refused until the Advanced option is ticked (then flagged again); option resets', async () => {
    const p = await B.page(); await p.goto(L.FILE_URL); await L.goto(p, 3);
    const upload = async (path) => (await p.$('#ks-file')).uploadFile(path);
    await upload('/fixtures/keystore-pbkdf2.json'); await L.waitText(p, '#m-ks', /Weak key derivation[\s\S]*600,000[\s\S]*approved settings/);
    await upload(B.writeShared('ks-weak.json', weakPbkdf2(20_000))); await L.waitText(p, '#m-ks', /less key-derivation work than this tool accepts by default/);
    assert.equal(await p.$eval('#ks-advanced', (e) => e.checked), false); assert.equal(await p.$$eval('#m-ks progress', (e) => e.length), 0);
    await L.setValue(p, '#ks-pw', 'weak-pw'); await L.clickText(p, 'Unlock'); await L.waitText(p, '#m-ks', /less key-derivation work|choose a keystore|Wrong password|Nothing/i, 5000);
    assert.doesNotMatch(await L.text(p, '#m-ks'), /The keystore controls/);                 // refused by default: nothing was unlocked
    await p.$eval('#m-ks', (e) => { e.open = true; }); await p.$eval('#ks-advanced', (e) => e.click());
    await L.waitText(p, '#m-ks', /Weak backup \(below the default floors\)/); assert.match(await L.text(p, '#m-ks'), /20,000 iterations/);
    await L.setValue(p, '#ks-pw', 'weak-pw'); await L.clickText(p, 'Unlock'); await L.waitText(p, '#m-ks', /The keystore controls 0x/);
    const t = await L.text(p, '#m-ks'); assert.match(t, /Weak backup \(below the default floors\)/); assert.equal(await p.$eval('#ks-advanced', (e) => e.checked), false); assert.equal(await p.$eval('#ks-pw', (e) => e.value), '');
    // below the hard floor stays refused even with the option
    await upload(B.writeShared('ks-tiny.json', weakPbkdf2(9_000))); await p.$eval('#ks-advanced', (e) => e.click()); await L.waitText(p, '#m-ks', /outside the safe range/);
    await clean(p, []); await p.close();
  });
  test('session files: a file for another chain identity is foreign (exposure still counts, claim not used); a matching file gives claims that the chain confirms or contradicts', async () => {
    const p = await B.page(L.INIT_BLOBS); await p.goto(L.FILE_URL);
    await L.checkAccount(p, { account: fx.main, factory: fx.factory, genesis });
    await L.goto(p, 3); await L.setValue(p, '#mn-phrase', L.MNEMONIC); await L.clickText(p, 'Derive addresses (addresses only)'); await L.waitText(p, '#m-mn', /Addresses from your recovery phrase/);
    await L.goto(p, 4); await L.clickText(p, 'Discover authorities (reads'); await L.waitText(p, 'section[aria-labelledby="step-h-3"]', /Authorities examined at block/);
    await L.goto(p, 5); await L.waitText(p, 'section[aria-labelledby="step-h-4"]', /Summary/);
    const other = '0x00000000000000000000000000000000000000dd', repl = '0x0000000000000000000000000000000000000099';
    const bind = { genesisHash: genesis, entryPoint: L.ENTRY_POINT, factory: fx.factory };
    // 1) another account on another chain: the same signing key (fx.X) signed there
    let foreign = updatePlan(addPlan(newSession(other, 10, bind), { planId: 'o1', authenticator: fx.X, replacement: repl, additions: [], retirements: [] }), 'o1', { status: 'signed', outcome: 'signed' });
    foreign = { ...foreign, claimedRetired: [{ address: fx.E0, source: 'foreign claim' }] };
    // 2) this account and chain identity: claims that R0 (retired on chain) and E0 (ACTIVE on chain) were retired
    const mine = { ...newSession(fx.main, 1337, bind), claimedRetired: [{ address: fx.R0, source: 'mine claim' }, { address: fx.E0, source: 'mine claim' }] };
    await p.$eval('#session-file', (e) => { e.closest('details').open = true; });
    const up = async (name, obj) => { await (await p.$('#session-file')).uploadFile(B.writeShared(name, serializeSession(obj))); await L.clickText(p, 'Import session file'); };
    await up('foreign-session.json', foreign); await L.waitText(p, 'section[aria-labelledby="step-h-4"]', /bound to a different chain identity \(chainId, account\)/);
    let t = await L.stepText(p, 5);
    assert.match(t, /Exposure recorded/); assert.match(t, /also has recorded exposure on 1 other account\/chain pair/); assert.match(t, /exposure is global/); assert.match(t, /1 foreign plan\(s\) and 1 foreign claim\(s\)/);
    assert.doesNotMatch(t, /A file CLAIMS this key was retired/);          // the foreign claim is not shown against any authority
    await up('mine-session.json', mine); await L.waitText(p, 'section[aria-labelledby="step-h-4"]', /matches this account and chain identity/);
    t = await L.stepText(p, 5); assert.match(t, /A file CLAIMS this key was retired \(not verified, not used\): mine-session\.json \(mine claim\)/); assert.match(t, /2 retirement claim\(s\) are unverified/);
    await L.clickText(p, 'Check claims against the chain'); await L.waitText(p, 'section[aria-labelledby="step-h-4"]', /Chain agrees \(now observed\): 1\. Chain contradicts: 1/);
    t = await L.stepText(p, 5); assert.ok(t.toLowerCase().includes(`${fx.E0}: claimed retired by "mine-session.json (mine claim)" but the chain says it is active`.toLowerCase()), t.slice(-600));
    await L.goto(p, 13); await L.clickText(p, 'Download discovery report'); await L.clickText(p, 'Download session file');
    const blobs = await L.blobs(p); const rep = JSON.parse(blobs.find((b) => b.type === 'application/json' && b.text.includes('discovery-report')).text);
    assert.equal(rep.unknownAuthoritiesPossible, true); assert.equal(rep.completeness, 'conditional'); assert.equal(rep.canonicality, 'verified-at-time'); assert.ok(rep.conditions.length >= 5); assert.deepEqual(rep.observedGaps.failedRanges, []);
    const sess = JSON.parse(blobs.find((b) => b.type === 'application/json' && b.text.includes('bunker-recovery-session/1')).text);
    assert.equal(sess.genesisHash, genesis); assert.equal(sess.foreign.length, 1); assert.ok(sess.claimedRetired.length >= 2); assert.ok(!('observedRetired' in sess));
    await clean(p); await p.close();
  });
});

describe('(h) page quality: 320 px, labels, keyboard', () => {
  test('no horizontal overflow at 320 px on any step, every control has a label, steps are buttons', async () => {
    const p = await B.page(); await p.setViewport({ width: 320, height: 700 }); await p.goto(L.FILE_URL);
    await L.checkAccount(p, { account: fx.main, factory: fx.factory, genesis });
    for (let n = 1; n <= 6; n++) { await L.goto(p, n); await L.sleep(150); assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `step ${n} overflows at 320 px`); }
    const unlabeled = await p.evaluate(() => [...document.querySelectorAll('input:not([type=hidden]),select,textarea')].filter((e) => !(e.labels?.length || e.getAttribute('aria-label'))).map((e) => e.id || e.type));
    assert.deepEqual(unlabeled, []);
    assert.equal(await p.$$eval('.steps button', (b) => b.length), 13); assert.equal(await p.$eval('html', (e) => e.lang), 'en');
    await p.keyboard.press('Tab'); assert.ok(await p.evaluate(() => document.activeElement !== document.body), 'keyboard focus moves'); await p.close();
  });
});
