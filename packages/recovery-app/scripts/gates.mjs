#!/usr/bin/env node
// Build gates for @bunker/recovery-app. Defence in depth for review, NOT a sandbox: a compromised dependency or malicious code in the app itself could still do
// what these gates forbid. See docs/recovery/DEPENDENCIES.md.
//   source gates   (always):   import graph + package.json boundary, no signing, no network outside recovery-core, no storage, no dynamic code, no markup injection
//   artifact gates (dist):     CSP and its hashes, single inline script, no external references, no test hook, no URL outside the allowlist, TCB allowlist, no signing in own sources
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PKG, importsOf, rel, stripComments, walk } from './lib.mjs';

const FORBIDDEN_PKG = /^@bunker\/(wallet|core|cli|recovery|signers-hw|verifier|extension)(\/|$)/;
const SRC_ALLOWED = [/^@bunker\/recovery-core(\/(plan|artifact|replacement|sign|submit))?$/, /^@ledgerhq\/hw-app-eth$/, /^@ledgerhq\/hw-transport-webhid$/, /^buffer$/, /^viem$/, /^virtual:kdf-worker-source$/];
const HOOK_ALLOWED = [/^@bunker\/recovery-core$/, /^@bunker\/signer-trezor\/testing$/, /^viem\/accounts$/];
export const HOOK_MARKER = '__BUNKER_TEST_HOOK__';

export const SIGNING_RE = /personal_sign|signPersonalMessage|ethereumSignMessage|eth_sendTransaction|eth_sendRawTransaction|eth_sendUserOperation|eth_sign|sendTransaction|sendRawTransaction|signTransaction|signTypedData|signMessage|signAuthorization|privateKeyToAccount|\.sign\(/;
export const APP_ONLY_RE = /\.session\b/;   // the Trezor session object (which has signing methods) must never be touched by app code
export const NETWORK_RE = /\bfetch\b|XMLHttpRequest|WebSocket|sendBeacon|EventSource|importScripts|\bRTCPeerConnection\b|navigator\.connection/;
export const STORAGE_RE = /indexedDB|localStorage|sessionStorage|document\.cookie|\bcaches\b|CacheStorage|showSaveFilePicker|showOpenFilePicker|showDirectoryPicker|navigator\.storage|StorageManager|openDatabase|webkitRequestFileSystem|\bcookieStore\b/;
export const DYNAMIC_RE = /\beval\s*\(|new\s+Function\s*\(|\bFunction\s*\(\s*['"`]|document\.write|\.innerHTML|\.outerHTML|insertAdjacentHTML|\.setAttribute\(\s*['"]style['"]|navigator\.clipboard|execCommand|window\.open\(|location\.(assign|replace|href\s*=)|\bimport\s*\(\s*[^'"\s]/;
const FILE_TEXT = (f) => readFileSync(f, 'utf8');

export function sourceGates() {
  const v = [];
  // ---- package.json boundary ----
  const pkg = JSON.parse(FILE_TEXT(join(PKG, 'package.json')));
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const name of Object.keys(pkg[field] ?? {})) {
      if (FORBIDDEN_PKG.test(name) && !(name === '@bunker/signer-trezor' && field === 'devDependencies')) v.push(`package.json ${field}: forbidden workspace dependency ${name}`);
      if (name === '@bunker/signer-trezor' && field !== 'devDependencies') v.push('package.json: @bunker/signer-trezor may only be a devDependency (test hook); production code reaches it through @bunker/recovery-core');
    }
  }
  for (const name of Object.keys(pkg.dependencies ?? {})) if (!SRC_ALLOWED.some((r) => r.test(name)) && !/^@bunker\/recovery-core$/.test(name)) v.push(`package.json dependencies: ${name} is not on the runtime allowlist`);
  // ---- source files ----
  const srcFiles = walk(join(PKG, 'src')).filter((f) => /\.(ts|d\.ts)$/.test(f));
  if (srcFiles.length < 15) v.push('src/ unexpectedly small');
  for (const f of srcFiles) {
    const r = rel(f), text = FILE_TEXT(f), code = stripComments(text);
    for (const { spec, typeOnly } of importsOf(code)) {
      if (FORBIDDEN_PKG.test(spec)) v.push(`${r}: imports forbidden package ${spec}`);
      else if (spec.startsWith('.')) { const t = join(f, '..', spec); if (!t.startsWith(join(PKG, 'src'))) v.push(`${r}: relative import ${spec} leaves src/`); }
      else if (spec.startsWith('node:')) v.push(`${r}: imports Node built-in ${spec}`);
      else if (!SRC_ALLOWED.some((a) => a.test(spec))) v.push(`${r}: imports ${spec}, which is not on the allowlist`);
      else if (spec === 'viem' && !typeOnly) v.push(`${r}: viem may only be imported as a type in the app (use recovery-core for behaviour)`);
      else if (spec === '@bunker/recovery-core/submit' && r !== 'src/submission.ts' && !typeOnly) v.push(`${r}: the submission modules of recovery-core (bundler, direct, outer signer, completion) may only be imported by src/submission.ts (type-only imports, which leave no code, are fine elsewhere)`);
      else if (spec === '@bunker/recovery-core/sign' && r !== 'src/signing.ts') v.push(`${r}: the designated signing modules of recovery-core may only be imported by src/signing.ts`);
      else if (spec.startsWith('@ledgerhq/') && !r.endsWith('src/dev-hardware.ts')) v.push(`${r}: vendor hardware libraries may only be used by src/dev-hardware.ts (address derivation)`);
    }
    // the same checks on the text WITH comments for the strictest tokens: a comment must not smuggle a call either
    const hit = (re, what) => { const m = text.match(re); if (m) v.push(`${r}: ${what} (${m[0]})`); };
    hit(SIGNING_RE, 'signing-related identifier (this build is READ-ONLY)'); hit(APP_ONLY_RE, 'direct use of a device session object');
    if (!r.endsWith('.d.ts')) { hit(NETWORK_RE, 'network API referenced outside recovery-core rpc.ts'); hit(STORAGE_RE, 'persistent storage API'); hit(DYNAMIC_RE, 'forbidden dynamic/markup/clipboard/navigation API'); }
    if (text.includes(HOOK_MARKER)) v.push(`${r}: contains the test-hook marker`);
  }
  // ---- test hook directory: only the test build may import it ----
  for (const f of walk(join(PKG, 'test-hook')).filter((x) => /\.ts$/.test(x))) {
    for (const { spec } of importsOf(stripComments(FILE_TEXT(f)))) {
      if (FORBIDDEN_PKG.test(spec) && spec !== '@bunker/signer-trezor/testing') v.push(`${rel(f)}: imports forbidden package ${spec}`);
      else if (!spec.startsWith('.') && !HOOK_ALLOWED.some((a) => a.test(spec)) && !SRC_ALLOWED.some((a) => a.test(spec))) v.push(`${rel(f)}: imports ${spec}, not allowed in the test hook`);
    }
  }
  // ---- the template and stylesheet: no external references ----
  for (const f of ['web/index.template.html', 'web/app.css']) {
    const t = FILE_TEXT(join(PKG, f));
    if (/(src|href|action|data)\s*=\s*["']?\s*(https?:)?\/\//i.test(t) || /@import|url\(\s*["']?(?!data:)/i.test(t)) v.push(`${f}: external reference`);
    if (/<script[^>]*\ssrc\s*=|<link\b|<iframe|<object|<embed|<form\b/i.test(t)) v.push(`${f}: forbidden element`);
  }
  return v;
}

export function parseCsp(html) {
  const m = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/);
  if (!m) return null;
  return Object.fromEntries(m[1].split(';').map((d) => d.trim()).filter(Boolean).map((d) => { const [k, ...vals] = d.split(/\s+/); return [k, vals]; }));
}
export const sha256b64 = (s) => createHash('sha256').update(s, 'utf8').digest('base64');

/** `html`: the finished artifact. `info`: { bundles: [js texts], metafiles, tcb, tcbAllowlist, urlAllowlist, isTest } */
export function artifactGates(html, info) {
  const v = [];
  const csp = parseCsp(html);
  if (!csp) return ['artifact: no Content-Security-Policy meta tag'];
  const want = { 'default-src': ["'none'"], 'base-uri': ["'none'"], 'form-action': ["'none'"], 'frame-src': ["'none'"], 'object-src': ["'none'"], 'connect-src': ['http:', 'https:'], 'img-src': ['data:'], 'worker-src': ['blob:'] };
  for (const [k, val] of Object.entries(want)) if (JSON.stringify(csp[k]) !== JSON.stringify(val)) v.push(`CSP ${k} is ${JSON.stringify(csp[k])}, expected ${JSON.stringify(val)}`);
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  if (scripts.length !== 1) v.push(`expected exactly one <script>, found ${scripts.length}`);
  else {
    if (scripts[0][1].trim() !== '') v.push('the script tag has attributes (src?)');
    if (JSON.stringify(csp['script-src']) !== JSON.stringify([`'sha256-${sha256b64(scripts[0][2])}'`])) v.push('CSP script-src does not equal the hash of the single inline script');
  }
  const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)];
  if (styles.length !== 1) v.push(`expected exactly one <style>, found ${styles.length}`);
  else if (JSON.stringify(csp['style-src']) !== JSON.stringify([`'sha256-${sha256b64(styles[0][1])}'`])) v.push('CSP style-src does not equal the hash of the single inline style');
  const outside = html.replace(/<script>[\s\S]*?<\/script>/, '').replace(/<style>[\s\S]*?<\/style>/, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<pre>[\s\S]*?<\/pre>/g, '');
  if (/<(link|iframe|object|embed|form|base)\b|\s(src|srcset|poster|action)\s*=|<meta[^>]+http-equiv="refresh"/i.test(outside)) v.push('the page references an external or forbidden element');
  if (/\shref\s*=\s*["']?https?:/i.test(outside)) v.push('the page contains an http(s) link');
  const hasMarker = html.includes(HOOK_MARKER);
  if (info.isTest ? !hasMarker : hasMarker) v.push(info.isTest ? 'test build lacks the test-hook marker' : 'PRODUCTION artifact contains the test-hook marker');
  // URLs inside the executable bundles (main + worker): only documentation constants from the allowlist
  const urls = new Set();
  for (const js of info.bundles) for (const m of js.matchAll(/https?:\/\/[^\s"'`<>\\)}\]${]+/g)) urls.add(m[0].replace(/[.,;:]+$/, ''));
  for (const u of [...urls].sort()) if (!info.urlAllowlist.has(u)) v.push(`URL string in the bundle is not on the allowlist: ${u}`);
  // ---- signing code in the bundle (R2b) -------------------------------------------------------------------------------------------------------
  // R2b bundles recovery-core's designated signing modules, so "no signing identifier in recovery-core" no longer holds. The rule is now exact: the app's OWN sources (src/) contain
  // none; recovery-core contains signing identifiers ONLY in its allowlisted src/sign/* modules (dist/src/sign/*.js here); the test hook only in a test build; every other bundled
  // input that carries one (vendor hardware libraries, @bunker/signer-trezor, viem/noble internals) must be listed with its reason in allowlist/signing-code.json: a new one fails.
  v.push(...signingGate(info.metafiles, info.signingAllowlist ?? SIGNING_ALLOWLIST_DEFAULT, info.isTest));
  v.push(...bundleTextGate(info.bundles, info.signingAllowlist ?? SIGNING_ALLOWLIST_DEFAULT, info.isTest));
  // TCB allowlist
  const cur = JSON.stringify(info.tcb, null, 2), exp = JSON.stringify(info.tcbAllowlist, null, 2);
  if (cur !== exp) v.push(`TCB differs from allowlist/tcb.json:\n${lineDiff(exp, cur)}\n  (review the change; regenerate with: npm run update-allowlist -w @bunker/recovery-app)`);
  return v;
}
/** identifiers that mean "signs or asks to sign" or "submits": every occurrence in bundled inputs is accounted for */
export const ANY_SIGNING_RE = /personal_sign|signPersonalMessage|ethereumSignMessage|eth_sendTransaction|eth_sendRawTransaction|eth_sendUserOperation|eth_signTransaction|eth_signTypedData|eth_sign\b|sendTransaction|sendRawTransaction|signTransaction|signTypedData|signMessage|signAuthorization|privateKeyToAccount/g;
/** recovery-core modules (compiled paths) that may contain signing code: mirrors SIGNING_ALLOWLIST of recovery-core/scripts/check-boundary.mjs */
export const CORE_SIGN_NAMES = ['dummy', 'eip1193', 'flow', 'hardware', 'index', 'local', 'offline', 'resume'];   // R4b: `resume` (resumeUnsignedOperation / signResumedOperation: explicit authorization gate; it contains NO signing primitive, see allowlist/signing-code.json coreSign)
export const CORE_SIGN_MODULES = CORE_SIGN_NAMES.map((n) => `../recovery-core/dist/src/sign/${n}.js`);
/** R3b: recovery-core's SUBMISSION modules (compiled paths). Each may carry only the identifiers listed for it in allowlist/signing-code.json `coreSubmit`, each with a reason: `bundler` sends the user operation to the bundler the user typed,
 *  `direct` broadcasts the outer transaction to the submission RPC the user typed, `directSigner` signs the OUTER transaction with a separate local gas key (never a recovery authority). All others must carry none. */
export const CORE_SUBMIT_MODULES = ['bundler', 'complete', 'direct', 'directSigner', 'external', 'index', 'ledger', 'prepare'];   // R5a: `external` hands the verified transaction request to the user's EIP-1193 wallet (eth_sendTransaction)
export const coreSubmitPath = (n) => `../recovery-core/dist/src/submit/${n}.js`;
export const SIGNING_ALLOWLIST_DEFAULT = { packages: {} };
export const normInput = (k) => k.replace(/^(\.\.\/)+node_modules\//, 'node_modules/');
/** package key of a bundled input: the npm package name, the workspace package name, `app` (src/), `test-hook`, or `core-sign` / `core-other` for recovery-core */
export function ownerOf(k) {
  if (k.startsWith('src/')) return 'app';
  if (k.startsWith('test-hook/')) return 'test-hook';
  if (CORE_SIGN_MODULES.includes(k)) return 'core-sign';
  { const m = k.match(/^\.\.\/recovery-core\/dist\/src\/submit\/([A-Za-z]+)\.js$/); if (m && CORE_SUBMIT_MODULES.includes(m[1])) return `core-submit:${m[1]}`; }
  if (k.startsWith('../recovery-core/')) return 'core-other';
  const m = k.match(/^\.\.\/signer-trezor\//); if (m) return '@bunker/signer-trezor';
  const n = normInput(k).match(/^node_modules\/((?:@[^/]+\/)?[^/]+)\//); return n ? n[1] : `other:${k}`;
}
/** { owner -> Set of identifiers } for every bundled input with code in the output */
export function bundledSigningIdentifiers(metafiles) {
  const found = new Map();
  for (const mf of metafiles) for (const o of Object.values(mf.outputs)) for (const [k, inp] of Object.entries(o.inputs)) {
    if (!inp.bytesInOutput || !existsSync(join(PKG, k))) continue;
    const ids = new Set([...readFileSync(join(PKG, k), 'utf8').matchAll(ANY_SIGNING_RE)].map((m) => m[0]));
    if (!ids.size) continue;
    const who = ownerOf(k); const cur = found.get(who) ?? new Map(); for (const i of ids) cur.set(i, [...(cur.get(i) ?? []), k].slice(0, 3)); found.set(who, cur);
  }
  return found;
}
export function signingGate(metafiles, allow, isTest) {
  const v = []; const found = bundledSigningIdentifiers(metafiles);
  for (const [who, ids] of found) {
    const list = [...ids.keys()].sort();
    if (who === 'app') v.push(`own sources (src/) contain signing identifiers: ${list.join(', ')}`);
    else if (who === 'core-other') v.push(`recovery-core outside its allowlisted sign/ modules contains signing identifiers: ${list.join(', ')} (${[...ids.values()].flat()[0]})`);
    else if (who === 'core-sign') { /* permitted: the designated signing modules */ }
    else if (who.startsWith('core-submit:')) {   // the reviewed submission modules: exactly the identifiers documented for each, nothing else (also in the test build)
      const name = who.slice('core-submit:'.length); const entry = allow.coreSubmit?.[name];
      if (!entry) v.push(`recovery-core submission module "${name}" contains signing/submission identifiers (${list.join(', ')}) and has no entry in allowlist/signing-code.json coreSubmit (add it only after review, with a reason)`);
      else { const extra = list.filter((i) => !entry.identifiers.includes(i)); if (extra.length) v.push(`recovery-core submission module "${name}": identifiers not covered by its coreSubmit entry: ${extra.join(', ')}`); }
    }
    else if (who === 'test-hook') { if (!isTest) v.push('test-hook code in a production bundle'); }
    else if (isTest) { /* the TEST build bundles fake devices (signer-trezor/testing, viem accounts) that sign: only app and recovery-core are still enforced */ }
    else {
      const entry = allow.packages?.[who];
      if (!entry) v.push(`bundled input from "${who}" contains signing/submission identifiers (${list.join(', ')}) and is not listed in allowlist/signing-code.json (add it only after review, with a reason)`);
      else { const extra = list.filter((i) => !entry.identifiers.includes(i)); if (extra.length) v.push(`"${who}": identifiers not covered by its allowlist entry: ${extra.join(', ')}`); }
    }
  }
  // R4b: every designated recovery-core signing module has a documented reason in allowlist/signing-code.json `coreSign`; the two lists must agree exactly (a new module without a reason, or a stale reason, fails)
  if (allow.coreSign) {
    for (const n of CORE_SIGN_NAMES) if (!allow.coreSign[n]?.reason) v.push(`recovery-core signing module "${n}" has no reason in allowlist/signing-code.json coreSign`);
    for (const n of Object.keys(allow.coreSign)) if (!CORE_SIGN_NAMES.includes(n)) v.push(`allowlist/signing-code.json coreSign lists "${n}", which is not a designated recovery-core signing module (stale entry)`);
  }
  for (const name of Object.keys(allow.coreSubmit ?? {})) if (!found.has(`core-submit:${name}`)) v.push(`allowlist/signing-code.json coreSubmit lists "${name}" but it has no signing identifier in the bundle any more: remove the stale entry`);
  if (!isTest) for (const who of Object.keys(allow.packages ?? {})) if (!found.has(who)) v.push(`allowlist/signing-code.json lists "${who}" but it has no signing identifier in the bundle any more: remove the stale entry`);
  return v;
}
/** names that must NEVER occur in the final bundle (wallet-side transactions, typed data, transaction signing through a wallet). The two submission methods below are the ONLY submission names allowed, and only in their reviewed modules. */
export const SUBMISSION_BUNDLE_RE = /(?<![A-Za-z0-9_])sendTransaction|(?<![A-Za-z0-9_])sendRawTransaction|eth_signTransaction|eth_signTypedData|signTypedData/g;
/** the user-operation send (module `bundler`) and the raw-transaction send (module `direct`): each occurs exactly as often as it is written as a literal in its reviewed module (comments stripped) and as documented in bundleCounts */
export const SUBMIT_METHODS = { eth_sendUserOperation: 'bundler', eth_sendRawTransaction: 'direct', eth_sendTransaction: 'external' };   // R5a: the wallet-side request, module `external` (count 0 while the app does not import external-wallet submission)
export const COUNTED_IDS = ['personal_sign', 'signPersonalMessage', 'ethereumSignMessage', 'signTransaction', 'signMessage', 'eth_sign', 'signAuthorization', 'privateKeyToAccount', 'eth_sendUserOperation', 'eth_sendRawTransaction', 'eth_sendTransaction'];
const countId = (text, id) => [...text.matchAll(new RegExp(`(?<![A-Za-z0-9_])${id}(?![A-Za-z0-9_])`, 'g'))].length;
export function bundleTextGate(bundles, allow, isTest) {
  const v = []; const text = bundles.join('\n');
  if (isTest) return v;
  const sub = [...new Set([...text.matchAll(SUBMISSION_BUNDLE_RE)].map((m) => m[0]))];
  if (sub.length) v.push(`the bundle contains forbidden submission/transaction-signing method names: ${sub.join(', ')} (only eth_sendUserOperation from the reviewed bundler module, eth_sendRawTransaction from the reviewed direct module and eth_sendTransaction from the reviewed external module are allowed, each counted)`);
  const counts = allow.bundleCounts ?? {};
  for (const id of COUNTED_IDS) {
    const n = countId(text, id); const want = counts[id]?.count ?? 0;
    if (n !== want) v.push(`bundle has ${n} occurrence(s) of "${id}" but allowlist/signing-code.json documents ${want}: inspect the new occurrence and update the allowlist with its reason`);
  }
  // the two submission names: the bundle count must equal the number of literal occurrences in the reviewed module's own code, so an occurrence from ANY other input cannot hide behind the documented count
  for (const [id, mod] of Object.entries(SUBMIT_METHODS)) {
    const f = join(PKG, coreSubmitPath(mod)); const src = existsSync(f) ? stripComments(FILE_TEXT(f)) : null;
    if (src === null) { v.push(`${coreSubmitPath(mod)} is missing: build recovery-core first`); continue; }
    const lit = countId(src, id), n = countId(text, id);
    if (lit === 0) v.push(`the reviewed ${mod} module no longer contains "${id}": the allowlist entry is stale`);
    else if (n > lit) v.push(`the bundle contains ${n} occurrence(s) of "${id}" but the reviewed ${mod} module accounts for only ${lit}: the rest come from another input`);
  }
  return v;
}
export function lineDiff(a, b) {
  const A = a.split('\n'), B = b.split('\n'), sa = new Set(A), sb = new Set(B);
  return [...A.filter((l) => !sb.has(l)).map((l) => `  - ${l}`), ...B.filter((l) => !sa.has(l)).map((l) => `  + ${l}`)].join('\n');
}

if (process.argv[1] && process.argv[1].endsWith('gates.mjs')) {
  const v = sourceGates();
  console.log(v.length ? `source gates FAILED:\n${v.map((x) => `  ${x}`).join('\n')}` : 'source gates passed (import graph, package boundary, no signing, no network outside recovery-core, no storage, no dynamic code)');
  process.exit(v.length ? 1 : 0);
}
