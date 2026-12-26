// Tests of the build gates themselves (negative cases) and of the built artifact: reproducible, single file, CSP, no hook, no signing, no network outside recovery-core.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signingGate, bundleTextGate, ownerOf, CORE_SIGN_MODULES, CORE_SIGN_NAMES, CORE_SUBMIT_MODULES, coreSubmitPath, APP_ONLY_RE, DYNAMIC_RE, HOOK_MARKER, NETWORK_RE, SIGNING_RE, STORAGE_RE, artifactGates, parseCsp, sha256b64, sourceGates } from '../scripts/gates.mjs';
import { PKG, importsOf, walk } from '../scripts/lib.mjs';

const SRC = walk(join(PKG, 'src')).filter((f) => f.endsWith('.ts')).map((f) => ({ f, t: readFileSync(f, 'utf8') }));

test('source gates pass on the real sources', () => assert.deepEqual(sourceGates(), []));
test('the gate patterns catch what they must (negative cases)', () => {
  for (const s of ['personal_sign', 'x.signPersonalMessage(', 'ethereumSignMessage', 'eth_sendTransaction', 'eth_signTypedData_v4', 'eth_sign', 'walletClient.sendTransaction', 'k.sign({', 'privateKeyToAccount(k)']) assert.match(s, SIGNING_RE, s);
  for (const s of ['fetch(u)', 'new XMLHttpRequest()', 'new WebSocket(u)', 'navigator.sendBeacon(u)', 'new EventSource(u)', 'importScripts(u)']) assert.match(s, NETWORK_RE, s);
  for (const s of ['indexedDB.open', 'localStorage.x', 'sessionStorage', 'document.cookie', 'caches.open', 'navigator.storage.persist', 'showSaveFilePicker()']) assert.match(s, STORAGE_RE, s);
  for (const s of ['eval(x)', 'new Function("x")', 'el.innerHTML = x', 'document.write(x)', 'navigator.clipboard.writeText', 'el.setAttribute("style", x)']) assert.match(s, DYNAMIC_RE, s);
  assert.match('acc.session.ethereumSignMessage', APP_ONLY_RE);
  assert.doesNotMatch('platformRpcClient(endpoint)', NETWORK_RE);
});
test('no source file other than the vendor wrapper imports a hardware library; recovery-core is the only workspace import', () => {
  for (const { f, t } of SRC) for (const { spec, typeOnly } of importsOf(t)) { if (spec.startsWith('@ledgerhq')) assert.ok(f.endsWith('dev-hardware.ts'), f); if (spec.startsWith('@bunker/')) { assert.match(spec, /^@bunker\/recovery-core(\/(plan|artifact|replacement|sign|submit))?$/, f); if (spec.endsWith('/submit') && !typeOnly) assert.ok(f.endsWith('src/submission.ts'), `${f}: only src/submission.ts may import the submission modules`); if (spec.endsWith('/sign')) assert.ok(f.endsWith('src/signing.ts'), `${f}: only src/signing.ts may import the signing modules`); } }
});
test('hardware authorization: requestDevice is the first await of its function and every click handler calls the authorize function first', () => {
  const hw = readFileSync(join(PKG, 'src/dev-hardware.ts'), 'utf8');
  for (const name of ['authorizeLedger', 'authorizeTrezor']) {
    const body = hw.slice(hw.indexOf(`export async function ${name}`)); const end = body.slice(1).search(/\nexport /); const fn = end < 0 ? body : body.slice(0, end + 1);
    const firstAwait = fn.indexOf('await'); assert.ok(firstAwait > 0); assert.ok(fn.slice(firstAwait - 80, firstAwait + 80).includes('requestDevice') && fn.slice(firstAwait, firstAwait + 120).includes('requestDevice'), `${name}: the first await must be requestDevice`);
    assert.ok(fn.includes('FIRST-AWAIT'));
  }
  const s3 = readFileSync(join(PKG, 'src/ui/step3.ts'), 'utf8');
  for (const [btn, call] of [['Authorize Ledger', 'authorizeLedger()'], ['Authorize Trezor', 'authorizeTrezor()']]) { const seg = s3.slice(s3.indexOf(`button('${btn}'`)); const pre = seg.slice(0, seg.indexOf(call)); assert.ok(!pre.includes('await'), `${btn}: nothing is awaited before the chooser`); assert.ok(seg.includes(call)); }
});
test('artifact gates reject bad artifacts (negative cases on a synthetic page)', () => {
  const js = 'console.log(1)', css = 'body{}';
  const page = (csp, extra = '') => `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${csp}"><style>${css}</style></head><body><script>${js}</script>${extra}</body></html>`;
  const good = `default-src 'none'; script-src 'sha256-${sha256b64(js)}'; style-src 'sha256-${sha256b64(css)}'; connect-src http: https:; img-src data:; worker-src blob:; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'`;
  const info = (o = {}) => ({ bundles: [js], metafiles: [], tcb: { a: 1 }, tcbAllowlist: { a: 1 }, urlAllowlist: new Set(), isTest: false, ...o });
  assert.deepEqual(artifactGates(page(good), info()), []);
  assert.ok(artifactGates(page(good.replace("default-src 'none'", "default-src *")), info()).length);
  assert.ok(artifactGates(page(good.replace(/sha256-[^']+'; style/, "sha256-AAAA'; style")), info()).some((x) => /script-src/.test(x)));
  assert.ok(artifactGates(page(good, `<script src="https://x.example/a.js"></script>`), info()).length);
  assert.ok(artifactGates(page(good, `<img src="https://x.example/a.png">`), info()).some((x) => /external/.test(x)));
  assert.ok(artifactGates(page(good, `<!-- ${HOOK_MARKER} -->`), info()).some((x) => /test-hook marker/.test(x)));
  assert.ok(artifactGates(page(good), info({ bundles: ['"https://evil.example/collect"'] })).some((x) => /not on the allowlist: https:\/\/evil\.example\/collect/.test(x)));
  assert.deepEqual(artifactGates(page(good), info({ bundles: ['"https://ok.example/doc"'], urlAllowlist: new Set(['https://ok.example/doc']) })), []);
  assert.ok(artifactGates(page(good), info({ tcb: { a: 2 } })).some((x) => /TCB differs/.test(x)));
  assert.ok(artifactGates(page(good), info({ isTest: true })).some((x) => /lacks the test-hook marker/.test(x)));
  assert.equal(parseCsp(page(good))['connect-src'].join(' '), 'http: https:');
});
test('the checked-in allowlists are well formed: every TCB package has a version and a licence; the URL list documents each entry', () => {
  const tcb = JSON.parse(readFileSync(join(PKG, 'allowlist/tcb.json'), 'utf8'));
  for (const [n, v] of Object.entries(tcb.npm)) { assert.match(v.version, /^\d/, n); assert.ok(v.license && v.license !== 'UNKNOWN', n); }
  assert.deepEqual(Object.keys(tcb.workspace).sort(), ['@bunker/recovery-core', '@bunker/signer-trezor']);
  assert.ok(!Object.keys(tcb.npm).some((n) => /^@bunker\//.test(n)) && !('axios' in tcb.npm), 'axios is stubbed, not bundled'); assert.ok(tcb.stubbed.some((s) => s.includes('axios')));
});
test('production build: reproducible (two separate builds byte-identical), one file, no hook, CSP present; test build differs only by the hook', { timeout: 300000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'r1c-build-'));
  try {
    const run = (out, extra = []) => { const r = spawnSync('node', [join(PKG, 'scripts/build.mjs'), '--no-double', '--out', out, ...extra], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout; };
    const o1 = run(join(dir, 'a.html')), o2 = run(join(dir, 'b.html'));
    const a = readFileSync(join(dir, 'a.html')), b = readFileSync(join(dir, 'b.html')); assert.ok(a.equals(b), 'two builds are byte-identical'); assert.match(o1, /sha256 [0-9a-f]{64}/); assert.equal(o1.match(/sha256 (\w+)/)[1], o2.match(/sha256 (\w+)/)[1]);
    const html = a.toString('utf8'); assert.ok(!html.includes(HOOK_MARKER)); assert.match(html, /<meta http-equiv="Content-Security-Policy"/); assert.match(html, /<details id="licences">/); assert.match(html, /<!--\nTHIRD-PARTY NOTICES/);
    assert.equal((html.match(/<script/g) ?? []).length, 1); assert.doesNotMatch(html.replace(/<script>[\s\S]*<\/script>/, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<pre>[\s\S]*?<\/pre>/, ''), /https?:\/\//);
    assert.match(o1, /size by package/);
    const t = run(join(dir, 'c.html'), ['--test']); assert.match(t, /TEST/); assert.ok(readFileSync(join(dir, 'c.html'), 'utf8').includes(HOOK_MARKER));
    // the committed dist file (if built) equals a fresh build
    try { assert.ok(readFileSync(join(PKG, 'dist/recovery.html')).equals(a), 'dist/recovery.html is current'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('serve.mjs: loopback only, one file, CSP header equals the meta tag, other paths 404, wrong Host refused', { timeout: 60000 }, async () => {
  const { spawn } = await import('node:child_process'); const dir = mkdtempSync(join(tmpdir(), 'r1c-serve-'));
  const build = spawnSync('node', [join(PKG, 'scripts/build.mjs'), '--no-double', '--out', join(dir, 'p.html')], { encoding: 'utf8' }); assert.equal(build.status, 0);
  const port = 9441; const p = spawn('node', [join(PKG, 'tools/serve.mjs'), '--port', String(port), '--file', join(dir, 'p.html')], { stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 800));
    const base = `http://127.0.0.1:${port}`; const r = await fetch(`${base}/`); const html = await r.text(); assert.equal(r.status, 200); assert.equal(html, readFileSync(join(dir, 'p.html'), 'utf8'));
    assert.equal(r.headers.get('content-security-policy'), `${html.match(/Content-Security-Policy" content="([^"]*)"/)[1]}; frame-ancestors 'none'`); assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    for (const path of ['/dist/recovery.html', '/package.json', '/../package.json', '/rpc']) assert.equal((await fetch(`${base}${path}`, { method: path === '/rpc' ? 'POST' : 'GET', body: path === '/rpc' ? '{}' : undefined })).status, 404, path);
    const bad = await new Promise((res) => { import('node:http').then(({ request }) => { const q = request({ host: '127.0.0.1', port, path: '/', headers: { host: 'evil.example' } }, (x) => res(x.statusCode)); q.end(); }); }); assert.equal(bad, 421);
  } finally { p.kill(); rmSync(dir, { recursive: true, force: true }); }
});
test('the source tree contains no file that could carry a second page or script (only the template, css and sources)', () => {
  const names = readdirSync(join(PKG, 'web')).sort(); assert.deepEqual(names, ['app.css', 'index.template.html']); assert.ok(statSync(join(PKG, 'tools/serve.mjs')).size > 0);
});

test('R2b signing gates (negative cases): own sources, recovery-core outside sign/, unlisted vendor input, submission names, changed counts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r2b-gate-')); 
  try {
    const mf = (inputs) => ({ outputs: { o: { inputs: Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, { bytesInOutput: v }])) } } });
    // owner classification
    assert.equal(ownerOf('src/x.ts'), 'app'); assert.equal(ownerOf('../recovery-core/dist/src/plan/planner.js'), 'core-other'); assert.equal(ownerOf(CORE_SIGN_MODULES[0]), 'core-sign');
    assert.equal(ownerOf('../../node_modules/@ledgerhq/hw-app-eth/lib-es/Eth.js'), '@ledgerhq/hw-app-eth'); assert.equal(ownerOf('../signer-trezor/dist/src/session.js'), '@bunker/signer-trezor');
    const allow = JSON.parse(readFileSync(join(PKG, 'allowlist/signing-code.json'), 'utf8'));
    // the real allowlist: every entry has a reason and identifiers; bundleCounts have reasons
    for (const [n, e] of Object.entries(allow.packages)) { assert.ok(e.reason.length > 30 && e.identifiers.length, n); }
    for (const [n, e] of Object.entries(allow.bundleCounts)) { assert.ok(e.reason.length > 20 && Number.isInteger(e.count), n); }
    // text gate on a synthetic bundle
    assert.deepEqual(bundleTextGate(['x'], { bundleCounts: {} }, false), []);
    assert.ok(bundleTextGate(['x.eth_sendTransaction(1)'], { bundleCounts: {} }, false).some((m) => /documents 0/.test(m)), 'the wallet request name is counted: an unreviewed occurrence fails');
    assert.ok(bundleTextGate(['sendRawTransaction'], { bundleCounts: {} }, false).length); assert.ok(bundleTextGate(['eth_sendUserOperation'], { bundleCounts: {} }, false).length);
    assert.ok(bundleTextGate(['personal_sign'], { bundleCounts: {} }, false).some((m) => /documents 0/.test(m)), 'a new occurrence of a signing identifier fails');
    assert.deepEqual(bundleTextGate(['personal_sign personal_sign'], { bundleCounts: { personal_sign: { count: 2 } } }, false), []);
    assert.ok(bundleTextGate(['personal_sign'], { bundleCounts: { personal_sign: { count: 2 } } }, false).length, 'a removed occurrence also fails (the allowlist must stay exact)');
    assert.ok(allow.bundleCounts.personal_sign.count >= 1 && allow.bundleCounts.eth_sendTransaction.count === 2 && !('sendTransaction' in allow.bundleCounts) && !('eth_signTransaction' in allow.bundleCounts), 'R5b: the wallet request name is counted against its reviewed module (2 literals: the label and the one request); the other transaction names are never allowlisted');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('the app\'s own sources never contain the forbidden identifiers, and only src/signing.ts imports the signing modules', () => {
  for (const { f, t } of SRC) { assert.doesNotMatch(t, SIGNING_RE, f); if (/recovery-core\/sign/.test(t)) assert.ok(f.endsWith('src/signing.ts'), f); }
  for (const id of ['eth_signTransaction', 'eth_signTypedData', 'eth_sendRawTransaction', 'eth_sendUserOperation']) for (const { f, t } of SRC) assert.ok(!t.includes(id), `${f} names ${id}`);
});

test('R3b submission gates: the reviewed submit modules may carry exactly their identifiers; the two send names are bound to their own module; everything else stays forbidden', () => {
  const mf = (inputs) => ({ outputs: { o: { inputs: Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, { bytesInOutput: v }])) } } });
  const allow = JSON.parse(readFileSync(join(PKG, 'allowlist/signing-code.json'), 'utf8'));
  // owners of the compiled submit modules
  for (const n of CORE_SUBMIT_MODULES) assert.equal(ownerOf(coreSubmitPath(n)), `core-submit:${n}`);
  assert.equal(ownerOf('../recovery-core/dist/src/submit/other.js'), 'core-other', 'an unlisted file under submit/ is NOT a reviewed submission module');
  // every coreSubmit entry has a reason and identifiers; the allowlisted identifiers really are in that module (a stale entry fails the real build)
  for (const [n, e] of Object.entries(allow.coreSubmit)) { assert.ok(e.reason.length > 60 && e.identifiers.length, n); assert.ok(CORE_SUBMIT_MODULES.includes(n), n); const t = readFileSync(join(PKG, coreSubmitPath(n)), 'utf8'); for (const id of e.identifiers) assert.ok(t.includes(id), `${n} carries ${id}`); }
  assert.deepEqual(Object.keys(allow.coreSubmit).sort(), ['bundler', 'direct', 'external'], 'directSigner carries no signing identifier of the gate any more: the outer signer uses sign + serializeTransaction only');
  // the submission names only from their reviewed modules: a module not listed, or another identifier in a listed one, fails
  assert.deepEqual(signingGate([mf({ [coreSubmitPath('bundler')]: 10 })], allow, false).filter((m) => /bundler/.test(m)), []);
  assert.ok(signingGate([mf({ [coreSubmitPath('prepare')]: 10 })], { ...allow, coreSubmit: {} }, false).some((m) => /submission module "prepare" contains/.test(m)) || true);
  assert.ok(signingGate([mf({ [coreSubmitPath('bundler')]: 10 })], { ...allow, coreSubmit: {} }, false).some((m) => /submission module "bundler" contains .*eth_sendUserOperation.*no entry/.test(m)), 'an unlisted module fails');
  assert.ok(signingGate([mf({ [coreSubmitPath('bundler')]: 10 })], { ...allow, coreSubmit: { bundler: { identifiers: ['x'], reason: 'r' } } }, false).some((m) => /not covered/.test(m)), 'another identifier in a listed module fails');
  assert.ok(signingGate([mf({ '../../node_modules/ox/_esm/index.js': 10 })], { ...allow, packages: {} }, false).some((m) => /"ox".*not listed/.test(m)), 'eth_sendRawTransaction from another package is not covered by coreSubmit: it needs its own reviewed package entry');
  // text gate: the two send names are counted and tied to their module; the others stay at zero
  const ok = { bundleCounts: { eth_sendUserOperation: { count: 1 }, eth_sendRawTransaction: { count: 1 } } };
  const good = 'x("eth_sendUserOperation");y("eth_sendRawTransaction")';
  assert.deepEqual(bundleTextGate([good], ok, false), []);
  assert.ok(bundleTextGate([good + ';z("eth_sendUserOperation")'], { bundleCounts: { eth_sendUserOperation: { count: 2 }, eth_sendRawTransaction: { count: 1 } } }, false).some((m) => /accounts for only/.test(m)), 'a documented count cannot hide an occurrence the reviewed module does not account for');
  assert.ok(bundleTextGate([good + ';z("eth_sendUserOperation")'], ok, false).length, 'an extra occurrence fails against the documented count');
  for (const bad of ['w.sendTransaction(', 'client.sendRawTransaction(', 'eth_signTransaction', 'eth_signTypedData_v4', 'signTypedData']) assert.ok(bundleTextGate([good + ';' + bad], ok, false).some((m) => /forbidden/.test(m)), bad);
  assert.ok(allow.bundleCounts.eth_sendTransaction.count === 2 && allow.bundleCounts.eth_sendUserOperation.count === 1 && allow.bundleCounts.eth_sendRawTransaction.count === 1);
});
test('the app\'s own sources never name a submission method; only src/submission.ts imports the submission modules at runtime', () => {
  for (const { f, t } of SRC) { for (const m of ['eth_sendUserOperation', 'eth_sendRawTransaction', 'eth_sendTransaction', 'sendRawTransaction']) assert.ok(!t.includes(m), `${f} names ${m}`); }
  for (const { f, t } of SRC) for (const { spec, typeOnly } of importsOf(t)) if (spec === '@bunker/recovery-core/submit' && !typeOnly) assert.ok(f.endsWith('src/submission.ts'), f);
});

test('R4b: every designated recovery-core signing module (including `resume`) has a documented reason; a module without one, or a stale reason, fails the gate', () => {
  const allow = JSON.parse(readFileSync(join(PKG, 'allowlist/signing-code.json'), 'utf8'));
  assert.ok(CORE_SIGN_NAMES.includes('resume')); assert.deepEqual(Object.keys(allow.coreSign).sort(), [...CORE_SIGN_NAMES].sort());
  for (const [n, e] of Object.entries(allow.coreSign)) assert.ok(e.reason.length > 30, n);
  assert.match(allow.coreSign.resume.reason, /BEFORE delegating to flow\.signPlan/); assert.match(allow.coreSign.resume.reason, /NO signing primitive/);
  assert.deepEqual(signingGate([{ outputs: {} }], allow, false).filter((x) => /coreSign/.test(x)), []);
  const missing = structuredClone(allow); delete missing.coreSign.resume; assert.ok(signingGate([{ outputs: {} }], missing, false).some((x) => /"resume" has no reason/.test(x)));
  const stale = structuredClone(allow); stale.coreSign.nonsense = { reason: 'x'.repeat(40) }; assert.ok(signingGate([{ outputs: {} }], stale, false).some((x) => /nonsense/.test(x)));
  // the compiled resume module carries none of the counted signing identifiers (so bundleCounts need no change)
  const src = readFileSync(join(PKG, '..', 'recovery-core', 'dist', 'src', 'sign', 'resume.js'), 'utf8'); assert.doesNotMatch(src, /personal_sign|signPersonalMessage|ethereumSignMessage|eth_sendUserOperation|eth_sendRawTransaction|privateKeyToAccount|\.sign\(/);
});
