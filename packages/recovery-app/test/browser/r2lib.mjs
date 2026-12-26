// Helpers of the R2b browser suite: the dev-chain harness (it MAY sign and submit; the app may not), page drivers for steps 6-11, a recording RPC spy and an EIP-1193 signing mock.
import { execFileSync } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { keccak256, toHex } from 'viem';
import * as L from './lib.mjs';

process.env.BUNKER_REC_RPC = L.GETH;
export const E = await import('../../../../tests/recovery/e2e/lib.mjs');          // dev-chain harness shared with the library's own dev-chain tests (reads BUNKER_REC_RPC)
export const key = (label) => { const pk = keccak256(toHex(`bunker-recovery-app-r2b/${label}`)); return { ...privateKeyToAccount(pk), pk }; };
export const REP = 'fieldset[data-role="replacement"]', ADD = 'fieldset[data-role="addition"]';
export const st = (a) => a.slice(2, 10).toLowerCase();
export const keyState = (account, a) => E.keyState(account, a);
/** a fresh account on the harness factory with the given initial authorities and a native balance (the prefund is taken from it) */
export async function newAccount(fx, label, keys, fund = 10n ** 18n) {
  const { account } = await E.createAccount(fx.factory, keys, E.saltOf(`r2b/${label}`)); if (fund) await E.transfer(account, fund);
  return account;
}
/** the harness submits a SIGNED operation artifact (parsed JSON) through handleOps from the plain funded EOA; the app never submits */
export async function submitArtifact(art) {
  const o = art.operation; const op = { sender: o.sender, nonce: BigInt(o.nonce), callData: o.callData, verificationGasLimit: BigInt(o.verificationGasLimit), callGasLimit: BigInt(o.callGasLimit), preVerificationGas: BigInt(o.preVerificationGas), maxFeePerGas: BigInt(o.maxFeePerGas), maxPriorityFeePerGas: BigInt(o.maxPriorityFeePerGas) };
  return E.submitOps([E.packOp(op, o.signature)]);
}
export const opBlob = (blobs, signed) => { const b = blobs.filter((x) => x.type === 'application/json' && x.text.includes('"bunker-recovery-operation/1"')); const x = [...b].reverse().find((y) => signed ? JSON.parse(y.text).operation.signature : !JSON.parse(y.text).operation.signature); return x?.text; };

// ---- page drivers -------------------------------------------------------------------------------------------------------------------------
export const sel = (p, s) => p.$eval(s, (e) => e.textContent);
export async function inspectAccount(p, fx, genesis, account, o = {}) {
  await L.checkAccount(p, { account, factory: fx.factory, genesis, ...(o.check ?? {}) });
  if (o.pk) { await L.goto(p, 3); await L.setValue(p, '#pk', o.pk); await L.clickText(p, 'Use this key (read its address only)'); await L.waitText(p, '#m-key', /controls 0x/); }
  await L.goto(p, 4); await L.clickText(p, 'Discover authorities (reads'); await L.waitText(p, 'section[aria-labelledby="step-h-3"]', /Authorities examined at block/);
}
export async function chooseAction(p, which = 'secure') { await L.goto(p, 6); await L.click(p, `#act-${which}`); }
export async function chooseAuthenticator(p, addr, kind) { await L.goto(p, 7); await L.click(p, `#auth-${st(addr)}-${kind}`); }
export async function pasteReplacement(p, addr, o = {}) {
  const scope = o.scope ?? REP;
  await p.$eval(`${scope} input[id$="-m-pasted"]`, (e) => e.click());
  await p.$eval(`${scope} input[id$="-addr"]`, (e, v) => { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); }, addr);
  if (o.stated !== false) await p.$eval(`${scope} input[id$="-stated"]`, (e) => { if (!e.checked) e.click(); });
  await p.evaluate((s) => [...document.querySelectorAll(`${s} button`)].find((b) => b.textContent.includes('Check and use this address')).click(), scope);
  await L.waitText(p, `${scope} .chooser-body`, /Passes the checks|Not eligible/);
}
export async function build(p) { await L.clickText(p, 'Build and check the plan'); await p.waitForFunction(() => /The plan passed the planner|The plan was refused|Check the account|Something went wrong|Cannot continue|Choose the authenticating authority first/.test(document.querySelector('section[aria-labelledby="step-h-7"]').innerText), { timeout: 90000, polling: 300 }); return L.stepText(p, 8); }
export async function toReview(p) { await L.goto(p, 9); await L.waitText(p, 'section[aria-labelledby="step-h-8"]', /Independent verification|FAILED/, 60000); return L.stepText(p, 9); }
export async function toSign(p) { await L.clickText(p, 'Continue to signing'); }
export async function signButtonWait(p, re, timeout = 90000) { await L.waitText(p, '#sign-outcome', re, timeout); return L.text(p, '#sign-outcome'); }

// ---- an RPC spy between the page and geth: records every request body (and answers like geth, with CORS) -------------------------------------------------
export function startSpy(port) {
  const bodies = [];
  const s = createServer((req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
      const body = Buffer.concat(chunks); bodies.push(body.toString('utf8'));
      const up = httpRequest(L.GETH, { method: 'POST', headers: { 'content-type': 'application/json' } }, (ur) => { res.writeHead(ur.statusCode, { ...cors, 'content-type': 'application/json' }); ur.pipe(res); });
      up.end(body);
    });
  }).listen(port, '127.0.0.1');
  const methods = () => bodies.flatMap((b) => { try { const j = JSON.parse(b); return (Array.isArray(j) ? j : [j]).map((x) => x.method); } catch { return []; } });
  return { url: `http://127.0.0.1:${port}`, bodies, methods, close: () => s.close() };
}
export const readUpload = (B, name, text) => B.writeShared(name, text);
export const pyCheck = (file, password, address) => execFileSync('python3', [join(L.REPO, 'scripts/check_keystore_python.py'), file, password, address], { env: { ...process.env, PYTHONPATH: '/tmp/pydeps' }, encoding: 'utf8' });
export const readFile = (f) => readFileSync(f, 'utf8');

// ---- more drivers ------------------------------------------------------------------------------------------------------------------------------
/** account checked, key imported (step 3), discovered, authority chosen, pasted replacement, retirements, plan built: returns the step-8 text */
export async function walkToPlan(p, fx, genesis, o) {
  await inspectAccount(p, fx, genesis, o.account, { pk: o.pk, check: o.check });
  await chooseAction(p, o.mode ?? 'secure');
  await chooseAuthenticator(p, o.auth, o.kind ?? 'private-key');
  await L.goto(p, 8);
  await pasteReplacement(p, o.rep);
  for (const [i, a] of (o.additions ?? []).entries()) { await L.clickText(p, 'Add another authority'); await p.waitForFunction((n) => document.querySelectorAll('fieldset[data-role="addition"]').length > n, {}, i); await pasteReplacement(p, a, { scope: `${ADD}:nth-of-type(${i + 1})` }); }
  for (const r of o.retire ?? []) await L.click(p, `#ret-${st(r)}`);
  return build(p);
}
export async function signLocally(p, pk) { await L.setValue(p, '#sign-pk', pk); await L.click(p, '#sign-button'); return signButtonWait(p, /Signed\.|Uncertain outcome|Declined|refused/); }
export async function saveSigned(p) { await L.goto(p, 13); await p.evaluate(() => { const b = [...document.querySelectorAll('button')].filter((x) => x.textContent.includes('Download the signed operation')); b[b.length - 1].click(); }); return opBlob(await L.blobs(p), true); }
export const WALLET = (cfg) => {
  const calls = []; window.__mockCalls = calls; const listeners = {}; let accounts = cfg.accounts; window.__mode = 'ok';
  const BANNED = ['eth_sign', 'eth_signTypedData', 'eth_signTypedData_v3', 'eth_signTypedData_v4', 'eth_sendTransaction', 'eth_sendRawTransaction', 'wallet_switchEthereumChain', 'eth_signTransaction', 'eth_sendUserOperation'];
  const emit = (ev, v) => { if (ev === 'accountsChanged') accounts = v; (listeners[ev] ?? []).forEach((f) => f(v)); };
  const provider = {
    async request({ method, params }) {
      calls.push({ method, params });
      if (BANNED.includes(method)) { window.__banned = (window.__banned ?? []).concat(method); throw Object.assign(new Error('mock: forbidden method'), { code: 4001 }); }
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return accounts;
      if (method === 'eth_chainId') return '0x539';
      if (method === 'personal_sign') {
        const mode = window.__mode;
        if (mode === '4001') throw Object.assign(new Error('User rejected the request'), { code: 4001 });
        if (mode === 'error') throw Object.assign(new Error('internal'), { code: -32603 });
        if (mode === 'garbage') return `0x${'ab'.repeat(200)}`;
        if (mode === 'account-change') { const sig = await window.__harnessSign(params[1], params[0], 'normal'); emit('accountsChanged', [cfg.other]); return sig; }
        return window.__harnessSign(params[1], params[0], mode === 'high-s' ? 'high-s' : 'normal');
      }
      throw new Error(`mock: unsupported ${method}`);
    },
    on(ev, f) { (listeners[ev] ??= []).push(f); }, removeListener(ev, f) { listeners[ev] = (listeners[ev] ?? []).filter((x) => x !== f); },
  };
  window.__emit = emit; window.__setMode = (m) => { window.__mode = m; };
  const info = { uuid: 'mock-1', name: 'Mock Wallet', icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=', rdns: 'test.mock' };
  window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) })));
};
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
/** the host-side signer behind the mock wallet (the key stays in the harness) */
export function harnessSigner(keys) {
  return async (address, msgHex, variant) => {
    const k = keys.find((x) => x.address.toLowerCase() === address.toLowerCase()); if (!k) throw new Error('mock wallet: unknown account');
    const sig = await k.signMessage({ message: { raw: msgHex } });
    if (variant !== 'high-s') return sig;
    const r = sig.slice(2, 66), s = BigInt(`0x${sig.slice(66, 130)}`), v = parseInt(sig.slice(130), 16);
    return `0x${r}${(N - s).toString(16).padStart(64, '0')}${(v === 27 ? 28 : 27).toString(16)}`;
  };
}
export async function walletPage(B, keys, accounts, other) {
  const p = await B.page(WALLET, { accounts, other }, [L.INIT_BLOBS]); await p.exposeFunction('__harnessSign', harnessSigner(keys)); return p;
}
export async function connectWallet(p) { await L.goto(p, 3); await L.clickText(p, 'Look for browser wallets'); await L.waitText(p, '#m-wallet', /Mock Wallet/); await L.clickText(p, 'Connect Mock Wallet'); await L.waitText(p, '#m-wallet', /Active authority of this account/); }
export const mockCalls = (p) => p.evaluate(() => window.__mockCalls.map((c) => c.method));
/** clicks the first VISIBLE button containing the label (steps are hidden panels: the first match in the DOM may belong to another step) */
export const clickVisible = (p, label) => p.evaluate((t) => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes(t) && x.offsetParent !== null); if (!b) throw new Error(`no visible button "${t}"`); b.click(); }, label);
