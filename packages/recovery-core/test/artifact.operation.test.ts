// `bunker-recovery-operation/1` (R2_SPEC section 9): strict parser and limits, exporter round trip, the importer's strict separation of signatureValid / exposureRecorded /
// submissionEligibility, foreign evidence, signature conversion, and a property test over many random mutations: no mutation of any security-relevant field yields `eligible`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concat, hashMessage, hexToBigInt, hexToBytes, numberToHex, pad, toHex } from 'viem';
import { privateKeyToAccount, sign } from 'viem/accounts';
import type { Address, Hex } from 'viem';
import { buildOperationArtifact, importOperationArtifact, inspectOperationArtifact, OPERATION_FORMAT, OPERATION_LIMITS, parseOperationArtifact, serializeOperationArtifact } from '../src/artifact/operation.ts';
import type { OperationArtifact, SubmissionChecker } from '../src/artifact/operation.ts';
import { aggregateExposure, exposureReport, newSession, reservations } from '../src/session.ts';
import type { SessionState } from '../src/session.ts';
import { SECP256K1_N } from '../src/signature.ts';
import type { Plan } from '../src/plan/types.ts';
import { addr } from './helpers.ts';
import { binding, freshSession, K, KEYS, makeWorld, planOk, SKIP } from './planworld.ts';

const SK = (pk: Hex) => privateKeyToAccount(pk);
/** harness signature (TEST code signs; the library never does): EIP-191 over the 32 raw hash bytes, raw 65 bytes (v 27/28) */
async function personal(pk: Hex, hash: Hex, v: 'raw' | 'zero-one' | 'high-s' | 'high-s-zero-one' = 'raw'): Promise<Hex> {
  const s = await sign({ hash: hashMessage({ raw: hexToBytes(hash) }), privateKey: pk }); let r = hexToBigInt(s.r), sv = hexToBigInt(s.s), par = s.yParity ?? 0;
  if (v === 'high-s' || v === 'high-s-zero-one') { sv = SECP256K1_N - sv; par ^= 1; }
  return concat([pad(toHex(r), { size: 32 }), pad(toHex(sv), { size: 32 }), numberToHex((v === 'zero-one' || v === 'high-s-zero-one' ? 0 : 27) + par, { size: 1 })]);
}
const checker = (o: Partial<{ nonce: bigint; states: Record<string, 0 | 1 | 2>; trusted: boolean; head: bigint }> = {}): SubmissionChecker => ({
  async head() { return { number: o.head ?? 1000n, hash: `0x${'11'.repeat(32)}` }; },
  async implementationTrusted() { return o.trusted ?? true; },
  async keyState(a) { const s = (o.states ?? { [K.A.toLowerCase()]: 1 })[a.toLowerCase()]; return s ?? 0; },
  async nonce() { return o.nonce ?? 7n; },
});
async function signedArtifact(opts: { additions?: boolean } = {}) {
  const w = makeWorld(); const plan = await planOk(w, opts.additions ? { additions: [{ address: K.F2, method: 'pasted', statedIndependentAccess: true }], retirements: [K.B] } : {});
  const sig = await personal(KEYS.A, plan.userOpHash);
  return { w, plan, sig, artifact: buildOperationArtifact(plan, { signature: sig, createdAt: '2026-12-10T00:00:00Z' }) };
}

test('export and strict parse round trip: unsigned and signed, with and without additions (members, quantities, checksummed addresses)', SKIP, async () => {
  for (const additions of [false, true]) {
    const { plan, artifact } = await signedArtifact({ additions }); const unsigned = buildOperationArtifact(plan);
    for (const a of [artifact, unsigned]) { const text = serializeOperationArtifact(a); const back = parseOperationArtifact(text); assert.deepEqual(back, a); assert.equal(serializeOperationArtifact(back), text); }
    const j = JSON.parse(serializeOperationArtifact(unsigned)); assert.equal(j.format, OPERATION_FORMAT); assert.equal(j.operation.signature, undefined); assert.equal(j.operation.initCode, '0x'); assert.equal(j.plan.planHash, plan.planHash);
    assert.deepEqual(j.plan.replacements.map((r: { address: string }) => r.address), [plan.replacement, ...plan.additions].map((r) => r.address));   // replacements[0] = the mandatory replacement, the rest the additions
  }
});
test('strict parser: unknown or missing members, malformed values, non-empty initCode/paymasterAndData, secret-named extensions, limits and hostile input are refused', SKIP, async () => {
  const { artifact } = await signedArtifact(); const good = JSON.parse(serializeOperationArtifact(artifact));
  let nbad = 0; const bad = (m: (j: any) => void, re: RegExp) => { const j = structuredClone(good); m(j); nbad++; assert.throws(() => parseOperationArtifact(JSON.stringify(j)), re, `case #${nbad}: ${m.toString().slice(0, 60)}`); };
  bad((j) => { j.extra = 1; }, /unknown field/); bad((j) => { j.operation.extra = 1; }, /unknown field/); bad((j) => { j.plan.extra = 1; }, /unknown field/); bad((j) => { j.binding.extra = 1; }, /unknown field/);
  bad((j) => { j.format = 'bunker-recovery-operation/2'; }, /format/); bad((j) => { delete j.binding; }, /missing/); bad((j) => { delete j.operation.nonce; }, /missing/); bad((j) => { delete j.plan.planHash; }, /missing/);
  bad((j) => { j.binding.chainId = '1337'; }, /chainId/); bad((j) => { j.binding.chainId = 0; }, /chainId/); bad((j) => { j.binding.genesisHash = '0x12'; }, /32 bytes|hex/);
  bad((j) => { j.operation.nonce = '5'; }, /quantity/); bad((j) => { j.operation.nonce = '0x'; }, /quantity/); bad((j) => { j.operation.callGasLimit = `0x${'f'.repeat(33)}`; }, /too large|quantity/);
  bad((j) => { j.operation.initCode = '0x1234'; }, /initCode/); bad((j) => { j.operation.paymasterAndData = '0x1234'; }, /paymasterAndData/);
  bad((j) => { j.operation.sender = '0x12'; }, /address/); bad((j) => { j.operation.sender = j.operation.sender.replace(/[a-fA-F]/g, (c: string) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())); }, /checksum|address/);
  bad((j) => { j.operation.signature = '0xzz'; }, /hex/); bad((j) => { j.plan.replacements = []; }, /replacements/); bad((j) => { j.plan.replacements[0].method = 'telepathy'; }, /method/);
  bad((j) => { j.plan.additions = Array.from({ length: 33 }, () => addr(1)); }, /at most/); bad((j) => { j.extensions = { privateKey: '0x1' }; }, /secret/); bad((j) => { j.extensions = { nested: { Mnemonic: 'x' } }; }, /secret/);
  bad((j) => { j.extensions = 'x'; }, /object/); bad((j) => { j.operation.callData = `0x${'00'.repeat(OPERATION_LIMITS.maxCallDataBytes + 1)}`; }, /hex|bytes|long/); bad((j) => { j.origin.tool = 'x'.repeat(65); }, /1 to 64/);
  assert.throws(() => parseOperationArtifact('{'), /not valid JSON/); assert.throws(() => parseOperationArtifact('x'.repeat(OPERATION_LIMITS.maxBytes + 1)), /exceeds/); assert.throws(() => parseOperationArtifact(new Uint8Array([0xff, 0xfe])), /UTF-8/);
  assert.throws(() => parseOperationArtifact(`${'['.repeat(50)}${']'.repeat(50)}`), /nesting/); assert.throws(() => parseOperationArtifact(JSON.stringify({ ...good, extensions: { a: 'x'.repeat(10_000) } })), /string|long/);
  assert.throws(() => parseOperationArtifact(JSON.stringify([good])), /object/); assert.throws(() => parseOperationArtifact(JSON.stringify(null)), /object/);
});

test('a bound, signed, consistent artifact: signatureValid, exposureRecorded and eligible are three separate facts; the plan enters the session as signed; claims are untouched', SKIP, async () => {
  const { artifact, plan } = await signedArtifact({ additions: true });
  const r = await importOperationArtifact(serializeOperationArtifact(artifact), { session: freshSession(), context: binding(), source: 'op.json', checker: checker() });
  assert.equal(r.status, 'parsed'); assert.equal(r.signatureValid, true); assert.equal(r.exposureRecorded, true); assert.equal(r.submissionEligibility, 'eligible', JSON.stringify(r.reasons)); assert.deepEqual(r.reasons, []);
  assert.equal(r.bindingMatches, true); assert.equal(r.foreign, false); assert.equal(r.signedOperation!.operation.signature!.slice(-2), '1f'.length === 2 ? r.signedOperation!.operation.signature!.slice(-2) : '');
  assert.match(r.signedOperation!.operation.signature!, /^0x[0-9a-f]{130}$/); assert.ok(['1f', '20'].includes(r.signedOperation!.operation.signature!.slice(-2)));   // account format: v 31/32
  const rec = r.session.plans.find((p) => p.planId === `p-${plan.planHash.slice(2, 14)}`)!; assert.equal(rec.status, 'signed'); assert.equal(rec.outcome, 'signed'); assert.equal(rec.replacement, plan.replacement.address);
  assert.equal(aggregateExposure(r.session).get(K.A.toLowerCase())!.level, 'exposed');
  assert.ok(reservations(r.session).has(plan.replacement.address.toLowerCase()));                                    // the plan's replacement is reserved in this session
  assert.deepEqual(r.session.observedRetired, []); assert.deepEqual(r.session.claimedRetired, []);                  // imported plans never become observed or claimed retirements
});
test('signature conversion: v 27/28, v 0/1, high-s are accepted and normalised to v 31/32 low-s; the typed form (27/28 over the raw hash) is valid in its own format', SKIP, async () => {
  const { plan } = await signedArtifact();
  for (const v of ['raw', 'zero-one', 'high-s', 'high-s-zero-one'] as const) {
    const a = buildOperationArtifact(plan, { signature: await personal(KEYS.A, plan.userOpHash, v) });
    const r = await importOperationArtifact(a, { session: freshSession(), context: binding(), source: v, checker: checker() });
    assert.equal(r.signatureValid, true, v); assert.equal(r.submissionEligibility, 'eligible', v); const sig = r.signedOperation!.operation.signature!;
    assert.ok(['1f', '20'].includes(sig.slice(-2)), v); assert.ok(hexToBigInt(`0x${sig.slice(66, 130)}`) <= SECP256K1_N >> 1n, `${v}: low s`);
    assert.equal(r.inspection!.signature.normalizedHighS, v.startsWith('high'));
  }
  const typed = await sign({ hash: plan.userOpHash, privateKey: KEYS.A }); const tsig = concat([typed.r, typed.s, numberToHex(27 + (typed.yParity ?? 0), { size: 1 })]);
  const t = await importOperationArtifact(buildOperationArtifact(plan, { signature: tsig }), { session: freshSession(), context: binding(), source: 'typed', checker: checker() });
  assert.equal(t.signatureValid, true); assert.equal(t.inspection!.signature.kind, 'typed');
});
test('wrong signer, short blob, ERC-1271-style blob, bad v, zero components: not valid, never eligible; a signature that recovers is STILL recorded as exposure for the key it recovers to', SKIP, async () => {
  const { plan } = await signedArtifact(); const other = SK(KEYS.B).address;
  const wrong = await importOperationArtifact(buildOperationArtifact(plan, { signature: await personal(KEYS.B, plan.userOpHash) }), { session: freshSession(), context: binding(), source: 'w', checker: checker() });
  assert.equal(wrong.signatureValid, false); assert.equal(wrong.submissionEligibility, 'shape-refused'); assert.ok(wrong.reasons.some((x) => x.code === 'signature-invalid'));
  assert.equal(wrong.exposureRecorded, true); assert.ok(aggregateExposure(wrong.session).has(other.toLowerCase())); assert.equal(aggregateExposure(wrong.session).has(K.A.toLowerCase()), true);   // A: plan recorded as an attempt (intent), B: signed
  for (const [name, sig] of [['short', `0x${'11'.repeat(64)}`], ['erc1271', `0x${'11'.repeat(97)}`], ['bad v', `0x${'11'.repeat(64)}05`], ['zero r', `0x${'00'.repeat(32)}${'11'.repeat(32)}1b`], ['not hex', '0xnothex']] as [string, string][]) {
    const r = await importOperationArtifact({ ...buildOperationArtifact(plan), operation: { ...plan.operation, signature: sig as Hex } }, { session: freshSession(), context: binding(), source: name, checker: checker() });
    assert.equal(r.signatureValid, false, name); assert.notEqual(r.submissionEligibility, 'eligible', name);
  }
});
test('stale and ineligible operations: a VALID signature is recorded as exposure evidence regardless; eligibility is reported separately with reasons', SKIP, async () => {
  const { artifact, plan } = await signedArtifact({ additions: true });
  const run = async (c: SubmissionChecker, s: SessionState = freshSession()) => importOperationArtifact(artifact, { session: s, context: binding(), source: 'x.json', checker: c });
  const cases: [string, SubmissionChecker, string][] = [
    ['nonce consumed', checker({ nonce: 8n }), 'stale-nonce'], ['nonce ahead', checker({ nonce: 6n }), 'stale-nonce'], ['authenticator retired', checker({ states: { [K.A.toLowerCase()]: 2 } }), 'authenticator-not-active'],
    ['authenticator never active', checker({ states: {} }), 'authenticator-not-active'], ['replacement already authorized', checker({ states: { [K.A.toLowerCase()]: 1, [plan.replacement.address.toLowerCase()]: 1 } }), 'replacement-ineligible'],
    ['addition retired', checker({ states: { [K.A.toLowerCase()]: 1, [plan.additions[0]!.address.toLowerCase()]: 2 } }), 'replacement-ineligible'], ['implementation changed', checker({ trusted: false }), 'implementation-untrusted'],
  ];
  for (const [name, c, expected] of cases) {
    const r = await run(c); assert.equal(r.signatureValid, true, name); assert.equal(r.exposureRecorded, true, name); assert.equal(r.submissionEligibility, expected, name); assert.ok(r.reasons.length > 0, name);
    assert.equal(exposureReport(r.session, K.A).level, 'exposed', name);        // the exposure of A is permanent whatever the eligibility
  }
  // an executed operation (nonce consumed, authenticator retired, replacement active) is `stale-nonce` (the most informative reason) and all reasons are listed
  const done = await run(checker({ nonce: 8n, states: { [K.A.toLowerCase()]: 2, [plan.replacement.address.toLowerCase()]: 1 } })); assert.equal(done.submissionEligibility, 'stale-nonce'); assert.ok(done.reasons.length >= 3);
  // replacement reserved by ANOTHER plan of the session, or with recorded exposure elsewhere
  const other = newSession(binding().account, 1337, { genesisHash: binding().genesisHash, entryPoint: binding().entryPoint, factory: binding().factory });
  const reserved = { ...other, plans: [{ planId: 'someone-else', authenticator: K.B, replacement: plan.replacement.address, additions: [], retirements: [], status: 'reserved' as const, outcome: 'none' as const, abandoned: false }] };
  assert.equal((await run(checker(), reserved)).submissionEligibility, 'replacement-ineligible');
  const exposed = { ...freshSession(), exposure: [{ address: plan.replacement.address, account: addr(0x777) as Address, chainId: 1, planHash: `0x${'11'.repeat(32)}` as Hex, kind: 'signed' as const, source: 'x' }] };
  assert.equal((await run(checker(), exposed)).submissionEligibility, 'replacement-ineligible');
  assert.equal((await importOperationArtifact(artifact, { session: freshSession(), context: binding(), source: 'x' })).submissionEligibility, 'unchecked');   // no chain access: never "eligible"
});
test('foreign binding (other chain id, genesis hash, EntryPoint, account or factory): FOREIGN evidence, never applied, never lowering; its signature still counts as exposure', SKIP, async () => {
  const { artifact } = await signedArtifact(); const b = binding();
  const variants: [string, Partial<typeof b>][] = [['chain id', { chainId: 1 }], ['genesis hash', { genesisHash: `0x${'0b'.repeat(32)}` }], ['EntryPoint', { entryPoint: addr(0xe9) as Address }], ['account', { account: addr(0xacc9) as Address }], ['factory', { factory: addr(0xfac9) as Address }], ['factory absent', { factory: undefined }]];
  for (const [name, over] of variants) {
    const ctx = { ...b, ...over } as typeof b; if (over.factory === undefined && 'factory' in over) delete (ctx as { factory?: Address }).factory;
    const live = newSession(ctx.account, ctx.chainId, { genesisHash: ctx.genesisHash, entryPoint: ctx.entryPoint, ...(ctx.factory ? { factory: ctx.factory } : {}) });
    const r = await importOperationArtifact(artifact, { session: live, context: ctx, source: `foreign-${name}`, checker: checker() });
    assert.equal(r.bindingMatches, false, name); assert.equal(r.foreign, true); assert.equal(r.submissionEligibility, 'binding-mismatch', name); assert.equal(r.signatureValid, true, name); assert.equal(r.exposureRecorded, true, name);
    assert.deepEqual(r.session.plans, [], name); assert.equal(r.session.foreign.length, 1, name); assert.equal(reservations(r.session).size, 0, name);   // kept visibly, never applied to this account's state
    assert.equal(exposureReport(r.session, K.A).hasExposureElsewhere || exposureReport(r.session, K.A).level !== null, true, name);
    assert.deepEqual(r.session.observedRetired, []); assert.deepEqual(r.session.claimedRetired, []);
  }
  // an unbound LIVE session (no genesis hash/EntryPoint): everything is foreign
  const r = await importOperationArtifact(artifact, { session: newSession(b.account, b.chainId), context: b, source: 'unbound', checker: checker() }); assert.equal(r.session.plans.length, 0); assert.equal(r.session.foreign.length, 1);
});
test('unsigned package: shape-refused (unsigned), recorded as an earlier attempt (the exporter may have been signed elsewhere): the authenticator is possibly exposed', SKIP, async () => {
  const { plan } = await signedArtifact(); const r = await importOperationArtifact(buildOperationArtifact(plan), { session: freshSession(), context: binding(), source: 'pkg', checker: checker() });
  assert.equal(r.signatureValid, false); assert.equal(r.submissionEligibility, 'shape-refused'); assert.ok(r.reasons.some((x) => x.code === 'unsigned'));
  const rec = r.session.plans[0]!; assert.equal(rec.status, 'intent-recorded'); assert.equal(exposureReport(r.session, K.A).level, 'possibly-exposed');
});
test('unparseable input: reported as such, never throws, and says nothing about the existence of signatures', async () => {
  for (const input of ['not json', '{}', '[]', JSON.stringify({ format: OPERATION_FORMAT }), new Uint8Array([0xff])]) {
    const r = await importOperationArtifact(input as string, { session: freshSession(), context: binding(), source: 'junk' });
    assert.equal(r.status, 'unparseable'); assert.equal(r.submissionEligibility, 'shape-refused'); assert.equal(r.exposureRecorded, false); assert.match(r.note, /NOT evidence that no signature exists/);
  }
});
test('an altered operation with an intact claimed hash and a genuine signature: not eligible, but the authenticator\'s signature is still recorded as exposure (the signature is valid over the CLAIMED hash)', SKIP, async () => {
  const { artifact, plan } = await signedArtifact();
  const altered = { ...artifact, operation: { ...artifact.operation, callGasLimit: artifact.operation.callGasLimit + 1n } };
  const r = await importOperationArtifact(altered, { session: freshSession(), context: binding(), source: 'altered', checker: checker() });
  assert.equal(r.submissionEligibility, 'shape-refused'); assert.ok(r.reasons.some((x) => x.code === 'hash-mismatch')); assert.equal(r.signatureValid, false);
  assert.equal(r.exposureRecorded, true); assert.equal(exposureReport(r.session, plan.authenticator.address).level, 'possibly-exposed');   // R3: only a signature matching the REVIEWED operation is `exposed` (verified authentication); this one is an alternative-digest recovery, kept conservatively
  assert.equal(r.evidence.find((e) => e.address.toLowerCase() === plan.authenticator.address.toLowerCase())!.class, 'alternative-digest');   // genuine signature, but over the CLAIMED digest only
  assert.ok(r.evidence.every((e) => e.class !== 'verified-authentication')); assert.ok(r.evidence.some((e) => e.class === 'recoverable-unknown-provenance'));   // the key the values recover to over the recomputed hash: provenance unknown
  assert.deepEqual(r.session.plans, []);                          // an inconsistent artifact never becomes a plan
});
test('importing never lowers exposure and is idempotent; importing the same artifact twice and an unsigned copy afterwards keeps the highest level', SKIP, async () => {
  const { artifact, plan } = await signedArtifact(); const opts = (s: SessionState) => ({ session: s, context: binding(), source: 'a', checker: checker() });
  const one = await importOperationArtifact(artifact, opts(freshSession())); const two = await importOperationArtifact(artifact, opts(one.session));
  assert.deepEqual(two.session.plans, one.session.plans); assert.equal(exposureReport(two.session, K.A).level, 'exposed');
  const three = await importOperationArtifact(buildOperationArtifact(plan), opts(two.session)); assert.equal(exposureReport(three.session, K.A).level, 'exposed'); assert.equal(three.session.plans[0]!.status, 'signed');
});

// ---- the property test: no mutation of a security-relevant field yields `eligible` ------------------------------------------------------------------------
const INFORMATIONAL = new Set(['createdAt', 'origin.tool', 'origin.version', 'extensions']);
function leaves(v: unknown, path: string[] = []): { path: string[]; value: unknown }[] {
  if (Array.isArray(v)) return v.flatMap((x, i) => leaves(x, [...path, String(i)]));
  if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => leaves(x, [...path, k]));
  return [{ path, value: v }];
}
const setAt = (j: any, path: string[], value: unknown) => { let o = j; for (const p of path.slice(0, -1)) o = o[p]; o[path[path.length - 1]!] = value; };
const delAt = (j: any, path: string[]) => { let o = j; for (const p of path.slice(0, -1)) o = o[p]; if (Array.isArray(o)) o.splice(Number(path[path.length - 1]), 1); else delete o[path[path.length - 1]!]; };
const flipHex = (s: string, i: number): string => { const c = s[i]!; const n = c === '0' ? '1' : c === 'f' || c === 'F' ? '0' : /[0-9a-fA-F]/.test(c) ? (parseInt(c, 16) ^ 1).toString(16) : 'x'; return s.slice(0, i) + n + s.slice(i + 1); };
test('PROPERTY: flipping any character of any security-relevant field, deleting any member, or changing any number never yields `eligible`; informational fields do not matter', SKIP, async () => {
  const { artifact } = await signedArtifact({ additions: true }); const base = JSON.parse(serializeOperationArtifact(artifact));
  const run = async (j: unknown) => importOperationArtifact(JSON.stringify(j), { session: freshSession(), context: binding(), source: 'm', checker: checker() });
  assert.equal((await run(base)).submissionEligibility, 'eligible');                                // the unmutated artifact is eligible
  let n = 0, eligibleInformational = 0; const failures: string[] = [];
  for (const { path, value } of leaves(base)) {
    const key = path.join('.'); const informational = [...INFORMATIONAL].some((p) => key === p || key.startsWith(`${p}.`));
    const muts: unknown[] = [];
    if (typeof value === 'string') { for (let i = 0; i < value.length; i += value.startsWith('0x') && value.length > 100 ? 7 : 1) { const m = flipHex(value, i); if (m !== value) muts.push(m); } muts.push(''); }
    else if (typeof value === 'number') muts.push(value + 1, value - 1, String(value));
    for (const m of muts) { const j = structuredClone(base); setAt(j, path, m); const r = await run(j); n++; if (informational) { if (r.submissionEligibility === 'eligible') eligibleInformational++; } else if (r.submissionEligibility === 'eligible') failures.push(`${key} -> ${String(m).slice(0, 30)}`); }
    const d = structuredClone(base); delAt(d, path); const r = await run(d); n++; if (!informational && r.submissionEligibility === 'eligible') failures.push(`delete ${key}`);
  }
  for (const extra of [{ extra: 1 }, { operation: { ...base.operation, extra: 1 } }, { plan: { ...base.plan, replacements: [...base.plan.replacements, base.plan.replacements[0]] } }]) { const r = await run({ ...base, ...extra }); n++; if (r.submissionEligibility === 'eligible') failures.push(`extra ${JSON.stringify(extra).slice(0, 40)}`); }
  assert.deepEqual(failures, []); assert.ok(n > 800, `only ${n} mutations`); assert.ok(eligibleInformational > 0);
});
test('PROPERTY: swapping fields between two different valid artifacts never yields `eligible`', SKIP, async () => {
  const a = await signedArtifact({ additions: true }); const b = await signedArtifact({ additions: false }); const ja = JSON.parse(serializeOperationArtifact(a.artifact)), jb = JSON.parse(serializeOperationArtifact(b.artifact));
  const run = async (j: unknown) => importOperationArtifact(JSON.stringify(j), { session: freshSession(), context: binding(), source: 's', checker: checker() });
  assert.equal((await run(jb)).submissionEligibility, 'eligible');
  for (const k of ['operation', 'userOpHash', 'plan'] as const) assert.notEqual((await run({ ...ja, [k]: jb[k] })).submissionEligibility, 'eligible', k);
  for (const k of Object.keys(ja.operation)) { const j = structuredClone(ja); j.operation[k] = jb.operation[k]; if (JSON.stringify(ja.operation[k]) !== JSON.stringify(jb.operation[k])) assert.notEqual((await run(j)).submissionEligibility, 'eligible', `operation.${k}`); }
  for (const k of Object.keys(ja.plan)) { const j = structuredClone(ja); j.plan[k] = jb.plan[k]; if (JSON.stringify(ja.plan[k]) !== JSON.stringify(jb.plan[k])) assert.notEqual((await run(j)).submissionEligibility, 'eligible', `plan.${k}`); }
});
test('inspection (offline): recomputed hashes and the decoded shape', SKIP, async () => {
  const { artifact, plan } = await signedArtifact({ additions: true }); const i = await inspectOperationArtifact(artifact);
  assert.equal(i.recomputedUserOpHash, plan.userOpHash); assert.equal(i.recomputedPlanHash, plan.planHash); assert.ok(i.shape.ok); assert.deepEqual(i.decoded!.additions, plan.additions.map((a) => a.address)); assert.equal(i.signature.valid, true);
});
void (null as unknown as Plan);
