// Source-level policy gates for src/: single network module, signing code ONLY in the designated signing modules, no storage, no dynamic code. Defense in depth
// (grep-level), not a sandbox. The explicit signing allowlist below is compared with the one in scripts/check-boundary.mjs (a new signing file needs a reviewed change in BOTH).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PKG } from './helpers.ts';

const gate = (await import(pathToFileURL(new URL('scripts/check-boundary.mjs', PKG).pathname).href)) as { SIGNING_ALLOWLIST: string[]; RESTRICTED_RE: RegExp; GENERATE_RE: RegExp; FORBIDDEN_RE: RegExp; BUNDLER_SEND_RE: RegExp; RAW_SEND_RE: RegExp; OUTER_SIGN_RE: RegExp; EXTERNAL_SEND_RE: RegExp; OUTER_SIGNING_ALLOWLIST: string[]; SUBMIT_FILES: string[]; SEND_ALLOWED: Record<string, string> };
const SRC = new URL('src/', PKG).pathname;
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
const files = walk(SRC).filter((f) => f.endsWith('.ts')).map((f) => ({ f: f.slice(SRC.length), text: readFileSync(f, 'utf8') }));
const hits = (re: RegExp, except: string[] = []) => files.filter((x) => !except.includes(x.f) && re.test(x.text)).map((x) => x.f);

/** the ONLY files that may contain signing code (explicit allowlist; keep in sync with SIGNING_ALLOWLIST in scripts/check-boundary.mjs) */
const SIGNING_FILES = ['sign/dummy.ts', 'sign/eip1193.ts', 'sign/flow.ts', 'sign/hardware.ts', 'sign/index.ts', 'sign/local.ts', 'sign/offline.ts', 'sign/resume.ts'];

/** R3a: the submission modules (keep in sync with SUBMIT_FILES in scripts/check-boundary.mjs). Reasons: bundler.ts sends the signed operation to a bundler; direct.ts sends the outer transaction; directSigner.ts signs the OUTER transaction with the separate gas key; external.ts (R5a) hands the verified transaction request to the user's own EIP-1193 wallet (eth_sendTransaction), signs nothing itself and imports no signing module. */
const SUBMIT_FILES = ['submit/bundler.ts', 'submit/complete.ts', 'submit/direct.ts', 'submit/directSigner.ts', 'submit/external.ts', 'submit/index.ts', 'submit/ledger.ts', 'submit/prepare.ts'];
const OUTER_SIGNER = ['submit/directSigner.ts'];
test('src/ has files to check', () => assert.ok(files.length >= 15));
test('rpc.ts is the only module that performs network I/O', () => {
  assert.deepEqual(hits(/\bfetch\s*\(/, ['rpc.ts']), []);
  assert.deepEqual(hits(/XMLHttpRequest|WebSocket|EventSource|sendBeacon|navigator\.usb\.requestDevice|node:http|node:https|node:net\b|node:dgram/), []);
  assert.deepEqual(hits(/\bglobalThis\.fetch\b|\bwindow\.fetch\b/, ['rpc.ts']), []);
  // rpc.ts itself only reaches the platform fetch through the explicit opt-in
  assert.ok(!/\bfetch\s*\(/.test(files.find((x) => x.f === 'rpc.ts')!.text.replace(/this\.o\.fetch\(/g, '')));
});
test('the signing allowlist of the test equals the one of the boundary gate, and src/sign/ holds exactly those files', () => {
  assert.deepEqual([...gate.SIGNING_ALLOWLIST].sort(), SIGNING_FILES.map((f) => `src/${f}`).sort());
  const inSign = files.filter((x) => x.f.startsWith('sign/')).map((x) => x.f).sort();
  assert.deepEqual(inSign, [...SIGNING_FILES].sort(), 'src/sign/ must contain exactly the allowlisted files');
});
test('signing identifiers (personal_sign, signPersonalMessage, ethereumSignMessage, eth_sign, sign(), local key signing) exist ONLY in the allowlisted src/sign/ modules', () => {
  assert.deepEqual(hits(gate.RESTRICTED_RE, [...SIGNING_FILES, ...OUTER_SIGNER]), []);
  assert.deepEqual(hits(/personal_sign|signPersonalMessage|ethereumSignMessage|\beth_sign\b/, SIGNING_FILES), []);
  assert.deepEqual(hits(/privateKeyToAccount|\.sign\(|signAuthorization|signMessage/, [...SIGNING_FILES, ...OUTER_SIGNER]), []);
  // the R1 read paths in particular stay free of every signing identifier
  for (const f of ['rpc.ts', 'discovery.ts', 'hardware.ts', 'eip1193.ts', 'local.ts', 'session.ts', 'chainIdentity.ts', 'implementation.ts', 'descriptor.ts', 'keystore.ts', 'rawkey.ts', 'hash.ts', 'signature.ts', 'abi.ts', 'authority.ts']) {
    assert.ok(!gate.RESTRICTED_RE.test(files.find((x) => x.f === f)!.text), `${f} must not contain a signing identifier`);
  }
});
test('the ephemeral throw-away key helper exists only in src/sign/dummy.ts; no other src/sign module may be used to sign for estimation', () => {
  assert.deepEqual(hits(gate.GENERATE_RE, ['sign/dummy.ts']), []);
  assert.ok(files.find((x) => x.f === 'sign/dummy.ts')!.text.length > 0);
  // estimation code (plan/bundler.ts) reaches signing only through the dummy helper
  const b = files.find((x) => x.f === 'plan/bundler.ts');
  if (b) { assert.ok(/from '\.\.\/sign\/dummy\.ts'/.test(b.text)); assert.ok(!/from '\.\.\/sign\/(flow|local|eip1193|hardware|offline|index)\.ts'/.test(b.text)); }
  // the planning, artifact and replacement modules never import the signing flow or the signers
  for (const x of files.filter((y) => /^(plan|artifact|replacement)\//.test(y.f))) assert.ok(!/from '\.\.\/sign\/(flow|local|eip1193|hardware|offline|index)\.ts'/.test(x.text), `${x.f} must not import a signer`);
});
test('wallet-side transaction and typed-data methods exist NOWHERE in src/; the submission methods have exactly one allowed file each (R3a)', () => {
  assert.deepEqual(hits(gate.FORBIDDEN_RE), []);
  assert.deepEqual(hits(gate.EXTERNAL_SEND_RE, ['submit/external.ts']), [], 'the wallet transaction-request method: external.ts only');
  assert.ok(hits(gate.EXTERNAL_SEND_RE).includes('submit/external.ts'));
  assert.deepEqual(hits(/eth_signTransaction|eth_signTypedData|signTypedData|ethereumSignTypedHash/), []);
  assert.deepEqual(hits(gate.BUNDLER_SEND_RE, ['submit/bundler.ts']), [], 'the user-operation send method: bundler.ts only');
  assert.deepEqual(hits(gate.RAW_SEND_RE, ['submit/direct.ts']), [], 'the raw-transaction send method: direct.ts only');
  assert.deepEqual(hits(gate.OUTER_SIGN_RE, OUTER_SIGNER), [], 'outer-transaction signing: directSigner.ts only');
  assert.ok(hits(gate.BUNDLER_SEND_RE).includes('submit/bundler.ts') && hits(gate.RAW_SEND_RE).includes('submit/direct.ts') && hits(gate.OUTER_SIGN_RE).includes('submit/directSigner.ts'));
  assert.deepEqual(gate.SEND_ALLOWED, { bundler: 'src/submit/bundler.ts', raw: 'src/submit/direct.ts', outerSigner: 'src/submit/directSigner.ts', external: 'src/submit/external.ts' });
});
test('the submission allowlist of the test equals the gate; src/submit/ holds exactly those files; submission code never imports the recovery signers and the signers never import submission code', () => {
  assert.deepEqual([...gate.SUBMIT_FILES].sort(), SUBMIT_FILES.map((f) => `src/${f}`).sort());
  assert.deepEqual(gate.OUTER_SIGNING_ALLOWLIST, OUTER_SIGNER.map((f) => `src/${f}`));
  assert.deepEqual(files.filter((x) => x.f.startsWith('submit/')).map((x) => x.f).sort(), [...SUBMIT_FILES].sort());
  for (const x of files.filter((y) => y.f.startsWith('submit/'))) assert.ok(!/from\s+['"]\.\.\/sign\//.test(x.text), `${x.f} must not import src/sign`);
  for (const x of files.filter((y) => !y.f.startsWith('submit/'))) assert.ok(!/from\s+['"](\.\.?\/)+submit\//.test(x.text), `${x.f} must not import src/submit`);
  // the outer signer never generates an ephemeral estimation key and the bundler/direct modules sign nothing
  assert.deepEqual(hits(gate.GENERATE_RE, ['sign/dummy.ts']), []);
});
test('no browser storage, cookies, clipboard or dynamic code', () => {
  assert.deepEqual(hits(/indexedDB|localStorage|sessionStorage|document\.cookie|caches\.open|navigator\.storage/), []);
  assert.deepEqual(hits(/navigator\.clipboard|execCommand\(\s*['"]copy|document\.execCommand/), []);
  assert.deepEqual(hits(/\beval\s*\(|new\s+Function\s*\(|\bimportScripts\b|\bFunction\s*\(\s*['"`]/), []);
  assert.deepEqual(hits(/node:fs|node:child_process|require\(/), []);
});
test('no console logging of anything in src/', () => assert.deepEqual(hits(/\bconsole\.(log|info|debug|warn|error|trace)\b/), []));
