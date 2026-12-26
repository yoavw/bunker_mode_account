// Cross-implementation fixtures: the operation artifact WRITTEN BY PYTHON (scripts/check_recovery_vectors.py --generate-fixtures) is parsed, hashed and verified by TypeScript, and the one WRITTEN BY
// TYPESCRIPT (scripts/gen-r2a-fixtures.mjs) is verified by Python (the checker). Both must agree on calldata, userOpHash, the canonical plan hash and the signature.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importOperationArtifact, inspectOperationArtifact, parseOperationArtifact, serializeOperationArtifact } from '../src/artifact/operation.ts';
import { importKeystore } from '../src/keystore.ts';
import { newSession } from '../src/session.ts';
import { fixture } from './helpers.ts';

for (const name of ['operation-signed-py.json', 'operation-signed-ts.json']) {
  test(`fixture ${name}: strict parse, recomputed hashes, shape and signature all agree`, async () => {
    const text = fixture(name); const a = parseOperationArtifact(text); const i = await inspectOperationArtifact(a);
    assert.equal(i.hashMatches, true); assert.equal(i.planHashMatches, true, 'the canonical plan hash differs from the other implementation'); assert.deepEqual(i.shape.reasons, []); assert.equal(i.signature.valid, true); assert.equal(i.signature.kind, 'personal');
    assert.equal(i.recomputedPlanHash, a.plan.planHash); assert.equal(i.recomputedUserOpHash, a.userOpHash);
    assert.equal(serializeOperationArtifact(a), text.trimEnd(), 'the writers agree on the byte form');
    const r = await importOperationArtifact(a, { session: newSession(a.binding.account, a.binding.chainId, { genesisHash: a.binding.genesisHash, entryPoint: a.binding.entryPoint, ...(a.binding.factory ? { factory: a.binding.factory } : {}) }), context: a.binding, source: name });
    assert.equal(r.signatureValid, true); assert.equal(r.exposureRecorded, true); assert.equal(r.submissionEligibility, 'unchecked');
  });
}
test('the TypeScript-written keystore export fixture (real writer parameters) is read by the independent importer', async () => {
  const k = await importKeystore(fixture('keystore-export-n17.json'), 'r2a-fixture-password'); assert.equal(k.address, '0x3C6E03FB0CAE74925098CfbfB09e173ee9a54B68'); assert.equal(k.weakKdf, undefined);
});
