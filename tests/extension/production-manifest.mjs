// PRODUCTION-manifest checks in real Chromium (docker, headless) with a FRESH profile and NO pre-granted permissions: the test manifest's static localhost host
// permissions are not present here. What this can and cannot show is stated in the output and in docs/EXTENSION.md §16:
//   * it CAN show the order of operations in the production build (permission request before any network access) and that no device chooser is requested from the signing window;
//   * it CANNOT show a real USB/HID chooser or a real user grant: headless Chromium has no chooser and no permission prompt UI. Real chooser behaviour is a PHYSICAL/INTERACTIVE test.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chromium, EXT_DIR, sleep, jsClick } from './lib.mjs';

const results = [];
const check = (id, title, ok, detail) => { results.push({ id, title, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${title}${ok ? '' : `\n      ${JSON.stringify(detail)?.slice(0, 600)}`}`); };

const manifest = JSON.parse(readFileSync(join(EXT_DIR, 'dist', 'manifest.json'), 'utf8'));
check('P1', 'the production manifest has NO static host permissions (only optional ones) and no usb/hid manifest permission is requested', !manifest.host_permissions && Array.isArray(manifest.optional_host_permissions) && !(manifest.permissions ?? []).some((p) => /usb|hid/i.test(p)), manifest);

const c = await new Chromium(join(EXT_DIR, 'dist')).start();
try {
  const app = await c.open('app.html');
  await app.waitForFunction(() => document.body.dataset.state !== 'loading', { timeout: 30000 });
  // P2: no host access is granted in a fresh production profile
  const granted = await app.evaluate(() => chrome.permissions.contains({ origins: ['http://127.0.0.1/*'] }));
  check('P2', 'a fresh production profile holds NO host access to the local RPC (the condition the test manifest hid)', granted === false, { granted });
  // P3: "Show factory" BEFORE "Save the form": the page must ask for the permission FIRST; with nothing granted it must say so, never fail with "Failed to fetch"
  await app.evaluate(() => { for (const [k, v] of Object.entries({ chainId: '1337', rpcUrl: 'http://127.0.0.1:8545', factory: '0x000000000000000000000000000000000000dEaD' })) document.getElementById(k).value = v; });
  await app.evaluate(() => { window.__permCalls = []; const real = chrome.permissions.request.bind(chrome.permissions); chrome.permissions.request = (p, cb) => { window.__permCalls.push({ at: performance.now(), origins: p.origins }); return real(p, cb); }; window.__fetches = []; const rf = window.fetch; window.fetch = (...a) => { window.__fetches.push({ at: performance.now(), url: String(a[0]?.url ?? a[0]) }); return rf.apply(window, a); }; });
  await app.bringToFront(); await app.click('#read-factory'); await sleep(4000);
  const o = await app.evaluate(() => ({ perm: window.__permCalls, fetches: window.__fetches, log: document.getElementById('log').textContent, info: document.getElementById('identity-info').textContent }));
  const pend = o.perm.length === 1 && o.perm[0].origins.length === 1 && /^http:\/\/127\.0\.0\.1(:8545)?\/\*$/.test(o.perm[0].origins[0]);
  check('P3a', 'Show factory asks for the host permission for exactly the RPC origin, as its first step (headless Chromium shows no prompt, so the request stays unanswered)', pend, o);
  check('P3b', 'with the permission unanswered/not granted the page makes NO network attempt and shows no "Failed to fetch" (before the fix it fetched first and failed)', o.fetches.length === 0 && !/Failed to fetch/.test(o.log + o.info), o);
  // P4: the hardware authorization actions exist on the wallet page and are plain click handlers; the signing window has none
  const ui = await app.evaluate(() => ({ trezor: !!document.getElementById('hw-auth-trezor'), ledger: !!document.getElementById('hw-auth-ledger'), status: document.getElementById('hw-status').textContent }));
  check('P4a', 'the wallet page offers explicit Trezor/Ledger authorization and reports the authorized devices (none in this environment)', ui.trezor && ui.ledger && /none/.test(ui.status), ui);
  // authorization from a click calls the browser's chooser API directly; headless Chromium shows no chooser, so the REAL outcome here is "no device selected" and nothing changes
  const calls = await app.evaluate(() => { window.__usb = []; const u = navigator.usb; const real = u.requestDevice.bind(u); u.requestDevice = (o) => { window.__usb.push({ filters: o.filters, activation: navigator.userActivation.isActive }); return real(o); }; return true; });
  await app.click('#hw-auth-trezor'); await sleep(2500);
  const after = await app.evaluate(() => ({ usb: window.__usb, status: document.getElementById('hw-status').textContent, log: document.getElementById('log').textContent }));
  check('P4b', 'clicking "Authorize a Trezor" calls requestDevice from the click (transient user activation present) with the Trezor vendor/product filters only, and a dismissed/unavailable chooser is "nothing changed", not an error', after.usb.length === 1 && after.usb[0].activation === true && after.usb[0].filters.length > 0 && after.usb[0].filters.every((f) => (f.vendorId === 0x1209 || f.vendorId === 0x534c) && f.productId) && !/failed/i.test(after.status), after);
  // P5 (static): in OUR source the only place that shows a chooser is the authorization module; the signing window and signer backends never do. (The bundles also contain the Ledger/Trezor libraries' own, unreachable, chooser paths.)
  const { execSync } = await import('node:child_process');
  const hits = execSync(`grep -rlE "requestDevice\\(" ${join(EXT_DIR, 'src')} ${join(EXT_DIR, '..', 'signer-trezor', 'src')} ${join(EXT_DIR, '..', 'signers-hw', 'src')} || true`, { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map((f) => f.replace(join(EXT_DIR, '..') + '/', ''));
  check('P5', 'only the authorization module, the Trezor authorize/diagnostics entry points call requestDevice in this repository\'s own source; pages/sign.ts and common/signers.ts do not', hits.every((f) => /extension\/src\/common\/hwauth\.ts|signer-trezor\/src\/browser\.ts/.test(f)) && hits.some((f) => /hwauth/.test(f)), hits);
} finally { await c.dispose(); }
const bad = results.filter((r) => !r.ok);
console.log(`\n${results.length - bad.length}/${results.length} production-manifest checks passed`);
process.exit(bad.length ? 1 : 0);
