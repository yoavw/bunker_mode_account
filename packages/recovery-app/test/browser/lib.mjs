// Harness for the real-Chromium tests: own geth (bunker-geth-r1c, 127.0.0.1:8746), own headless Chromium in docker (remote debugging 9434), fixtures deployed by a
// harness that MAY sign (the app may not), a CORS-less proxy, the app's own serve.mjs, and request/console/CSP recording per page.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { concat, createPublicClient, createWalletClient, defineChain, encodeAbiParameters, encodeFunctionData, http, keccak256, pad, parseAbi, parseEther, toHex } from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import puppeteer from 'puppeteer-core';

const here = dirname(fileURLToPath(import.meta.url));
export const PKG = join(here, '..', '..');
export const REPO = join(PKG, '..', '..');
// ports and the Chromium container name can be overridden (BUNKER_TEST_*) so that several checkouts can run the suite side by side; the defaults are unchanged
const env = (n, d) => process.env[`BUNKER_TEST_${n}`] ?? d;
export const GETH = `http://127.0.0.1:${env('GETH_PORT', '8746')}`;
export const CDP_PORT = Number(env('CDP_PORT', '9434')), SERVE_PORT = Number(env('SERVE_PORT', '9435')), NOCORS_PORT = Number(env('NOCORS_PORT', '9436'));
export const MNEMONIC = 'test test test test test test test test test test test junk';
export const ENTRY_POINT = '0x433709009B8330FDa32311DF1C2AFA402eD8D009';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const FILE_URL = 'file:///app/dist/recovery.html', TEST_FILE_URL = 'file:///app/dist-test/recovery-test.html';
export const SERVE_URL = `http://127.0.0.1:${SERVE_PORT}/`;

// ---------------------------------------------------------------- chain fixtures (the harness signs; the app never does)
const chain = defineChain({ id: 1337, name: 'dev', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [GETH] } } });
const pub = createPublicClient({ chain, transport: http(GETH) });
const funder = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');   // public dev key, genesis-funded
const wallet = createWalletClient({ account: funder, chain, transport: http(GETH) });
const art = (name) => JSON.parse(readFileSync(join(REPO, 'contracts', 'out', `${name}.sol`, `${name}.json`), 'utf8'));
const send = async (data, to, value) => { const hash = await wallet.sendTransaction({ ...(to ? { to } : {}), data, gas: 8_000_000n, ...(value ? { value } : {}) }); const r = await pub.waitForTransactionReceipt({ hash }); if (r.status !== 'success') throw new Error('tx failed'); return r; };
const deploy = async (a, ctorTypes = [], args = []) => (await send(concat([a.bytecode.object, ctorTypes.length ? encodeAbiParameters(ctorTypes, args) : '0x']))).contractAddress;
export const bunkerAccount = (family, chainId, index, role, key) => mnemonicToAccount(MNEMONIC, { path: `m/44'/60'/${family}'/9999'/${chainId}'/${index}'/${role}'/${key}'` });
export const externalKey = privateKeyToAccount(keccak256(toHex('bunker-recovery-app-test/external-authority')));
const epAbi = parseAbi(['function getNonce(address,uint192) view returns (uint256)', 'function depositTo(address) payable', 'function getUserOpHash((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature) userOp) view returns (bytes32)',
  'function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops, address beneficiary)']);
const factoryAbi = parseAbi(['function createAccount(address[] initialKeys, bytes32 salt) returns (address)', 'function getAddress(address[] initialKeys, bytes32 salt) view returns (address)']);
const pack128 = (a, b) => concat([pad(toHex(a), { size: 16 }), pad(toHex(b), { size: 16 })]);
async function rotate(account, signer, next) {
  const callData = encodeFunctionData({ abi: parseAbi(['function rotateAndExecute(address next, (address target, uint256 value, bytes data)[] calls)']), functionName: 'rotateAndExecute', args: [next, []] });
  const op = { sender: account, nonce: await pub.readContract({ address: ENTRY_POINT, abi: epAbi, functionName: 'getNonce', args: [account, 0n] }), initCode: '0x', callData, accountGasLimits: pack128(1_500_000n, 500_000n), preVerificationGas: 100_000n, gasFees: pack128(1_000_000_000n, 3_000_000_000n), paymasterAndData: '0x', signature: '0x' };
  const hash = await pub.readContract({ address: ENTRY_POINT, abi: epAbi, functionName: 'getUserOpHash', args: [op] });
  op.signature = await signer.sign({ hash });                       // v 27/28: signs the hash itself (typed-data scheme of the contract)
  await send(encodeFunctionData({ abi: epAbi, functionName: 'handleOps', args: [[op], funder.address] }), ENTRY_POINT);
}
/** deploys implementation + factory + accounts with active, retired and external authorities; returns every address the tests assert on */
export async function deployFixtures() {
  const acc = art('SimpleBunkerModeAccount'), fac = art('BunkerAccountFactory');
  const impl = await deploy(acc, [{ type: 'address' }], [ENTRY_POINT]);
  const factory = await deploy(fac, [{ type: 'address' }], [impl]);
  const badImpl = await deploy(acc, [{ type: 'address' }], ['0x00000000000000000000000000000000000000aa']);   // same code, WRONG EntryPoint inside
  const badFactory = await deploy(fac, [{ type: 'address' }], [badImpl]);
  const E0 = bunkerAccount(0, 1337, 0, 0, 0), R0 = bunkerAccount(0, 1337, 0, 1, 0), R1 = bunkerAccount(0, 1337, 0, 1, 1), X = externalKey;
  const make = async (fct, keys, salt) => { const a = await pub.readContract({ address: fct, abi: factoryAbi, functionName: 'getAddress', args: [keys, salt] }); await send(encodeFunctionData({ abi: factoryAbi, functionName: 'createAccount', args: [keys, salt] }), fct); await send(encodeFunctionData({ abi: epAbi, functionName: 'depositTo', args: [a] }), ENTRY_POINT, parseEther('1')); return a; };
  const initial = [E0.address, R0.address, X.address];
  const main = await make(factory, initial, pad('0x01', { size: 32 }));
  await rotate(main, R0, R1.address);                               // R0 retired, R1 active
  const untrusted = await make(badFactory, [E0.address, X.address], pad('0x02', { size: 32 }));
  const fresh = await make(factory, [E0.address], pad('0x03', { size: 32 }));     // one active key only
  return { impl, factory, badImpl, badFactory, main, untrusted, fresh, E0: E0.address, R0: R0.address, R1: R1.address, X: X.address, noCode: '0x00000000000000000000000000000000000dead1', head: Number(await pub.getBlockNumber()) };
}

// ---------------------------------------------------------------- servers
/** a JSON-RPC forwarder to geth that sends NO CORS headers (like a default node) */
export function startNoCorsProxy() {
  const requests = [];
  const s = createServer((req, res) => {
    requests.push(req.method);
    if (req.method !== 'POST') { res.writeHead(204); res.end(); return; }   // preflight answered without Access-Control-Allow-Origin
    const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
      const up = httpRequest(GETH, { method: 'POST', headers: { 'content-type': 'application/json' } }, (ur) => { res.writeHead(ur.statusCode, { 'content-type': 'application/json' }); ur.pipe(res); });
      up.end(Buffer.concat(chunks));
    });
  }).listen(NOCORS_PORT, '127.0.0.1');
  return { url: `http://127.0.0.1:${NOCORS_PORT}`, requests, close: () => s.close() };
}
export function startServe(extra = [], port = SERVE_PORT) {
  const p = spawn('node', [join(PKG, 'tools', 'serve.mjs'), '--port', String(port), '--file', join(PKG, 'dist', 'recovery.html'), ...extra], { stdio: 'ignore' });
  return { close: () => p.kill() };
}

// ---------------------------------------------------------------- Chromium (docker) and page recording
export class Browser {
  constructor() { this.shared = mkdtempSync(join(tmpdir(), 'r1c-shared-')); chmodSync(this.shared, 0o777); this.profile = mkdtempSync(join(tmpdir(), 'r1c-profile-')); chmodSync(this.profile, 0o777); this.name = env('CHROMIUM_NAME', 'bunker-chromium-r1c'); }
  async start() {
    execFileSync('docker', ['rm', '-f', this.name], { stdio: 'ignore' });
    spawnSync('docker', ['run', '-d', '--rm', '--name', this.name, '--network', 'host', '--shm-size=1g', '--user', `${process.getuid()}:${process.getgid()}`, '-e', 'HOME=/tmp',
      '-v', `${join(PKG, 'dist')}:/app/dist:ro`, '-v', `${join(PKG, 'dist-test')}:/app/dist-test:ro`, '-v', `${join(REPO, 'packages/recovery-core/test/fixtures')}:/fixtures:ro`, '-v', `${this.shared}:/shared`, '-v', `${this.profile}:/profile`,
      'bunker-chromium', '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${CDP_PORT}`, '--remote-allow-origins=*', '--user-data-dir=/profile', 'about:blank'], { encoding: 'utf8' });
    for (let i = 0; i < 60 && !this.b; i++) { try { this.b = await puppeteer.connect({ browserURL: `http://127.0.0.1:${CDP_PORT}`, defaultViewport: { width: 1000, height: 900 }, protocolTimeout: 180000 }); } catch { await sleep(500); } }
    if (!this.b) throw new Error('could not connect to Chromium');
    return this;
  }
  writeShared(name, text) { writeFileSync(join(this.shared, name), text); chmodSync(join(this.shared, name), 0o644); return `/shared/${name}`; }
  /** a new page with recording of requests, console errors, page errors, CSP violations; `init` runs before any page script (stubs, mocks, test config) */
  async page(init, arg, extra = []) {
    const p = await this.b.newPage();
    p.rec = { requests: [], errors: [], csp: [] };
    p.on('request', (r) => p.rec.requests.push(r.url()));
    p.on('pageerror', (e) => p.rec.errors.push(`pageerror: ${e}`));
    p.on('console', (m) => { if (m.type() === 'error') p.rec.errors.push(`console: ${m.text()}`); });
    await p.evaluateOnNewDocument(() => { window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`)); });
    // R5b: the ordinary-user (guided) view is the default; the existing suites target the 13-step workflow, which opens through the deep link #advanced. `p.gotoGuided` opens the default view.
    p.gotoGuided = p.goto.bind(p); const plainGoto = p.goto.bind(p);
    p.goto = (url, o) => plainGoto(typeof url === 'string' && !url.includes('#') ? `${url}#advanced` : url, o);
    for (const f of extra) await p.evaluateOnNewDocument(f);
    if (init) await p.evaluateOnNewDocument(init, ...(arg === undefined ? [] : [arg]));
    return p;
  }
  async stop() { try { await this.b?.disconnect(); } catch {} execFileSync('docker', ['stop', '-t', '2', this.name], { stdio: 'ignore' }); rmSync(this.profile, { recursive: true, force: true }); rmSync(this.shared, { recursive: true, force: true }); }
}
export const csp = (p) => p.evaluate(() => window.__csp);
// ---- small page driver (the page does not need to be in front: clicks go through the DOM)
export const click = (p, sel) => p.$eval(sel, (e) => e.click());
export const setValue = (p, sel, v) => p.$eval(sel, (e, val) => { e.value = val; e.dispatchEvent(new Event('input', { bubbles: true })); }, v);
export const text = (p, sel) => p.$eval(sel, (e) => e.textContent);
export const waitText = (p, sel, re, timeout = 60000) => p.waitForFunction((s, r) => new RegExp(r).test(document.querySelector(s)?.textContent ?? ''), { timeout, polling: 250 }, sel, re.source ?? String(re));
export const stepText = (p, n) => p.$eval(`section[aria-labelledby="step-h-${n - 1}"]`, (e) => e.innerText);
/** the text of a step INCLUDING collapsed sections (textContent) */
export const stepTextAll = (p, n) => p.$eval(`section[aria-labelledby="step-h-${n - 1}"]`, (e) => e.textContent);
export const goto = (p, n) => p.$$eval('.steps button', (bs, i) => bs[i].click(), n - 1);
/** fills step 1 and runs the check; resolves when step 2 shows a result or an error notice */
export async function checkAccount(p, o) {
  await goto(p, 1);
  await setValue(p, '#account', o.account); await setValue(p, '#chain', o.chain ?? '1337'); await setValue(p, '#rpc1', o.rpc ?? GETH);
  if (o.genesis) await setValue(p, '#genesis', o.genesis);
  if (o.factory) await setValue(p, '#factory', o.factory); if (o.rpc2) await setValue(p, '#rpc2', o.rpc2); if (o.family) await setValue(p, '#family', o.family); if (o.index) await setValue(p, '#index', o.index);
  await click(p, '#advanced-view .actions .primary');
  await p.waitForFunction(() => document.querySelector('section[aria-labelledby="step-h-1"]:not([hidden])') || document.querySelector('#step-h-0')?.closest('section')?.querySelector('.notice.fail'), { timeout: 60000, polling: 250 });
}
// R5b: both views live in the page; a button of the view that is currently hidden is never the one meant (panels of the visible view that are hidden individually still match, as before)
export const clickText = (p, label) => p.evaluate((t) => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes(t) && !x.closest('#guided-view[hidden], #advanced-view[hidden]')); if (!b) throw new Error(`no button "${t}"`); b.click(); }, label);
/** the guided view: the five stage buttons (stage 1 to 5) */
export const stage = (p, n) => p.$$eval('.stages button', (bs, i) => bs[i].click(), n - 1);
/** every PUBLIC file the page offered for download (Blob URLs), by type */
export const INIT_BLOBS = () => { const orig = URL.createObjectURL.bind(URL); window.__blobs = []; URL.createObjectURL = (b) => { const u = orig(b); if (b instanceof Blob && b.type !== 'text/javascript') window.__blobs.push(b); return u; }; };
export const blobs = (p) => p.evaluate(async () => Promise.all(window.__blobs.map(async (b) => ({ type: b.type, text: await b.text() }))));
export async function genesisHash() { const r = await fetch(GETH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: ['0x0', false] }) }); return (await r.json()).result.hash; }
