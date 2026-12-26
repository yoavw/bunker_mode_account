// STRICT validator of `bunker-recovery-descriptor/1` (docs/recovery/FORMATS.md §2), written independently of the wallet's builder and of any recovery code: it is the oracle that the primary
// wallets' exports (CLI and extension) are tested against, and the same limits the recovery application must enforce. Only `viem` is used (EIP-55 checksum).
//   node tests/recovery-portability/descriptor-validator.mjs FILE...      exits 1 if any file is not a conforming descriptor
import { getAddress } from 'viem';
import { readFileSync } from 'node:fs';

export const LIMITS = { maxBytes: 256 * 1024, maxDepth: 6, maxAuthorities: 256, maxInitialKeys: 32, maxString: 1024, maxExtensionsBytes: 16 * 1024 };
const TOP = new Set(['format', 'createdAt', 'origin', 'chain', 'entryPoint', 'factory', 'account', 'implementation', 'counterfactual', 'derivation', 'authorities', 'hints', 'extensions']);
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const PATH = /^m\/44'\/60'\/\d+'\/9999'\/\d+'\/\d+'\/\d+'\/\d+'$/;

function depthOf(v, d = 1) { if (v === null || typeof v !== 'object') return d; let m = d; for (const x of Array.isArray(v) ? v : Object.values(v)) m = Math.max(m, depthOf(x, d + 1)); return m; }
function* strings(v) { if (typeof v === 'string') yield v; else if (v && typeof v === 'object') for (const x of Array.isArray(v) ? v : Object.values(v)) yield* strings(x); }
function* keys(v) { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { yield k; yield* keys(x); } }

/** @returns {{ ok: boolean, errors: string[], value?: object }} */
export function validateDescriptor(text) {
  const errors = []; const err = (m) => errors.push(m);
  if (typeof text !== 'string') return { ok: false, errors: ['not text'] };
  if (Buffer.byteLength(text) > LIMITS.maxBytes) return { ok: false, errors: ['larger than 256 KiB'] };
  let d; try { d = JSON.parse(text); } catch { return { ok: false, errors: ['not JSON'] }; }
  if (!isObj(d)) return { ok: false, errors: ['not an object'] };
  if (depthOf(d) > LIMITS.maxDepth) err(`JSON nesting deeper than ${LIMITS.maxDepth}`);
  for (const s of strings(d)) if (s.length > LIMITS.maxString) { err('a string is longer than 1024 characters'); break; }
  for (const k of Object.keys(d)) if (!TOP.has(k)) err(`unknown top-level field "${k}"`);
  if (d.format !== 'bunker-recovery-descriptor/1') err('format must be "bunker-recovery-descriptor/1"');
  const only = (o, allowed, where) => { for (const k of Object.keys(o)) if (!allowed.includes(k)) err(`${where}: unknown field "${k}"`); };
  const addr = (x, where) => {
    if (typeof x !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(x)) { err(`${where}: not a 40-hex address`); return false; }
    const body = x.slice(2); if (body !== body.toLowerCase() && body !== body.toUpperCase()) { try { if (getAddress(x.toLowerCase()) !== x) err(`${where}: invalid EIP-55 checksum`); } catch { err(`${where}: bad address`); } }
    return true;
  };
  const hexn = (x, n, where) => { if (typeof x !== 'string' || !new RegExp(`^0x[0-9a-fA-F]{${n * 2}}$`).test(x)) err(`${where}: must be ${n} bytes of hex`); };
  const uint = (x, where, max = 2 ** 53) => { if (!Number.isSafeInteger(x) || x < 0 || x > max) err(`${where}: not a non-negative integer`); };
  if (d.createdAt !== undefined && (typeof d.createdAt !== 'string' || Number.isNaN(Date.parse(d.createdAt)))) err('createdAt: not an ISO-8601 time');
  if (d.origin !== undefined) { if (!isObj(d.origin)) err('origin: not an object'); else { only(d.origin, ['tool', 'version', 'note'], 'origin'); if (typeof d.origin.tool !== 'string' || d.origin.tool.length > 64) err('origin.tool'); if (typeof d.origin.version !== 'string' || d.origin.version.length > 32) err('origin.version'); if (d.origin.note !== undefined && (typeof d.origin.note !== 'string' || d.origin.note.length > 256)) err('origin.note'); } }
  if (!isObj(d.chain)) err('chain: required object'); else { only(d.chain, ['chainId', 'genesisHash'], 'chain'); if (!Number.isSafeInteger(d.chain.chainId) || d.chain.chainId < 1) err('chain.chainId: required positive integer'); if (d.chain.genesisHash !== undefined) hexn(d.chain.genesisHash, 32, 'chain.genesisHash'); }
  for (const k of ['entryPoint', 'factory']) if (d[k] !== undefined) addr(d[k], k);
  if (d.account === undefined) err('account: REQUIRED'); else addr(d.account, 'account');
  if (d.implementation !== undefined) { if (!isObj(d.implementation)) err('implementation: not an object'); else { only(d.implementation, ['address', 'codeHash'], 'implementation'); if (d.implementation.address !== undefined) addr(d.implementation.address, 'implementation.address'); if (d.implementation.codeHash !== undefined) hexn(d.implementation.codeHash, 32, 'implementation.codeHash'); } }
  if (d.counterfactual !== undefined) {
    if (!isObj(d.counterfactual)) err('counterfactual: not an object'); else {
      only(d.counterfactual, ['salt', 'initialKeys'], 'counterfactual'); hexn(d.counterfactual.salt, 32, 'counterfactual.salt');
      if (!Array.isArray(d.counterfactual.initialKeys) || d.counterfactual.initialKeys.length > LIMITS.maxInitialKeys) err('counterfactual.initialKeys: array of at most 32'); else d.counterfactual.initialKeys.forEach((a, i) => addr(a, `counterfactual.initialKeys[${i}]`));
    }
  }
  if (d.derivation !== undefined) { if (!isObj(d.derivation)) err('derivation: not an object'); else { only(d.derivation, ['spec', 'family', 'index'], 'derivation'); if (d.derivation.spec !== 2) err('derivation.spec must be 2'); uint(d.derivation.family, 'derivation.family', 2 ** 31 - 1); uint(d.derivation.index, 'derivation.index', 2 ** 31 - 1); } }
  if (d.authorities !== undefined) {
    if (!Array.isArray(d.authorities) || d.authorities.length > LIMITS.maxAuthorities) err('authorities: array of at most 256'); else {
      const seen = new Set();
      d.authorities.forEach((a, i) => {
        const w = `authorities[${i}]`; if (!isObj(a)) { err(`${w}: not an object`); return; }
        if (addr(a.address, `${w}.address`)) { if (seen.has(a.address.toLowerCase())) err(`${w}: duplicate address`); seen.add(a.address.toLowerCase()); }
        if (a.kind === 'derived') { only(a, ['address', 'kind', 'role', 'path'], w); if (!['emergency', 'rotating'].includes(a.role)) err(`${w}.role`); if (typeof a.path !== 'string' || !PATH.test(a.path)) err(`${w}.path`); }
        else if (a.kind === 'external') { only(a, ['address', 'kind', 'label'], w); /* NO derivation metadata for an external authority */ if (a.label !== undefined && (typeof a.label !== 'string' || a.label.length > 64)) err(`${w}.label`); }
        else err(`${w}.kind must be "derived" or "external"`);
      });
    }
  }
  if (d.hints !== undefined) {
    if (!isObj(d.hints)) err('hints: not an object'); else {
      only(d.hints, ['highWater', 'observedAtBlock', 'complete'], 'hints');
      if (d.hints.highWater !== undefined) { if (!isObj(d.hints.highWater)) err('hints.highWater'); else { only(d.hints.highWater, ['rotating', 'emergency'], 'hints.highWater'); for (const [k, v] of Object.entries(d.hints.highWater)) uint(v, `hints.highWater.${k}`, 2 ** 31 - 1); } }
      if (d.hints.observedAtBlock !== undefined) uint(d.hints.observedAtBlock, 'hints.observedAtBlock');
      if (d.hints.complete !== undefined && typeof d.hints.complete !== 'boolean') err('hints.complete');
    }
  }
  if (d.extensions !== undefined && (!isObj(d.extensions) || Buffer.byteLength(JSON.stringify(d.extensions)) > LIMITS.maxExtensionsBytes)) err('extensions: object of at most 16 KiB');
  // NOTHING SECRET: no key material, mnemonic, extended key, chain code, signature or keystore, by field name or by shape
  for (const k of keys(d)) if (/(private|secret|mnemonic|seed|xpub|xprv|chain_?code|signature|keystore|ciphertext|password|passphrase)/i.test(k)) err(`secret-looking field name "${k}"`);
  for (const s of strings(d)) { if (/^[xyz](pub|prv)[1-9A-HJ-NP-Za-km-z]{20,}/.test(s)) err('an extended key (xpub/xprv) appears'); if (/^(\w+ ){11,23}\w+$/.test(s) && /^[a-z ]+$/.test(s)) err('a mnemonic-like phrase appears'); }
  const hexes = [...strings(d)].filter((s) => /^0x[0-9a-fA-F]{64}$/.test(s));
  const allowed = new Set([d.chain?.genesisHash, d.counterfactual?.salt, d.implementation?.codeHash].filter(Boolean).map((s) => s.toLowerCase()));
  for (const h of hexes) if (!allowed.has(h.toLowerCase())) err(`an unexplained 32-byte value ${h.slice(0, 12)}… (only genesisHash, salt and codeHash are allowed: a private key would look like this)`);
  return { ok: errors.length === 0, errors, value: errors.length ? undefined : d };
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  let bad = 0; for (const f of process.argv.slice(2)) { const r = validateDescriptor(readFileSync(f, 'utf8')); console.log(`${r.ok ? 'PASS' : 'FAIL'} ${f}${r.ok ? '' : `\n  - ${r.errors.join('\n  - ')}`}`); if (!r.ok) bad++; }
  process.exit(bad ? 1 : 0);
}
