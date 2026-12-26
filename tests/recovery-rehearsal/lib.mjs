// Drivers shared by the rehearsals. Recovery side = the REAL standalone recovery.html in headless Chromium (docker) against the rehearsal dev chain (real EntryPoint v0.9) and a real Rundler.
// The recovery phase receives ONLY: account address, chain id, RPC url, the recovery artifact and the app. The wallet directory is unavailable (see wallet.lockAway); the harness asserts it.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as T from '../../packages/recovery-app/test/browser/r3lib.mjs';
import * as W from './wallet.mjs';
export const { L, R, E } = T; export { T, W };
export const RPC = L.GETH, BUNDLER = T.RUNDLER;
export const sleep = L.sleep;

/** a page of the PRODUCTION artifact (or the TEST build with hardware doubles when `hw` is given); storage APIs trapped; blobs and POSTs recorded */
export async function openApp(B, { hw, url } = {}) {
  const p = hw ? await B.page((c) => { window.__bunkerTestConfig = c; }, hw, [L.INIT_BLOBS, T.NO_STORAGE]) : await T.newPage(B);
  if (hw) { p.rec.posts = []; p.on('request', (r) => { if (r.method() === 'POST') p.rec.posts.push({ url: r.url(), body: r.postData() ?? '' }); }); }
  await p.goto(url ?? (hw ? L.TEST_FILE_URL : L.FILE_URL)); return p;
}
/** step 1+2 with ONLY account / chain / RPC (no factory, no genesis, no descriptor unless `descriptor` text is given) */
export async function identify(p, account, o = {}) {
  await L.checkAccount(p, { account, ...(o.check ?? {}) });
  const t = await L.stepText(p, 2); assert.doesNotMatch(t, /FAILED/, t.slice(0, 600)); return t;
}
export async function discover(p) { await L.goto(p, 4); await L.clickText(p, 'Discover authorities (reads'); await L.waitText(p, 'section[aria-labelledby="step-h-3"]', /Authorities examined at block/, 90000); return L.stepText(p, 4); }
export async function importRawKey(p, pk) { await L.goto(p, 3); await L.setValue(p, '#pk', pk); await L.clickText(p, 'Use this key (read its address only)'); await L.waitText(p, '#m-key', /controls 0x/); }
export async function importKeystore(B, p, text, pw, name = 'ks.json') { await L.goto(p, 3); await (await p.$('#ks-file')).uploadFile(B.writeShared(name, text)); await L.waitText(p, '#m-ks', /Valid structure/); await L.setValue(p, '#ks-pw', pw); await L.clickText(p, 'Unlock (read its address only)'); await L.waitText(p, '#m-ks', /controls 0x/, 120000); }
export async function signKeystore(B, p, text, pw, name = 'ks-sign.json') { await (await p.$('#sign-ks-file')).uploadFile(B.writeShared(name, text)); await L.setValue(p, '#sign-ks-pw', pw); await L.click(p, '#sign-button'); return R.signButtonWait(p, /Signed\.|Uncertain|refused|Declined|wrong password/, 150000); }
/** the plan: action, authenticator, pasted replacement, retirements, build */
export async function plan(p, o) {
  await R.chooseAction(p, o.mode ?? 'secure'); await R.chooseAuthenticator(p, o.auth, o.kind); await L.goto(p, 8);
  if (o.rep) await R.pasteReplacement(p, o.rep);
  for (const [i, a] of (o.additions ?? []).entries()) { await L.clickText(p, 'Add another authority'); await p.waitForFunction((n) => document.querySelectorAll('fieldset[data-role="addition"]').length > n, {}, i); await R.pasteReplacement(p, a, { scope: `${R.ADD}:nth-of-type(${i + 1})` }); }
  if (o.beforeBuild) await o.beforeBuild(p);
  for (const r of o.retire ?? []) await L.click(p, `#ret-${R.st(r)}`);
  const s8 = await R.build(p); assert.match(s8, /The plan passed the planner/, s8.slice(0, 700)); return s8;
}
/** review -> signing page */
export async function toSigning(p) { await R.toReview(p); await R.toSign(p); }
/** submit through the REAL Rundler (file:// page: the bundler endpoint typed in step 11), wait for inclusion, verify completion; returns the completion verdict */
export async function submitAndVerify(p, o = {}) {
  await T.toSubmit(p); await T.setBundler(p, o.bundler ?? BUNDLER);
  assert.match(await L.text(p, '#readiness-box'), /Valid and ready/);
  await L.click(p, '#send-bundler'); const ev = await T.waitEvents(p, 1); assert.equal(ev[0].state, 'accepted', ev[0].text);
  await T.waitIncluded(p); return T.verify(p, o.confirmations ?? 1, o.expect ?? /^complete/);
}
export const states = async (account, addrs) => Promise.all(addrs.map((a) => W.keyState(account, a)));
/** the assertions every rehearsal ends with: the page's own audit, independent chain state, no storage, no console errors */
export async function audit(p, allowed = [RPC, BUNDLER, `http://127.0.0.1:${T.SPY_RPC_PORT}`, `http://127.0.0.1:${T.SPY_BUNDLER_PORT}`]) {
  const urls = p.rec.requests.filter((u) => !/^(blob:|data:|about:)/.test(u) && !u.startsWith('file:///app/'));
  assert.deepEqual(urls.filter((u) => !allowed.some((a) => u.startsWith(a))), [], 'requests outside the endpoints the user typed');
  assert.deepEqual(p.rec.errors, [], 'console/page errors'); assert.deepEqual(await L.csp(p), [], 'CSP violations'); assert.deepEqual(await T.storageTouches(p), [], 'storage APIs touched');
}
export const workdir = (n) => mkdtempSync(join(tmpdir(), `r4c-${n}-`));
export { writeFileSync, join };

// ---- an independent signer: foundry's `cast` (a separate implementation, another process). The key lives in an encrypted keystore file of the "offline machine"; the password is read from a 0600 file, never from argv.
import { execFileSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import * as WL from '@bunker/wallet';
export function offlineSigner(pk) {
  const dir = workdir('offline'); const pw = 'offline-machine-password'; const ks = join(dir, 'key.json'), pwf = join(dir, 'pw');
  writeFileSync(ks, WL.encryptKeystore(Buffer.from(pk.slice(2), 'hex'), pw, {}, { unsafeKdfN: 16384 }).json); writeFileSync(pwf, pw); chmodSync(pwf, 0o600);
  /** EIP-191 personal_sign of the 32 raw bytes `hash` */
  return { sign: (hash) => execFileSync('cast', ['wallet', 'sign', '--keystore', ks, '--password-file', pwf, hash], { encoding: 'utf8' }).trim() };
}

// The dev-chain harness of tests/recovery/e2e/lib.mjs caches the funder's nonce in module state; the CLI wallets, the fixtures and the extension harness send from the same funded account, so a long-lived
// cursor goes stale ("nonce too low"). Every harness-side operation therefore uses a FRESH instance of that module (cursor read from the pending state).
const fresh = () => import(`../recovery/e2e/lib.mjs?fresh=${Date.now()}-${Math.random()}`);
export const harnessRotateOnLane = async (o) => (await fresh()).rotateOnLane(o);
export const harnessRotate = async (o) => (await fresh()).rotate(o);
