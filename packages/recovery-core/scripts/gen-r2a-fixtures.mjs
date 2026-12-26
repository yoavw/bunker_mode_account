#!/usr/bin/env node
// Regenerates the TypeScript-written fixtures that the Python checker (scripts/check_recovery_vectors.py) verifies independently:
//   test/fixtures/operation-signed-ts.json    a SIGNED bunker-recovery-operation/1 built by the planner and signed by the local signer on the fake chain of the tests (throw-away test keys)
//   test/fixtures/keystore-export-n17.json    a keystore written by src/replacement/keystoreExport.ts with the REAL writer parameters (N=2^17, r=8, p=1); throw-away key, public password
// Needs `npm run build` and contracts/out. The Python side also GENERATES its own operation vector (`--generate-fixtures`), which the TypeScript tests read.
import { writeFileSync } from 'node:fs';
import { bytesToHex } from 'viem';
const here = new URL('../', import.meta.url);
const pw = await import(new URL('dist/test/planworld.js', here));
const sw = await import(new URL('dist/test/signworld.js', here));
const plan = await import(new URL('dist/src/plan/index.js', here));
const sign = await import(new URL('dist/src/sign/index.js', here));
const art = await import(new URL('dist/src/artifact/index.js', here));
const rep = await import(new URL('dist/src/replacement/index.js', here));
const w = pw.makeWorld(); const ref = plan.createSessionRef(pw.freshSession());
const p = await pw.planOk(w, { session: ref.state, additions: [pw.pasted(pw.K.F2)], retirements: [pw.K.B] });
const r = await sign.signPlan(p, sign.userSelected(pw.K.A), new sign.LocalSigner({ access: sw.keyAccess() }), ref, { reader: w.reader, backups: new rep.BackupLedger() });
if (r.status !== 'signed') throw new Error(`signing failed: ${r.status}`);
writeFileSync(new URL('test/fixtures/operation-signed-ts.json', here), `${art.serializeOperationArtifact(art.buildOperationArtifact(p, { signature: r.signature, createdAt: '2026-12-10T00:00:00Z', origin: { tool: 'recovery-core-fixture', version: '0' } }))}\n`);
const key = new Uint8Array(32).fill(0x7e);
const ks = rep.encryptKeystore(key, 'r2a-fixture-password');
writeFileSync(new URL('test/fixtures/keystore-export-n17.json', here), `${ks.json}\n`);
console.log('wrote operation-signed-ts.json (authenticator', p.authenticator.address, ') and keystore-export-n17.json (address', ks.address, ')', bytesToHex(key).slice(0, 6));
