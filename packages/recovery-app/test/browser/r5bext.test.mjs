// R5b real-Chromium evidence for "Pay with my existing wallet" (external-wallet submission) in the ordinary-user interface. The "wallet" is a mock EIP-1193 provider whose eth_sendTransaction is handed to the
// HARNESS, which REALLY signs and sends it to the dev chain (own geth, REAL EntryPoint v0.9, own REAL Rundler for the bundler fallback). All persistent storage APIs are trapped on every page.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createWalletClient, http, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { T, L, R, access, choose, find, signLocal, visible, vtext, waitInner, waitVisible } from './r5lib.mjs';
const E = T.E;

let fx, B, genesis, spyRpc, spyBundler; const RUN = Date.now().toString(36);
before(async () => {
  fx = await L.deployFixtures(); genesis = await L.genesisHash();
  spyRpc = T.startProxy(T.SPY_RPC_PORT, L.GETH); spyBundler = T.startProxy(T.SPY_BUNDLER_PORT, T.RUNDLER);
  B = await new L.Browser().start(); await L.sleep(800);
});
after(async () => { try { T.docker('start', T.RUNDLER_NAME); } catch { /* running */ } spyRpc?.close(); spyBundler?.close(); await B?.stop(); });
const reset = () => { spyRpc.hook = null; spyBundler.hook = null; spyRpc.clear(); spyBundler.clear(); };

/** the in-page wallet: EIP-6963 announcement; accounts, network and the fate of eth_sendTransaction are controlled by the harness (window.__w) */
const WALLET = (cfg) => {
  const calls = []; window.__calls = calls; const listeners = {}; window.__w = { accounts: cfg.accounts, chain: cfg.chain ?? '0x539', mode: 'ok' };
  const provider = {
    async request({ method, params }) {
      calls.push({ method, params });
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return window.__w.accounts;
      if (method === 'eth_chainId') return window.__w.chain;
      if (method === 'eth_sendTransaction') { try { return await window.__walletSend(params[0], window.__w.mode); } catch (e) { const m = /CODE:(-?\d+)/.exec(String(e.message)); throw Object.assign(new Error(String(e.message)), m ? { code: Number(m[1]) } : {}); } }
      throw new Error(`mock wallet: unsupported ${method}`);
    },
    on(ev, f) { (listeners[ev] ??= []).push(f); }, removeListener(ev, f) { listeners[ev] = (listeners[ev] ?? []).filter((x) => x !== f); },
  };
  window.__emit = (ev, v) => (listeners[ev] ?? []).forEach((f) => f(v));
  const info = { uuid: 'mock-ext', name: 'Mock Wallet', icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=', rdns: 'test.mock' };
  window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) })));
};
const walletKey = (label) => R.key(`ext/${RUN}/${label}`);
/** a page with the wallet (the init function receives its config), and the harness side that REALLY sends what the wallet is asked to send */
async function open(W, url = L.FILE_URL) {
  const p = await B.page(WALLET, { accounts: [W.address] }, [L.INIT_BLOBS, T.NO_STORAGE]); p.rec.posts = [];
  const wc = createWalletClient({ account: privateKeyToAccount(W.pk), chain: E.chain, transport: http(L.GETH) });
  p.sent = []; p.mode = 'ok';
  await p.exposeFunction('__walletSend', async (tx, mode) => {
    p.sent.push({ tx, mode });
    if (mode === 'reject') throw new Error('CODE:4001 User rejected the request');
    if (mode === 'error-no-send') throw new Error('CODE:-32603 Internal JSON-RPC error');
    const hash = await wc.sendTransaction({ to: tx.to, data: tx.data, value: BigInt(tx.value ?? '0x0'), gas: tx.gas ? BigInt(tx.gas) : undefined, maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
    if (mode === 'send-then-error') throw new Error('CODE:-32603 Internal JSON-RPC error');
    return hash;
  });
  await p.gotoGuided(url); return p;
}
const wset = (p, patch) => p.evaluate((x) => Object.assign(window.__w, x), patch);
const calls = (p) => p.evaluate(() => window.__calls.map((c) => c.method));
/** stages 1-3 and the review, up to the signing section (wallet submission is chosen and the wallet connected there) */
async function toSign(p, label, W, o = {}) {
  const K = R.key(`ext/${RUN}/${label}/auth`), Comp = R.key(`ext/${RUN}/${label}/comp`), Other = R.key(`ext/${RUN}/${label}/other`), Rep = R.key(`ext/${RUN}/${label}/rep`);
  const account = await R.newAccount(fx, `ext${RUN}${label}`, [K.address, Comp.address, Other.address]);
  assert.equal(await find(p, account, { rpc: spyRpc.url }), 'verified'); await access(p, K); await choose(p, Rep.address, [Comp.address]);
  await L.clickText(p, 'Continue to signing'); await waitVisible(p, '#sign-button');
  assert.match(await vtext(p, '#method-wallet-card'), /may forward that request/, 'the caveat is shown BEFORE the mode is chosen');
  await p.$eval('#method-wallet', (e) => e.click()); await waitVisible(p, '#s10-wallet-panel');
  if (!o.noConnect) { await R.clickVisible(p, 'Look for browser wallets'); await L.waitText(p, '#s10-wallet-panel', /Mock Wallet/); await R.clickVisible(p, 'Connect Mock Wallet'); await p.waitForSelector('#s10-ext-result', { timeout: 60000 }); }
  return { K, Comp, Other, Rep, account };
}
const resultReady = (p, v) => p.waitForFunction((x) => document.querySelector('#s10-ext-result')?.dataset.ready === x, { timeout: 60000, polling: 250 }, String(v));
async function toSubmit(p) { await waitVisible(p, '#g-sec-submit'); await p.waitForFunction(() => document.querySelector('#readiness-box .readiness')?.dataset.state === 'ready', { timeout: 90000 }); await waitVisible(p, '#gs-wallet'); await p.waitForFunction(() => !document.querySelector('#gs-ext-send') || !document.querySelector('#gs-ext-send').disabled || document.querySelector('#gs-wallet .notice.fail'), { timeout: 90000, polling: 250 }); }
const fundedWallet = async (label, fund = parseEther('1')) => { const k = walletKey(label); if (fund) await E.transfer(k.address, fund); return k; };

describe('(E1) external-wallet submission, ordinary-user interface (mock wallet that really sends)', () => {
  test('success: preflight before signing, exact request review, one request, reconcile to included, verified; the signature reaches only that request; no other wallet method', { timeout: 600000 }, async () => {
    reset(); const W = await fundedWallet('ok'); const p = await open(W);
    const x = await toSign(p, 'ok', W); await resultReady(p, true);
    assert.equal(await p.$eval('#sign-button', (e) => e.disabled), false); assert.deepEqual([...new Set(await calls(p))].sort(), ['eth_accounts', 'eth_chainId'], 'before signing the wallet saw only account/network queries (R6b: the mock wallet already shares its account, so eth_accounts answers and no connection prompt is requested)');
    assert.match(await vtext(p, '#s10-ext-submitter'), new RegExp(W.address.slice(2, 12), 'i'));
    assert.match(await signLocal(p, x.K.pk), /Signed\./);
    await toSubmit(p); await waitVisible(p, '#gs-ext-review');                  // the exact request is prepared and independently verified by itself
    const rv = await vtext(p, '#gs-ext-review'); assert.ok(rv.toLowerCase().includes(L.ENTRY_POINT.toLowerCase())); assert.match(rv, /Value\s*0 ETH/); assert.ok(rv.toLowerCase().includes(W.address.toLowerCase()));
    assert.match(await L.text(p, '#gs-ext-review'), /byte for byte/);
    assert.equal(p.sent.length, 0, 'nothing was requested from the wallet before the explicit send');
    await L.click(p, '#gs-ext-send'); await p.waitForFunction(() => document.querySelector('#gs-ext-submitted') || document.querySelector('#outcome-lead'), { timeout: 120000, polling: 250 }); assert.equal(p.sent.length, 1);
    assert.match(await L.text(p, '#gs-wallet'), /cannot re-send those exact bytes/);
    await waitInner(p, '#outcome-lead', /Recovery successful/, 240000);
    assert.deepEqual([await R.keyState(x.account, x.K.address), await R.keyState(x.account, x.Comp.address), await R.keyState(x.account, x.Rep.address), await R.keyState(x.account, x.Other.address)], [2, 2, 1, 1]);
    assert.deepEqual((await calls(p)).filter((m) => m === 'eth_sendTransaction').length, 1); assert.ok((await calls(p)).every((m) => ['eth_accounts', 'eth_chainId', 'eth_requestAccounts', 'eth_sendTransaction'].includes(m)));
    const sig = T.sigOf(await T.signedText(p)); assert.deepEqual(T.sigSightings(spyBundler, sig), [], 'the bundler never saw the signature'); assert.deepEqual(T.sigSightings(spyRpc, sig), []);
    const sentCall = await p.evaluate(() => window.__calls.filter((c) => c.method === 'eth_sendTransaction').map((c) => JSON.stringify(c.params))); assert.ok(sentCall[0].toLowerCase().includes(sig.slice(2, 40).toLowerCase()), 'the signature is inside that one request');
    assert.deepEqual(p.rec.errors, []); assert.deepEqual(await T.storageTouches(p), []); await p.close();
  });
  test('wrong provider network: not usable, signing disabled and the authority never asked; after switching the network in the wallet it becomes usable', { timeout: 400000 }, async () => {
    reset(); const W = await fundedWallet('net'); const p = await open(W); await wset(p, { chain: '0x1' });
    const x = await toSign(p, 'net', W); await resultReady(p, false);
    assert.match(await vtext(p, '#s10-ext-result'), /switch the network in your wallet/); assert.equal(await p.$eval('#sign-button', (e) => e.disabled), true); assert.match(await vtext(p, '#sign-gate-reasons'), /wallet cannot be used/);
    assert.deepEqual((await calls(p)).filter((m) => /sign|send/i.test(m)), []); assert.equal(await R.keyState(x.account, x.K.address), 1);
    await wset(p, { chain: '0x539' }); await L.click(p, '#s10-ext-check'); await resultReady(p, true); await p.waitForFunction(() => !document.querySelector('#sign-button').disabled, { timeout: 30000 }); await p.close();
  });
  test('delegated submitter (a real EIP-7702 delegation) is refused before signing; the same account as a recovery authority is refused too', { timeout: 400000 }, async () => {
    reset(); const W = await fundedWallet('deleg'); const wc = createWalletClient({ account: privateKeyToAccount(W.pk), chain: E.chain, transport: http(L.GETH) });
    const delegate = await E.deploy(E.artifact('SimpleBunkerModeAccount.sol', 'SimpleBunkerModeAccount'), [L.ENTRY_POINT]); const auth = await wc.signAuthorization({ contractAddress: delegate, chainId: 1337, nonce: await E.pub.getTransactionCount({ address: W.address }) });
    const t4 = await E.sendAuthorized([auth], W.address); assert.equal(t4.type, 'eip7702');
    const p = await open(W); const x = await toSign(p, 'deleg', W); await resultReady(p, false);
    assert.match(await vtext(p, '#s10-ext-result'), /DELEGATED|delegat/i); assert.equal(await p.$eval('#sign-button', (e) => e.disabled), true); await p.close();
    // separation: the wallet's account IS the account's own authority -> refused (no override)
    const K2 = walletKey('sep'); await E.transfer(K2.address, parseEther('1')); const p2 = await open(K2);
    const Comp = R.key(`ext/${RUN}/sep/comp`), Rep = R.key(`ext/${RUN}/sep/rep`); const account = await R.newAccount(fx, `ext${RUN}sep`, [K2.address, Comp.address]);
    assert.equal(await find(p2, account, { rpc: spyRpc.url }), 'verified'); await access(p2, K2); await choose(p2, Rep.address, [Comp.address]); await L.clickText(p2, 'Continue to signing'); await waitVisible(p2, '#sign-button');
    await p2.$eval('#method-wallet', (e) => e.click()); await R.clickVisible(p2, 'Look for browser wallets'); await L.waitText(p2, '#s10-wallet-panel', /Mock Wallet/); await R.clickVisible(p2, 'Connect Mock Wallet'); await p2.waitForSelector('#s10-ext-result', { timeout: 60000 });
    await resultReady(p2, false); assert.match(await vtext(p2, '#s10-ext-result'), /separation|authority/i); assert.equal(await p2.$eval('#sign-button', (e) => e.disabled), true); await p2.close(); void x;
  });
  test('insufficient funding: exact shortfall, recommendation rounded UP; sending exactly the recommended amount makes it usable', { timeout: 400000 }, async () => {
    reset(); const W = await fundedWallet('poor', 10n ** 12n); const p = await open(W); await toSign(p, 'poor', W); await resultReady(p, false);
    const t = await vtext(p, '#s10-ext-result'); const m = t.match(/Send at least ([0-9.]+) ETH to .* \(exactly ([0-9.]+) ETH is missing\)/); assert.ok(m, t);
    assert.ok(parseEther(m[1]) >= parseEther(m[2]), 'rounded UP, never down'); assert.equal(await p.$eval('#sign-button', (e) => e.disabled), true);
    await E.transfer(W.address, parseEther(m[1])); await L.click(p, '#s10-ext-check'); await resultReady(p, true); await p.close();
  });
  test('rejection in the wallet (4001) is reported as a wallet rejection (signature disclosed, may have been forwarded, not proof), no new signature is asked, and the SAME signed operation goes through the bundler', { timeout: 600000 }, async () => {
    reset(); const W = await fundedWallet('rej'); const p = await open(W); const x = await toSign(p, 'rej', W); await resultReady(p, true); await signLocal(p, x.K.pk);
    await toSubmit(p); await wset(p, { mode: 'reject' }); await waitVisible(p, '#gs-ext-review');
    { const rv = await vtext(p, '#gs-ext-review'); assert.match(rv, /Maximum fee of the recovery operation/); assert.match(rv, /Authorized by your recovery signature/); assert.match(rv, /Fee of the wallet transaction/); assert.match(rv, /Chosen by your wallet/); assert.match(rv, /feasibility check/); assert.doesNotMatch(rv, /Worst-case/i); assert.match(await vtext(p, '#gs-ext-max-userop-fee'), /\d ETH/); }
    await p.evaluate(() => { window.__w.mode = 'reject'; }); await L.click(p, '#gs-ext-send'); await waitVisible(p, '#gs-ext-rejected'); { const t = await vtext(p, '#gs-wallet'); assert.match(t, /wallet reports that you rejected/); assert.match(t, /already handed to the wallet/); assert.match(t, /may have been forwarded/); assert.match(t, /possibly exposed/); assert.match(t, /not proof that nothing was broadcast/); assert.match(t, /No transaction hash/); assert.match(t, /not asked for again/); assert.doesNotMatch(t, /Nothing was sent/); }
    assert.equal(await R.keyState(x.account, x.K.address), 1); assert.equal(await p.evaluate(() => document.querySelectorAll('#sign-button').length > 0), true);
    await R.clickVisible(p, 'Use another way to submit'); await L.click(p, '#gs-m-bundler'); await L.setValue(p, '#bundler-url', spyBundler.url); await p.waitForFunction(() => !document.querySelector('#send-bundler').disabled, { timeout: 60000 }); await L.click(p, '#send-bundler'); assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted');
    await waitInner(p, '#outcome-lead', /Recovery successful/, 240000); assert.equal(await R.keyState(x.account, x.Rep.address), 1);
    const pers = (await p.evaluate(() => window.__calls.map((c) => c.method))).filter((m) => /sign/i.test(m)); assert.deepEqual(pers, [], 'the wallet was never asked to sign anything for Bunker'); await p.close();
  });
  test('account changed after the review: the final guard refuses and nothing is requested; ambiguous outcome after a sent transaction is "still waiting", reconciled from the chain', { timeout: 700000 }, async () => {
    reset(); const W = await fundedWallet('chg'); const W2 = await fundedWallet('chg2'); const p = await open(W); const x = await toSign(p, 'chg', W); await resultReady(p, true); await signLocal(p, x.K.pk);
    await toSubmit(p); await waitVisible(p, '#gs-ext-review');
    await wset(p, { accounts: [W2.address] });     // the wallet switches account silently (no event) between the review and the send
    await L.click(p, '#gs-ext-send'); await waitVisible(p, '#gs-ext-refused'); assert.equal(p.sent.length, 0, 'nothing was requested from the wallet'); assert.match(await vtext(p, '#gs-wallet'), /account/i);
    await wset(p, { accounts: [W.address], mode: 'send-then-error' });
    await p.waitForFunction(() => !document.querySelector('#gs-ext-send').disabled, { timeout: 60000 }); await L.click(p, '#gs-ext-send'); await p.waitForFunction(() => document.querySelector('#gs-ext-ambiguous') || document.querySelector('#outcome-lead'), { timeout: 120000, polling: 250 }); assert.equal(p.sent.length, 1);
    await waitInner(p, '#outcome-lead', /Recovery successful/, 240000); await p.close();
  });
  test('ambiguous with nothing sent: not treated as failure; fallback to a bundler with the same signed operation; the page never claims retransmission', { timeout: 700000 }, async () => {
    reset(); const W = await fundedWallet('amb'); const p = await open(W); const x = await toSign(p, 'amb', W); await resultReady(p, true); await signLocal(p, x.K.pk);
    await toSubmit(p); await wset(p, { mode: 'error-no-send' }); await waitVisible(p, '#gs-ext-review'); await L.click(p, '#gs-ext-send'); await waitVisible(p, '#gs-ext-ambiguous'); assert.match(await vtext(p, '#gs-wallet'), /NOT a failure and NOT proof that nothing was sent/);
    await p.waitForSelector('#gs-ext-recon', { timeout: 60000 }); const t = await vtext(p, '#gs-wallet'); assert.match(t, /Another way to submit the same signed operation/); assert.match(t, /not asked for again/); assert.doesNotMatch(t, /retransmit(ted)? the (identical|exact)/i);
    await R.clickVisible(p, 'Use another way to submit'); await L.click(p, '#gs-m-bundler'); await L.setValue(p, '#bundler-url', spyBundler.url); await p.waitForSelector('#send-bundler:not([disabled])', { timeout: 60000 }); await L.click(p, '#send-bundler');
    assert.equal((await T.waitEvents(p, 1))[0].state, 'accepted'); await waitInner(p, '#outcome-lead', /Recovery successful/, 240000);
    assert.equal(await R.keyState(x.account, x.Rep.address), 1); assert.deepEqual(p.rec.errors.filter((e) => !/Failed to load resource/.test(e)), []); assert.deepEqual(await T.storageTouches(p), []); await p.close();
  });
});
