// Reproducibility check (offline): the EntryPoint v0.9.0 that this repo COMPILES (contracts/lib/account-abstraction, pinned commit, forge build)
// must equal the canonical deployed one in genesis.json outside the immutables and the CBOR metadata trailer. Run after `forge build`.
import { readFileSync } from 'node:fs';
const art = JSON.parse(readFileSync(new URL('../../../contracts/out/EntryPoint.sol/EntryPoint.json', import.meta.url), 'utf8'));
const g = JSON.parse(readFileSync(new URL('./genesis.json', import.meta.url), 'utf8'));
const ours = Buffer.from(art.deployedBytecode.object.slice(2), 'hex');
const main = Buffer.from(g.alloc['433709009B8330FDa32311DF1C2AFA402eD8D009'].code.slice(2), 'hex');
const strip = (b) => b.subarray(0, b.length - (b.readUInt16BE(b.length - 2) + 2));
const o = strip(ours), m = strip(main);
const mask = new Uint8Array(o.length);
for (const refs of Object.values(art.deployedBytecode.immutableReferences)) for (const r of refs) mask.fill(1, r.start, r.start + r.length);
let diff = 0; for (let i = 0; i < Math.min(o.length, m.length); i++) if (!mask[i] && o[i] !== m[i]) diff++;
console.log(`compiled body ${o.length} bytes, canonical body ${m.length} bytes, differing non-immutable bytes: ${diff}, immutable bytes masked: ${mask.reduce((a, b) => a + b, 0)}`);
console.log(`metadata trailers: ours ${ours.length - o.length} bytes (bytecode_hash=none), canonical ${main.length - m.length} bytes (ipfs hash)`);
if (o.length !== m.length || diff !== 0) { console.error('MISMATCH: compiled EntryPoint differs from the canonical deployment'); process.exit(1); }
console.log('OK: compiled EntryPoint v0.9.0 == canonical deployed EntryPoint (modulo immutables and metadata trailer)');
