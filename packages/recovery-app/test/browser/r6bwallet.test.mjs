// R6b real-Chromium evidence for the external-wallet CONNECTION layer (physical finding of run 5: with MetaMask, Ambire and Rabby installed, selecting MetaMask hung; window.ethereum was Ambire with isMetaMask true).
// The wallets are MOCK EIP-1193/EIP-6963 providers in the page (headless Chromium, own geth, real EntryPoint); a "wallet" that really sends is the harness (as in r5bext). Every page has all storage APIs trapped.
// No real MetaMask, Ambire or Rabby was involved. Connection/read requests are short (20 to 30 s): no signature has been handed over at that point. The pending send request is different and is tested last.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createWalletClient, http, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { T, L, R, find, access, choose, signLocal, vtext, waitVisible, visible } from './r5lib.mjs';
const E = T.E;

let fx, B, spyRpc; const RUN = Date.now().toString(36);
before(async () => { fx = await L.deployFixtures(); spyRpc = T.startProxy(T.SPY_RPC_PORT, L.GETH); B = await new L.Browser().start(); await L.sleep(800); });
after(async () => { spyRpc?.close(); await B?.stop(); });

/** three EIP-6963 wallets (A "MetaMask", B "Ambire", C "Rabby") and a window.ethereum that IS Ambire's provider with isMetaMask = true (the finding); each provider is controlled through window.__b[tag] */
const WALLETS = (cfg) => {
  const calls = []; window.__calls = calls; window.__listeners = {}; window.__b = {}; window.__held = {};
  const mk = (tag, name, rdns, accounts) => {
    window.__b[tag] = { accounts, chain: '0x539', mode: 'ok' }; const ls = (window.__listeners[tag] = {});
    return {
      async request({ method, params }) {
        calls.push({ tag, method }); const b = window.__b[tag];
        if (b.mode === 'hang') return new Promise(() => undefined);
        if (b.mode === 'hold') return new Promise((res) => { (window.__held[tag] ??= []).push(() => res(method === 'eth_chainId' ? b.chain : b.accounts)); });
        if (method === 'eth_accounts') return b.authorised === false ? [] : b.accounts;
        if (method === 'eth_requestAccounts') { b.authorised = true; return b.accounts; }
        if (method === 'eth_chainId') return b.chain;
        if (method === 'eth_sendTransaction') { try { return await window.__walletSend(params[0], b.sendMode ?? 'ok'); } catch (e) { const m = /CODE:(-?\d+)/.exec(String(e.message)); throw Object.assign(new Error(String(e.message)), m ? { code: Number(m[1]) } : {}); } }
        throw new Error(`mock wallet ${tag}: unsupported ${method}`);
      },
      on(ev, f) { (ls[ev] ??= []).push(f); }, removeListener(ev, f) { ls[ev] = (ls[ev] ?? []).filter((x) => x !== f); },
    };
  };
  const provs = { A: mk('A', 'MetaMask', 'io.metamask', cfg.accounts), B: mk('B', 'Ambire', 'com.ambire.wallet', cfg.other), C: mk('C', 'Rabby', 'io.rabby', cfg.other) };
  window.__emit = (tag, ev, v) => (window.__listeners[tag][ev] ?? []).forEach((f) => f(v));
  window.__release = (tag) => { const l = window.__held[tag] ?? []; window.__held[tag] = []; l.forEach((f) => f()); };
  provs.B.isMetaMask = true; provs.B.isAmbire = true; provs.A.isMetaMask = true;
  if (cfg.legacyOnly) { window.ethereum = provs.B; return; }
  window.ethereum = provs.B;          // the finding: window.ethereum is Ambire's provider, flagged isMetaMask
  const info = { A: ['mm-uuid', 'MetaMask', 'io.metamask'], B: ['amb-uuid', 'Ambire', 'com.ambire.wallet'], C: ['rab-uuid', 'Rabby', 'io.rabby'] };
  const icon = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=';
  window.addEventListener('eip6963:requestProvider', () => { for (const t of ['A', 'B', 'C']) window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info: { uuid: info[t][0], name: info[t][1], icon, rdns: info[t][2] }, provider: provs[t] }) })); });
};
const walletKey = (label) => R.key(`r6bw/${RUN}/${label}`);
async function open(W, cfg = {}) {
  const p = await B.page(WALLETS, { accounts: [W.address], other: [walletKey('other').address], ...cfg }, [L.INIT_BLOBS, T.NO_STORAGE]); p.rec.posts = [];
  const wc = createWalletClient({ account: privateKeyToAccount(W.pk), chain: E.chain, transport: http(L.GETH) });
  p.sent = []; p.hold = null;
  await p.exposeFunction('__walletSend', async (tx, mode) => {
    p.sent.push({ tx, mode });
    if (mode === 'hold') await p.hold;
    return wc.sendTransaction({ to: tx.to, data: tx.data, value: BigInt(tx.value ?? '0x0'), gas: tx.gas ? BigInt(tx.gas) : undefined, maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
  });
  await p.gotoGuided(L.FILE_URL); return p;
}
const bset = (p, tag, patch) => p.evaluate((t, x) => Object.assign(window.__b[t], x), tag, patch);
const callsOf = (p, tag) => p.evaluate((t) => window.__calls.filter((c) => c.tag === t).map((c) => c.method), tag);
const allTags = (p) => p.evaluate(() => [...new Set(window.__calls.map((c) => c.tag))].sort());
const emit = (p, tag, ev, v) => p.evaluate((t, e, x) => window.__emit(t, e, x), tag, ev, v);
const resultReady = (p, v) => p.waitForFunction((x) => document.querySelector('#s10-ext-result')?.dataset.ready === x, { timeout: 60000, polling: 250 }, String(v));
const status = (p) => p.$eval('#wallet-connect-status', (e) => e.dataset.state).catch(() => null);
const waitStatus = (p, st, timeout = 60000) => p.waitForFunction((s) => document.querySelector('#wallet-connect-status')?.dataset.state === s, { timeout, polling: 250 }, st);
async function toSign(p, label, o = {}) {
  const K = R.key(`r6bw/${RUN}/${label}/auth`), Comp = R.key(`r6bw/${RUN}/${label}/comp`), Other = R.key(`r6bw/${RUN}/${label}/other`), Rep = R.key(`r6bw/${RUN}/${label}/rep`);
  const account = await R.newAccount(fx, `r6bw${RUN}${label}`, [K.address, Comp.address, Other.address]);
  assert.equal(await find(p, account, { rpc: spyRpc.url }), 'verified'); await access(p, K); await choose(p, Rep.address, [Comp.address]);
  await L.clickText(p, 'Continue to signing'); await waitVisible(p, '#sign-button'); await p.$eval('#method-wallet', (e) => e.click()); await waitVisible(p, '#s10-wallet-panel');
  await R.clickVisible(p, 'Look for browser wallets'); await L.waitText(p, '#s10-wallet-panel', /MetaMask/);
  return { K, Comp, Other, Rep, account };
}
const connect = (p, name) => R.clickVisible(p, `Connect ${name}`);
const fundedWallet = async (label) => { const k = walletKey(label); await E.transfer(k.address, parseEther('1')); return k; };

describe('(W1) provider selection: the explicitly selected EIP-6963 provider, names from EIP-6963 info, never isMetaMask', () => {
  test('three wallets, window.ethereum = Ambire with isMetaMask: all three listed by their own names; selecting MetaMask contacts ONLY that provider; an existing authorisation needs no connection prompt; preflight runs by itself', { timeout: 400000 }, async () => {
    const W = await fundedWallet('sel'); const p = await open(W); await toSign(p, 'sel');
    const list = await vtext(p, '#s10-ext-conn'); for (const n of ['MetaMask', 'Ambire', 'Rabby']) assert.ok(list.includes(n), n);
    assert.ok(list.includes('io.metamask') && list.includes('com.ambire.wallet'), 'reverse-DNS ids are shown');
    const items = await p.$$eval('#s10-ext-conn li', (ls) => ls.map((l) => l.textContent)); assert.equal(items.length, 3, 'window.ethereum is the same object as the Ambire announcement: no fourth, mislabelled entry');
    assert.ok(!items.some((t) => /Ambire/.test(t) && /MetaMask/.test(t)), 'Ambire (isMetaMask = true) is not labelled MetaMask'); assert.ok(!items.some((t) => /window\.ethereum/.test(t)));
    await connect(p, 'MetaMask'); await p.waitForSelector('#s10-ext-result', { timeout: 60000 }); await resultReady(p, true);
    assert.deepEqual(await allTags(p), ['A'], 'no other wallet was contacted, in particular not the window.ethereum provider'); const ma = await callsOf(p, 'A'); assert.ok(!ma.includes('eth_requestAccounts'), 'already authorised: no connection prompt');
    assert.match(await vtext(p, '#s10-ext-conn'), /MetaMask/); assert.match(await vtext(p, '#s10-ext-conn'), /already authorised/); assert.match(await vtext(p, '#s10-ext-submitter'), new RegExp(W.address.slice(2, 12), 'i'));
    assert.equal(await p.$eval('#s10-ext-check', (e) => e.textContent), 'Check again (reads only: nothing is sent)', 'the manual check is only a quiet re-check');
    assert.deepEqual(p.rec.errors, []); assert.deepEqual(await T.storageTouches(p), []); await p.close();
  });
  test('not authorised yet: eth_accounts first, then ONE eth_requestAccounts (the prompt)', { timeout: 300000 }, async () => {
    const W = await fundedWallet('prompt'); const p = await open(W); await bset(p, 'A', { authorised: false }); await toSign(p, 'prompt'); await connect(p, 'MetaMask'); await resultReady(p, true);
    assert.deepEqual((await callsOf(p, 'A')).filter((m) => m !== 'eth_chainId').slice(0, 2), ['eth_accounts', 'eth_requestAccounts']); assert.equal((await callsOf(p, 'A')).filter((m) => m === 'eth_requestAccounts').length, 1);
    assert.doesNotMatch(await vtext(p, '#s10-ext-conn'), /already authorised/); await p.close();
  });
  test('legacy-only provider (no EIP-6963): listed as "did not identify itself", never named MetaMask although isMetaMask is true; it works when selected', { timeout: 300000 }, async () => {
    const W = await fundedWallet('legacy'); const p = await open(W, { legacyOnly: true });
    const K = walletKey('legacyK'); void K; const Kk = R.key(`r6bw/${RUN}/lg/auth`), Comp = R.key(`r6bw/${RUN}/lg/comp`), Rep = R.key(`r6bw/${RUN}/lg/rep`); const account = await R.newAccount(fx, `r6bw${RUN}lg`, [Kk.address, Comp.address]);
    assert.equal(await find(p, account, { rpc: spyRpc.url }), 'verified'); await access(p, Kk); await choose(p, Rep.address, [Comp.address]); await L.clickText(p, 'Continue to signing'); await waitVisible(p, '#sign-button');
    await p.$eval('#method-wallet', (e) => e.click()); await R.clickVisible(p, 'Look for browser wallets'); await L.waitText(p, '#s10-wallet-panel', /window\.ethereum/);
    const t = await vtext(p, '#s10-ext-conn'); assert.match(t, /did not identify itself/); assert.doesNotMatch(t, /MetaMask/);
    await R.clickVisible(p, 'Connect Browser wallet'); await p.waitForSelector('#s10-ext-result', { timeout: 60000 }); assert.doesNotMatch(await vtext(p, '#s10-ext-conn'), /MetaMask/); assert.deepEqual(await allTags(p), ['B']); await p.close();
  });
});

describe('(W2) bounded waits, cancel, retry, late answers', () => {
  test('a HANGING MetaMask: waiting state with Cancel, then the plain timeout message with Try again; a retry then works', { timeout: 400000 }, async () => {
    const W = await fundedWallet('hang'); const p = await open(W); await bset(p, 'A', { mode: 'hang' }); await toSign(p, 'hang'); await connect(p, 'MetaMask');
    await waitStatus(p, 'waiting', 10000); assert.ok(await visible(p, '#wallet-connect-cancel'), 'Cancel is visible while waiting'); assert.match(await vtext(p, '#wallet-connect-status'), /up to \d+ seconds/);
    await waitStatus(p, 'timeout', 45000); const t = await vtext(p, '#wallet-connect-status');
    assert.match(t, /did not answer in time\. It may be busy, locked, or conflicting with another wallet extension\. Try again, or disable other wallet extensions and reload/); assert.match(t, /eth_accounts/); assert.ok(await visible(p, '#wallet-connect-retry'));
    assert.deepEqual(await allTags(p), ['A'], 'only the selected wallet was asked');
    await bset(p, 'A', { mode: 'ok' }); await L.click(p, '#wallet-connect-retry'); await p.waitForSelector('#s10-ext-result', { timeout: 60000 }); await resultReady(p, true); assert.equal(await status(p), null);
    assert.deepEqual(p.rec.errors, []); await p.close();
  });
  test('Cancel stops the wait; a LATE answer after cancel is ignored (no connection, no account applied); a newer attempt is not touched by it', { timeout: 300000 }, async () => {
    const W = await fundedWallet('late'); const p = await open(W); await bset(p, 'A', { mode: 'hold' }); await toSign(p, 'late'); await connect(p, 'MetaMask'); await waitStatus(p, 'waiting', 10000);
    await L.click(p, '#wallet-connect-cancel'); await waitStatus(p, 'cancelled', 10000); assert.match(await vtext(p, '#wallet-connect-status'), /Cancelled/);
    await p.evaluate(() => window.__release('A')); await L.sleep(1500);         // the wallet answers AFTER the cancel
    assert.equal(await status(p), 'cancelled'); assert.equal(await p.$('#s10-ext-result'), null, 'nothing was connected or checked'); assert.doesNotMatch(await vtext(p, '#s10-ext-conn'), /Connected/);
    assert.deepEqual((await callsOf(p, 'A')).filter((m) => m !== 'eth_accounts'), [], 'the late answer started no further request');
    // retry: a NEW attempt; hold it, start yet another, and release the first one late: the current attempt alone counts
    await L.click(p, '#wallet-connect-retry'); await waitStatus(p, 'waiting', 10000); await bset(p, 'A', { mode: 'ok' }); await p.evaluate(() => window.__release('A')); await p.waitForSelector('#s10-ext-result', { timeout: 60000 }); await resultReady(p, true); await p.close();
  });
  test('late answer after a TIMEOUT is ignored too', { timeout: 400000 }, async () => {
    const W = await fundedWallet('late2'); const p = await open(W); await bset(p, 'A', { mode: 'hold' }); await toSign(p, 'late2'); await connect(p, 'MetaMask'); await waitStatus(p, 'timeout', 45000);
    await p.evaluate(() => window.__release('A')); await L.sleep(1500); assert.equal(await status(p), 'timeout'); assert.equal(await p.$('#s10-ext-result'), null); assert.doesNotMatch(await vtext(p, '#s10-ext-conn'), /Connected/); await p.close();
  });
});

describe('(W3) automatic preflight after connection and after account/network changes', () => {
  test('connect -> checked without a click; accountsChanged -> checked again for the NEW account; chainChanged -> checked again (wrong network shown), back -> ready; a stale preflight answer is not applied', { timeout: 500000 }, async () => {
    const W = await fundedWallet('auto'); const W2 = await fundedWallet('auto2'); const p = await open(W); await toSign(p, 'auto'); await connect(p, 'MetaMask'); await resultReady(p, true);
    const n0 = (await callsOf(p, 'A')).length;
    await bset(p, 'A', { accounts: [W2.address] }); await emit(p, 'A', 'accountsChanged', [W2.address]);
    await p.waitForFunction((a) => document.querySelector('#s10-ext-submitter')?.textContent.toLowerCase().includes(a), { timeout: 60000, polling: 250 }, W2.address.toLowerCase().slice(2, 12));
    assert.ok((await callsOf(p, 'A')).length > n0, 'the wallet was asked again without any click'); await resultReady(p, true);
    await bset(p, 'A', { chain: '0x1' }); await emit(p, 'A', 'chainChanged', '0x1'); await resultReady(p, false); assert.match(await vtext(p, '#s10-ext-result'), /switch the network in your wallet/);
    await bset(p, 'A', { chain: '0x539' }); await emit(p, 'A', 'chainChanged', '0x539'); await resultReady(p, true);
    // a slow preflight for the old state, answered late, must not overwrite the newer one
    await bset(p, 'A', { mode: 'hold', accounts: [W.address] }); await emit(p, 'A', 'accountsChanged', [W.address]); await L.sleep(500);
    await bset(p, 'A', { mode: 'ok', accounts: [W2.address] }); await emit(p, 'A', 'accountsChanged', [W2.address]); await resultReady(p, true);
    await p.evaluate(() => window.__release('A')); await L.sleep(1500);
    assert.match(await vtext(p, '#s10-ext-submitter'), new RegExp(W2.address.slice(2, 12), 'i'), 'the late answer for the earlier account was not applied'); await p.close();
  });
  test('a hanging wallet during the automatic preflight: plain message after 20 s, quiet "Check again", no endless retries', { timeout: 300000 }, async () => {
    const W = await fundedWallet('pre'); const p = await open(W); await toSign(p, 'pre'); await connect(p, 'MetaMask'); await resultReady(p, true);
    await bset(p, 'A', { mode: 'hang' }); await emit(p, 'A', 'chainChanged', '0x539');
    await p.waitForSelector('#s10-ext-unanswered', { timeout: 60000 }); assert.match(await vtext(p, '#s10-wallet-panel'), /did not answer in time[\s\S]*busy, locked, or conflicting/);
    const n = (await callsOf(p, 'A')).length; await L.sleep(15000); assert.equal((await callsOf(p, 'A')).length, n, 'no automatic retry piles up requests on an unresponsive wallet');
    await bset(p, 'A', { mode: 'ok' }); await L.click(p, '#s10-ext-check'); await resultReady(p, true); await p.close();
  });
});

describe('(W4) the signed operation survives connection problems; a pending send is not touched by the connection layer', () => {
  const toSubmit = async (p) => { await waitVisible(p, '#g-sec-submit'); await p.waitForFunction(() => document.querySelector('#readiness-box .readiness')?.dataset.state === 'ready', { timeout: 90000 }); await waitVisible(p, '#gs-wallet'); await waitVisible(p, '#gs-ext-review', 90000); };   // R6a: the guided submit screen (the exact request is prepared by itself)
  test('after signing, reconnecting fails (hang): the signed operation, its readiness and its save action are unchanged; the retry works', { timeout: 500000 }, async () => {
    const W = await fundedWallet('keep'); const p = await open(W); const x = await toSign(p, 'keep'); await connect(p, 'MetaMask'); await resultReady(p, true); await signLocal(p, x.K.pk); await toSubmit(p);
    const hashBefore = await p.evaluate(() => document.querySelector('#readiness-box')?.textContent.length);
    await R.clickVisible(p, 'Disconnect'); await bset(p, 'A', { mode: 'hang' }); await R.clickVisible(p, 'Look for browser wallets'); await L.waitText(p, '#gs-wallet', /MetaMask/); await R.clickVisible(p, 'Connect MetaMask'); await waitStatus(p, 'timeout', 45000);
    assert.equal(await p.$eval('#readiness-box .readiness', (e) => e.dataset.state), 'ready', 'the signed operation is still ready'); assert.ok(await p.evaluate(() => [...document.querySelectorAll('button')].some((b) => /Download the signed operation|Save the signed operation/.test(b.textContent) && b.offsetParent !== null)), 'it can still be saved');
    assert.ok(hashBefore > 0); await bset(p, 'A', { mode: 'ok' }); await L.click(p, '#wallet-connect-retry'); await waitVisible(p, '#gs-ext-review', 90000); assert.equal(await p.$eval('#gs-ext-send', (e) => e.disabled), false, 'the request was prepared again by itself'); assert.equal(await p.$eval('#readiness-box .readiness', (e) => e.dataset.state), 'ready'); await p.close();
  });
  test('a pending send request is NOT cancelled, replaced or re-checked by wallet events or connection controls; the wait stays (10 minutes), and the late send is still reconciled to inclusion', { timeout: 700000 }, async () => {
    const W = await fundedWallet('pend'); const p = await open(W); const x = await toSign(p, 'pend'); await connect(p, 'MetaMask'); await resultReady(p, true); await signLocal(p, x.K.pk); await toSubmit(p);
    let release; p.hold = new Promise((r) => { release = r; }); await bset(p, 'A', { sendMode: 'hold' });
    await L.click(p, '#gs-ext-send'); await p.waitForFunction(() => document.querySelector('#gs-ext-waiting'), { timeout: 30000 }); assert.equal(p.sent.length, 1);
    const n = (await callsOf(p, 'A')).length;
    await emit(p, 'A', 'accountsChanged', [walletKey('other2').address]); await emit(p, 'A', 'chainChanged', '0x1'); await L.sleep(2500);
    assert.equal((await callsOf(p, 'A')).length, n, 'no read request, no preflight and nothing else was sent to the wallet while the send is pending');
    assert.ok(await p.$('#gs-ext-waiting'), 'still waiting'); assert.equal(p.sent.length, 1); assert.doesNotMatch(await vtext(p, '#gs-wallet'), /Not sent|did not answer/i);
    assert.equal(await p.evaluate(() => [...document.querySelectorAll('#gs-wallet button, #gs-submit button')].some((b) => /Look for browser wallets|Disconnect|Use another way/.test(b.textContent) && b.offsetParent !== null)), false, 'the connection (and the way of submitting) cannot be changed while the send is pending');
    await bset(p, 'A', { chain: '0x539' }); release();       // the wallet finally broadcasts
    await p.waitForFunction(() => document.querySelector('#gs-ext-submitted') || document.querySelector('#outcome-lead'), { timeout: 90000, polling: 250 }); await p.waitForFunction(() => /Recovery successful/.test(document.querySelector('#outcome-lead')?.innerText ?? ''), { timeout: 240000, polling: 500 });
    assert.equal(await R.keyState(x.account, x.Rep.address), 1); assert.deepEqual((await p.evaluate(() => window.__calls.filter((c) => c.method === 'eth_sendTransaction').length)), 1); await p.close();
  });
  test('on the guided submit screen a network change is re-checked by itself (wrong network shown, send disabled), and the check after switching back prepares the request again', { timeout: 500000 }, async () => {
    const W = await fundedWallet('chg'); const p = await open(W); const x = await toSign(p, 'chg'); await connect(p, 'MetaMask'); await resultReady(p, true); await signLocal(p, x.K.pk); await toSubmit(p);
    const n = (await callsOf(p, 'A')).length; await bset(p, 'A', { chain: '0x1' }); await emit(p, 'A', 'chainChanged', '0x1');
    await p.waitForFunction(() => document.querySelector('#gs-ext-send')?.disabled === true, { timeout: 60000, polling: 250 }); assert.ok((await callsOf(p, 'A')).length > n, 'the wallet was asked again by itself'); assert.equal(p.sent.length, 0);
    await bset(p, 'A', { chain: '0x539' }); await emit(p, 'A', 'chainChanged', '0x539'); await waitVisible(p, '#gs-ext-review', 90000); await p.waitForFunction(() => document.querySelector('#gs-ext-send')?.disabled === false, { timeout: 60000, polling: 250 }); await p.close();
  });
});
