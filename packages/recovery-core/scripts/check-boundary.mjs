#!/usr/bin/env node
// Boundary gate for @bunker/recovery-core: walks src/ (static imports, re-exports, dynamic import(), require) and package.json dependencies and FAILS on any
//   * import of a forbidden workspace package (@bunker/wallet, core, cli, recovery, signers-hw, verifier, extension),
//   * relative import that leaves src/ (e.g. ../../core/src/...),
//   * bare import outside the runtime allowlist (viem, ox, @scure/*, @noble/*, and @bunker/signer-trezor in hardware.ts ONLY),
//   * forbidden runtime dependency in package.json (dependencies / optionalDependencies / peerDependencies),
//   * test file outside test/oracle/ that imports @bunker/core, @bunker/verifier or @bunker/wallet (they are ORACLES ONLY, under test/oracle/),
//   * (R2a) signing code outside the designated signing modules: the identifiers of RESTRICTED_RE may appear ONLY in src/sign/<file> for the files of SIGNING_ALLOWLIST
//     (and src/sign/ may contain no other file); the ephemeral-key helper (GENERATE_RE) only in src/sign/dummy.ts; FORBIDDEN_RE (transaction / typed-data / raw-send
//     methods) nowhere in src/ at all.
// Defense in depth for the review boundary: it is NOT a sandbox, and a compromised dependency is out of its reach.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const FORBIDDEN = /^@bunker\/(wallet|core|cli|recovery|signers-hw|verifier|extension)(\/|$)/;
/** packages that may be imported by tests under test/oracle/ ONLY (behaviour oracles; never at runtime) */
const ORACLES = /^@bunker\/(core|verifier|wallet)(\/|$)/;
/** the ONLY files in which signing code may exist (explicit allowlist; test/policy.test.ts keeps its own copy and compares). R4a: src/sign/resume.ts contains NO signing primitive; it is listed because it is the one module that
 *  resumes an UNSIGNED artifact and gates the explicit authorization BEFORE delegating to the common signPlan flow, and src/sign/ may hold only allowlisted files. */
export const SIGNING_ALLOWLIST = ['src/sign/dummy.ts', 'src/sign/eip1193.ts', 'src/sign/flow.ts', 'src/sign/hardware.ts', 'src/sign/index.ts', 'src/sign/local.ts', 'src/sign/offline.ts', 'src/sign/resume.ts'];
/** identifiers that mean "this code signs or asks something to sign": allowed only in SIGNING_ALLOWLIST */
export const RESTRICTED_RE = /personal_sign|signPersonalMessage|ethereumSignMessage|\beth_sign\b|\bsign\s*\(|\.sign\(|privateKeyToAccount|signAuthorization|signMessage/;
/** the ephemeral throw-away key helper: allowed only in src/sign/dummy.ts */
export const GENERATE_RE = /\bgeneratePrivateKey\b/;
/** never allowed anywhere in src/ (no wallet-side transaction SIGNING request, no typed-data signing; the explicit submission methods below have exactly one allowed file each) */
export const FORBIDDEN_RE = /eth_signTransaction|eth_signTypedData|signTypedData|ethereumSignTypedHash/;
// R3a (submission library, subpath `@bunker/recovery-core/submit`): each of these has exactly ONE allowed file, each with its reason.
/** the user-operation submission method: only the bundler submission module (the ONE place a recovery signature is sent to a bundler) */
export const BUNDLER_SEND_RE = /eth_sendUserOperation|sendUserOperation/;
/** the raw-transaction submission method: only the direct submission module (the outer transaction that carries the signed operation) */
export const RAW_SEND_RE = /eth_sendRawTransaction|sendRawTransaction/;
/** signing of the OUTER (gas-paying) transaction of direct submission: only the outer signer module, a key distinct from every recovery authority */
export const OUTER_SIGN_RE = /signTransaction|serializeTransaction/;   // R3b: directSigner.ts signs the outer transaction as sign() over keccak256(serializeTransaction(...)) (no viem account object: smaller signing surface in the app bundle)
/** R5a: the wallet-side transaction REQUEST (EIP-1193 `eth_sendTransaction`, external-wallet submission): only the external-wallet submission module, which carries the real signature inside the request data to the wallet the user chose,
 *  records the disclosure first, imports no signing module and never signs anything itself */
export const EXTERNAL_SEND_RE = /eth_sendTransaction|sendTransaction/;
export const SEND_ALLOWED = { bundler: 'src/submit/bundler.ts', raw: 'src/submit/direct.ts', outerSigner: 'src/submit/directSigner.ts', external: 'src/submit/external.ts' };
/** the signing identifiers (RESTRICTED_RE) are ALSO allowed in this ONE submission module: the outer-transaction signer (never signs recovery authorizations; separate key) */
export const OUTER_SIGNING_ALLOWLIST = ['src/submit/directSigner.ts'];
/** the complete list of files in src/submit/ (a new file needs a reviewed change here AND in test/policy.test.ts) */
export const SUBMIT_FILES = ['src/submit/bundler.ts', 'src/submit/complete.ts', 'src/submit/direct.ts', 'src/submit/directSigner.ts', 'src/submit/external.ts', 'src/submit/index.ts', 'src/submit/ledger.ts', 'src/submit/prepare.ts'];
const ALLOWED_BARE = [/^viem(\/|$)/, /^ox(\/|$)/, /^@scure\/(bip32|bip39)(\/|$)/, /^@noble\/(hashes|curves|ciphers)(\/|$)/];
const SIGNER_TREZOR = /^@bunker\/signer-trezor(\/|$)/;
const IMPORT_RE = /(?:^|[^\w.$])(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\sfrom\s*)?['"]([^'"]+)['"]|(?:^|[^\w.$])import\s*\(\s*['"]([^'"]+)['"]\s*\)|(?:^|[^\w.$])require\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;

const walk = (dir) => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
const specs = (text) => [...text.matchAll(IMPORT_RE)].map((m) => m[1] ?? m[2] ?? m[3]);

export function checkBoundary(pkgDir) {
  const violations = [];
  const src = join(pkgDir, 'src');
  for (const f of walk(src).filter((p) => /\.(ts|mts|js|mjs)$/.test(p))) {
    const rel = relative(pkgDir, f);
    const text = readFileSync(f, 'utf8'); const relPosix = rel.split(sep).join('/');
    if (FORBIDDEN_RE.test(text)) violations.push(`${rel}: contains a forbidden transaction/typed-data identifier (${text.match(FORBIDDEN_RE)[0]})`);
    if (BUNDLER_SEND_RE.test(text) && relPosix !== SEND_ALLOWED.bundler) violations.push(`${rel}: the user-operation send method may appear only in ${SEND_ALLOWED.bundler}`);
    if (RAW_SEND_RE.test(text) && relPosix !== SEND_ALLOWED.raw) violations.push(`${rel}: the raw-transaction send method may appear only in ${SEND_ALLOWED.raw}`);
    if (EXTERNAL_SEND_RE.test(text) && relPosix !== SEND_ALLOWED.external) violations.push(`${rel}: the wallet transaction-request method may appear only in ${SEND_ALLOWED.external}`);
    if (OUTER_SIGN_RE.test(text) && relPosix !== SEND_ALLOWED.outerSigner) violations.push(`${rel}: outer-transaction signing may appear only in ${SEND_ALLOWED.outerSigner}`);
    if (relPosix.startsWith('src/submit/') && !SUBMIT_FILES.includes(relPosix)) violations.push(`${rel}: is not on the submission-module allowlist (add it to SUBMIT_FILES in the gate AND in test/policy.test.ts after review)`);
    if (relPosix.startsWith('src/submit/') && /from\s+['"]\.\.\/sign\//.test(text)) violations.push(`${rel}: submission code must not import the recovery signing modules`);
    if (!relPosix.startsWith('src/submit/') && /from\s+['"](\.\.\/)+submit\//.test(text)) violations.push(`${rel}: only the submission subpath may import src/submit/`);
    if (relPosix.startsWith('src/sign/') && /from\s+['"]\.\.\/submit\//.test(text)) violations.push(`${rel}: signing modules must not import submission code`);
    if (!SIGNING_ALLOWLIST.includes(relPosix) && !OUTER_SIGNING_ALLOWLIST.includes(relPosix)) {
      if (RESTRICTED_RE.test(text)) violations.push(`${rel}: contains a signing identifier (${text.match(RESTRICTED_RE)[0]}) outside the designated signing modules`);
      if (relPosix.startsWith('src/sign/')) violations.push(`${rel}: is not on the signing-module allowlist (add it to SIGNING_ALLOWLIST in the gate AND in test/policy.test.ts after review)`);
    }
    if (GENERATE_RE.test(text) && relPosix !== 'src/sign/dummy.ts') violations.push(`${rel}: ephemeral key generation is allowed only in src/sign/dummy.ts`);
    for (const s of specs(text)) {
      if (FORBIDDEN.test(s)) violations.push(`${rel}: imports forbidden package ${s}`);
      else if (s.startsWith('.')) { const t = resolve(dirname(f), s); if (!(t === src || t.startsWith(src + sep))) violations.push(`${rel}: relative import ${s} leaves src/`); }
      else if (s.startsWith('node:')) violations.push(`${rel}: imports Node built-in ${s}`);
      else if (SIGNER_TREZOR.test(s)) { if (!['src/hardware.ts', 'src/sign/hardware.ts'].includes(rel.split(sep).join('/')) || s !== '@bunker/signer-trezor') violations.push(`${rel}: @bunker/signer-trezor may only be imported (root entry) by src/hardware.ts and src/sign/hardware.ts`); }
      else if (!ALLOWED_BARE.some((re) => re.test(s))) violations.push(`${rel}: bare import ${s} is not on the runtime allowlist`);
    }
  }
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const name of Object.keys(pkg[field] ?? {})) {
      if (FORBIDDEN.test(`${name}/`)) violations.push(`package.json ${field}: forbidden ${name}`);
      else if (!(ALLOWED_BARE.some((re) => re.test(name)) || name === '@bunker/signer-trezor')) violations.push(`package.json ${field}: ${name} is not on the runtime allowlist`);
    }
  }
  for (const name of Object.keys(pkg.devDependencies ?? {})) if (/^@bunker\//.test(name) && !['@bunker/core', '@bunker/verifier', '@bunker/wallet'].includes(name)) violations.push(`package.json devDependencies: unexpected ${name}`);
  const tests = join(pkgDir, 'test');
  const oracle = join(tests, 'oracle') + sep;
  let tfiles = []; try { tfiles = walk(tests).filter((p) => /\.ts$/.test(p)); } catch { /* no tests dir */ }
  for (const f of tfiles) for (const s of specs(readFileSync(f, 'utf8'))) {
    if (ORACLES.test(s) && !f.startsWith(oracle)) violations.push(`${relative(pkgDir, f)}: imports oracle package ${s} outside test/oracle/`);
    else if (FORBIDDEN.test(s) && !ORACLES.test(s)) violations.push(`${relative(pkgDir, f)}: imports forbidden package ${s}`);
  }
  return violations;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const v = checkBoundary(join(dirname(fileURLToPath(import.meta.url)), '..'));
  if (v.length) { console.error(`BOUNDARY VIOLATIONS (${v.length}):\n- ${v.join('\n- ')}`); process.exit(1); }
  console.log('OK: recovery-core boundary: no forbidden imports, runtime allowlist respected, oracle imports confined to test/oracle/');
}
