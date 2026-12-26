#!/usr/bin/env node
// Generates src/known-implementations.json (decision D3) from the reviewed build artifacts of this repository (contracts/out after `forge build`):
//   * the RUNTIME code hash of SimpleBunkerModeAccount, BunkerAccountFactory and OpenZeppelin's ERC1967Proxy, computed with the immutable regions
//     (deployedBytecode.immutableReferences) ZEROED, because the runtime bytecode embeds deployment-specific values (the EntryPoint address, the implementation's own
//     address). The zeroed values are verified separately by src/implementation.ts (EntryPoint must equal the expected EntryPoint v0.9; `self` must equal the
//     implementation's own address).
//   * the ERC1967Proxy CREATION code (needed to recompute counterfactual addresses offline),
//   * the code hash of the canonical EntryPoint v0.9.0 runtime from tests/bundler/env/genesis.json (canonical deployment at 0x4337...D009).
// Usage: node scripts/gen-implementation-hashes.mjs [--check]   (--check regenerates and fails if src/known-implementations.json differs)
// Immutable kinds: solc keys immutableReferences by AST id, and AST ids differ between compilation contexts (source set, Foundry version), so no id is pinned here.
// scripts/immutable-kinds.mjs identifies each immutable by its DECLARATION in the AST that contracts/foundry.toml (`ast = true`) puts into the artifacts
// (ENTRY_POINT: SimpleBunkerModeAccount.sol, __self: OpenZeppelin UUPSUpgradeable, ACCOUNT_IMPLEMENTATION: BunkerAccountFactory.sol) and FAILS on any unknown, missing,
// ambiguous or inconsistent mapping.
import { readFileSync, writeFileSync } from 'node:fs';
import { keccak256 } from 'viem';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { outReader, resolveImmutableKinds } from './immutable-kinds.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const out = (f) => JSON.parse(readFileSync(join(root, 'contracts', 'out', f), 'utf8'));
export const ENTRYPOINT_V09 = '0x433709009B8330FDa32311DF1C2AFA402eD8D009';

function describe(name, file) {
  const a = out(file);
  const hex = a.deployedBytecode.object;
  if (!/^0x([0-9a-f]{2})+$/.test(hex)) throw new Error(`${name}: runtime bytecode is not plain hex (unlinked library?)`);
  const bytes = Buffer.from(hex.slice(2), 'hex');
  const refs = a.deployedBytecode.immutableReferences ?? {};
  const kinds = resolveImmutableKinds(outReader(join(root, 'contracts', 'out')), file);
  const immutables = [];
  for (const [id, list] of Object.entries(refs)) {
    const kind = kinds[id];
    if (!kind) throw new Error(`${name}: immutable AST id ${id} has no resolved kind`);
    for (const r of list) { if (r.length !== 32) throw new Error(`${name}: immutable ${id} is not 32 bytes`); immutables.push({ kind, start: r.start, length: r.length }); }
  }
  for (const id of Object.keys(kinds)) if (!(id in refs)) throw new Error(`${name}: expected immutable id ${id} not found in the artifact`);
  immutables.sort((x, y) => x.start - y.start);
  const masked = Buffer.from(bytes);
  for (const im of immutables) { if (!masked.subarray(im.start, im.start + im.length).every((b) => b === 0)) throw new Error(`${name}: artifact immutable region is not zero`); masked.fill(0, im.start, im.start + im.length); }
  const md = JSON.parse(a.rawMetadata);
  return { name, codeLength: bytes.length, codeHashMasked: keccak256(`0x${masked.toString('hex')}`), immutables,
    compiler: { version: md.compiler.version, evmVersion: md.settings.evmVersion, optimizer: md.settings.optimizer, viaIR: md.settings.viaIR === true, bytecodeHash: md.settings.metadata?.bytecodeHash ?? 'ipfs' },
    creationCode: a.bytecode.object };
}

export function generate() {
  const account = describe('SimpleBunkerModeAccount', 'SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json');
  const factory = describe('BunkerAccountFactory', 'BunkerAccountFactory.sol/BunkerAccountFactory.json');
  const proxy = describe('ERC1967Proxy', 'ERC1967Proxy.sol/ERC1967Proxy.json');
  if (proxy.immutables.length) throw new Error('ERC1967Proxy is expected to have no immutables');
  const genesis = JSON.parse(readFileSync(join(root, 'tests', 'bundler', 'env', 'genesis.json'), 'utf8'));
  const epEntry = Object.entries(genesis.alloc).find(([k]) => `0x${k}`.toLowerCase() === ENTRYPOINT_V09.toLowerCase());
  if (!epEntry) throw new Error('canonical EntryPoint not found in genesis.json');
  const epCode = epEntry[1].code.startsWith('0x') ? epEntry[1].code : `0x${epEntry[1].code}`;
  const strip = ({ creationCode, ...rest }) => rest;
  return {
    format: 'bunker-known-implementations/1',
    generatedBy: 'packages/recovery-core/scripts/gen-implementation-hashes.mjs from contracts/out (forge build); see docs/recovery/IMPLEMENTATION_TRUST.md',
    entryPoint: ENTRYPOINT_V09,
    entryPointCanonical: { codeHash: keccak256(epCode), codeLength: (epCode.length - 2) / 2, source: 'tests/bundler/env/genesis.json alloc 0x433709009B8330FDa32311DF1C2AFA402eD8D009 (canonical EntryPoint v0.9.0; compiled EntryPoint equals it modulo immutables and metadata trailer: tests/bundler/env/verify-entrypoint.mjs)' },
    account: strip(account),
    factory: strip(factory),
    proxy: { ...strip(proxy), codeHash: proxy.codeHashMasked, creationCode: proxy.creationCode },
  };
}
const text = (j) => `${JSON.stringify(j, null, 1)}\n`;
const target = join(here, '..', 'src', 'known-implementations.json');
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const j = generate();
  if (process.argv.includes('--check')) {
    if (readFileSync(target, 'utf8') !== text(j)) { console.error('src/known-implementations.json differs from the regenerated list'); process.exit(1); }
    console.log('OK: src/known-implementations.json equals the list regenerated from contracts/out');
  } else { writeFileSync(target, text(j)); console.log(`wrote ${target}`); console.log(`account ${j.account.codeHashMasked}  factory ${j.factory.codeHashMasked}  proxy ${j.proxy.codeHash}`); }
}
