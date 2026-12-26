import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DESCRIPTOR_FORMAT, parseDescriptor } from '@bunker/recovery-core';
import type { DiscoveryResult } from '@bunker/recovery-core';
import { resolveEndpoint } from '../src/chain.ts';
import { CORS_HELP, explainError, explainLedger } from '../src/errors.ts';
import { RpcError, KeystoreError, ParseError } from '@bunker/recovery-core';
import { buildSecurityView, completenessWords, EQUAL_AUTHORITY_TEXT } from '../src/explain.ts';
import { buildDescriptor, buildSummaryText } from '../src/export.ts';
import { chainLabel, parseOptionalBlock, parseUint, stateWord } from '../src/format.ts';
import { buildDiscoveryReport, DISCOVERY_REPORT_FORMAT } from '../src/export.ts';
import { workingSession } from '../src/evidence.ts';
import { addPlan, importSession, newSession, parseSession, serializeSession, updatePlan } from '@bunker/recovery-core';
import { localChecks, verdictOf } from '../src/verify.ts';
import { collectHints, labelsFor } from '../src/discover.ts';
import { BUNDLER_STATE_WORDS, COMPLETION_WORDS, DIRECT_STATE_WORDS, EVIDENCE_WORDS, EXPOSURE_KIND_WORDS, LOSS_TEXT, STALE_WORDS } from '../src/words.ts';
import { EXPOSURE_KINDS } from '@bunker/recovery-core';
import type { AccessRecord, AppState, VerifiedAccount } from '../src/state.ts';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as `0x${string}`;
const ACCOUNT = A(0xacc), E0 = A(0xe0), X = A(0xff), R0 = A(0xb0), UNKNOWN = A(0x77);
const mkDiscovery = (over: Partial<DiscoveryResult> = {}): DiscoveryResult => ({
  account: ACCOUNT, pinnedBlock: { number: 100n, hash: `0x${'11'.repeat(32)}`, requested: 'latest', hashStillCanonical: true },
  implementation: { classification: 'trusted-current' } as never, creation: { block: 5n, source: 'factory-log', implementation: null },
  authorities: [{ address: E0, state: 1, inLogs: true, sources: ['log'], paths: [] }, { address: X, state: 1, inLogs: true, sources: ['log'], paths: [] }, { address: R0, state: 2, inLogs: true, sources: ['log'], paths: [] }, { address: UNKNOWN, state: 0, inLogs: false, sources: ['hint'], paths: [] }],
  coveredRanges: [{ from: 5n, to: 100n }], failedRanges: [], implementationChangeEvidence: { upgradedEvents: [], creationImplementation: null, currentImplementation: null, upgradeEvidence: false, initialEventSeen: true },
  crossCheck: { enabled: false, disagreements: [], secondaryFailures: [] }, canonicality: 'verified-at-time', canonicalityDetail: { primary: 'same hash' }, usableForDecisions: true, observedGaps: { failedRanges: [], uncoveredRanges: [], rpcDisagreements: [] }, conditions: [{ id: 'rpc-log-completeness', text: 'a1' }], assumptions: ['a1'], incompleteReasons: [], unknownAuthoritiesPossible: true, completeness: 'conditional', statement: 'CONDITIONAL ...', requests: 3, ...over,
});
const access = (kind: AccessRecord['kind'], entries: AccessRecord['entries']): AccessRecord => ({ id: 'x', kind, label: kind === 'ledger' ? 'Ledger' : 'Wallet', entries, warnings: [] });
const verified = (over: Partial<VerifiedAccount> = {}): VerifiedAccount => ({
  account: ACCOUNT, chainId: 1337n, chainIdSource: 'user', entryPoint: '0x433709009B8330FDa32311DF1C2AFA402eD8D009', factory: A(0xfac), pin: { number: 100n, hash: `0x${'11'.repeat(32)}`, requested: 'latest' }, endpointLabel: 'http://127.0.0.1:1',
  identity: { ok: true, checks: [], block: 100n }, implementation: { classification: 'trusted-current', reasons: [], implementation: A(0x1), evaluation: { codeHashRaw: `0x${'22'.repeat(32)}` } } as never, descriptorChecks: [], localChecks: [], crossCheck: { enabled: false, disagreements: [], secondaryFailures: [] }, trust: [], verdict: 'consistent', reader: undefined as never, ...over,
});
const st = (a: AccessRecord[] = [], d: AppState['descriptor'] = null): AppState => ({ descriptor: d, expectedList: null, importedTrust: [], verified: null, access: a, discovery: null, imported: [], observed: [] });

test('endpoints: relative paths only work when the page itself is served over http(s)', () => {
  assert.throws(() => resolveEndpoint('/rpc', 'file:///app/x.html'), /served by the local server/);
  assert.equal(resolveEndpoint('/rpc', 'http://127.0.0.1:8787/'), 'http://127.0.0.1:8787/rpc');
  assert.equal(resolveEndpoint(' https://node.example/key ', 'file:///x'), 'https://node.example/key');
  assert.throws(() => resolveEndpoint('   ', undefined), /enter the address/);
  assert.equal(resolveEndpoint('//evil.example/x', 'http://127.0.0.1:1/'), '//evil.example/x', 'a protocol-relative value is passed on and then refused by the RPC client');
});
test('errors: transport failure explains CORS and the proxy option; keystore codes are plain words; nothing echoes input', () => {
  const e = explainError(new RpcError('transport', 'RPC transport failure talking to http://127.0.0.1:1'));
  assert.match(e.detail, /CORS/); assert.ok(e.help.join(' ').includes('tools/serve.mjs --rpc')); assert.ok(e.help.join(' ').includes('tools/serve.py --rpc')); assert.equal(e.help, CORS_HELP);
  assert.match(explainError(new KeystoreError('mac-mismatch', 'x')).detail, /Wrong password/); assert.match(explainError(new KeystoreError('bad-kdf', 'x')).detail, /BEFORE any heavy computation/);
  assert.match(explainError(new ParseError('bad-json', 'not JSON')).detail, /Nothing from the file was used/);
  assert.match(explainLedger({ statusCode: 0x6e00 }).title, /Open the Ethereum app/); assert.match(explainLedger({ name: 'NotFoundError' }).detail, /No device/);
});
test('format helpers are strict', () => {
  assert.equal(parseUint(' 12 ', 'x'), 12); assert.throws(() => parseUint('1e3', 'x')); assert.throws(() => parseUint('-1', 'x')); assert.throws(() => parseUint('99999999999', 'x'));
  assert.equal(parseOptionalBlock(''), undefined); assert.equal(parseOptionalBlock('42'), 42n); assert.throws(() => parseOptionalBlock('0x10'));
  assert.match(chainLabel(1337), /local development chain/); assert.equal(chainLabel(999999), '999999'); assert.equal(stateWord(null), 'Could not be read');
});
test('security view: counts, reachability by access, no safe verdict, equal-authority text always present', () => {
  const v = buildSecurityView(mkDiscovery(), [access('ledger', [{ address: E0, path: "m/44'/60'/0'/9999'/1337'/0'/0'/0'" }])], { implementation: { classification: 'trusted-current' } as never });
  assert.equal(v.counts.active, 2); assert.equal(v.counts.retired, 1); assert.equal(v.counts.examinedNeverAuthorized, 1);
  assert.deepEqual(v.controllable.map((r) => r.address), [E0]); assert.deepEqual(v.notControllable.map((r) => r.address), [X]);
  assert.match(v.completenessWords, /^CONDITIONAL/); assert.ok(v.limitations.includes(EQUAL_AUTHORITY_TEXT)); assert.ok(v.unknowns.some((u) => /exposed/.test(u)));
  assert.doesNotMatch(JSON.stringify(v), /is secure\b|you are safe/i);
  for (const r of v.active) assert.match(r.detail, /cannot be determined/);
});
test('security view: incomplete discovery, untrusted code and failed ranges surface as unknowns; eip1193 holds come from the live map only', () => {
  const d = mkDiscovery({ completeness: 'incomplete', incompleteReasons: ['r1'], failedRanges: [{ from: 1n, to: 2n, error: 'e', purpose: 'account-logs' }] });
  const v = buildSecurityView(d, [access('eip1193', [{ address: X, path: '' }])], { implementation: { classification: 'untrusted' } as never }, new Map([[E0.toLowerCase(), ['Wallet']]]));
  assert.match(v.completenessWords, /^INCOMPLETE/); assert.ok(v.unknowns.includes('r1')); assert.ok(v.unknowns.some((u) => /could not be read/.test(u))); assert.ok(v.unknowns.some((u) => /"untrusted"/.test(u)));
  assert.deepEqual(v.controllable.map((r) => r.address), [E0], 'an eip1193 record without a live eth_accounts answer holds nothing'); assert.match(completenessWords(d), /INCOMPLETE/);
});
test('descriptor export: public data only, derived only when paths agree, accepted by the strict parser', () => {
  const path = (role: number, key: number) => `m/44'/60'/0'/9999'/1337'/0'/${role}'/${key}'`;
  const s = st([access('ledger', [{ address: E0, path: path(0, 0) }, { address: R0, path: path(1, 0) }])]);
  const d = buildDescriptor(verified({ family: 0, index: 0 }), mkDiscovery(), s, new Date('2026-12-10T10:00:00.123Z'));
  assert.equal(d.format, DESCRIPTOR_FORMAT); assert.equal(d.hints?.complete, false); assert.equal(d.createdAt, '2026-12-10T10:00:00Z');
  const kinds = Object.fromEntries(d.authorities!.map((a) => [a.address, a.kind])); assert.equal(kinds[E0], 'derived'); assert.equal(kinds[R0], 'derived'); assert.equal(kinds[X], 'external'); assert.equal(d.authorities!.length, 3, 'never-authorized addresses are not exported');
  parseDescriptor(JSON.stringify(d));
  // a path of another chain is NOT labelled derived
  const d2 = buildDescriptor(verified(), mkDiscovery(), st([access('ledger', [{ address: E0, path: "m/44'/60'/0'/9999'/5'/0'/0'/0'" }])]));
  assert.ok(d2.authorities!.every((a) => a.kind === 'external')); assert.equal(d2.derivation, undefined);
  assert.doesNotMatch(JSON.stringify(d), /private|mnemonic|password|keystore/i);
});
test('summary text states the limits and contains no secrets', () => {
  const s = buildSummaryText(verified(), mkDiscovery(), st(), new Date('2026-12-10T10:00:00Z'));
  assert.match(s, /nothing was signed or sent/); assert.match(s, /CONDITIONAL/); assert.match(s, /Unknown \/ not established/); assert.match(s, /equal|no special on-chain privilege/i); assert.ok(s.includes(E0));
});
test('verification verdicts: any failed check, untrusted code or node disagreement is a problem; unverified is only incomplete', () => {
  const base = { identity: { checks: [{ id: 'chain-id', status: 'pass' as const, detail: '' }] }, implementation: { classification: 'trusted-current' }, descriptorChecks: [], localChecks: [], crossCheck: { disagreements: [] } };
  assert.equal(verdictOf(base), 'consistent');
  assert.equal(verdictOf({ ...base, identity: { checks: [{ id: 'genesis-hash', status: 'unverified', detail: '' }] } }), 'incomplete');
  assert.equal(verdictOf({ ...base, implementation: { classification: 'untrusted' } }), 'problem'); assert.equal(verdictOf({ ...base, implementation: { classification: 'unreadable' } }), 'incomplete');
  assert.equal(verdictOf({ ...base, crossCheck: { disagreements: [{}] } }), 'problem'); assert.equal(verdictOf({ ...base, localChecks: [{ id: 'x', status: 'fail', detail: '' }] }), 'problem');
});
test('descriptor claims are compared with what the user typed', () => {
  const d = parseDescriptor(JSON.stringify({ format: DESCRIPTOR_FORMAT, account: A(1), chain: { chainId: 5 }, factory: A(2) })).descriptor;
  const c = localChecks({ account: A(3), chainId: 1n, factory: A(4), descriptor: d });
  assert.deepEqual(c.map((x) => x.id).sort(), ['descriptor-account', 'descriptor-vs-input-chain', 'descriptor-vs-input-factory']); assert.ok(c.every((x) => x.status === 'fail'));
  assert.equal(localChecks({ account: A(1), descriptor: d })[0]!.status, 'pass');
});
test('hints and labels: the user\'s own devices label reliably, files only as claims', () => {
  const d = parseDescriptor(JSON.stringify({ format: DESCRIPTOR_FORMAT, account: ACCOUNT, authorities: [{ address: E0, kind: 'external', label: 'vault' }] }));
  const s = st([access('ledger', [{ address: R0, path: "m/44'/60'/0'/9999'/1337'/0'/1'/0'" }])], d);
  assert.deepEqual(collectHints(s).map((h) => h.address.toLowerCase()).sort(), [E0, R0].map((a) => a.toLowerCase()).sort());
  assert.deepEqual(labelsFor(R0, s).paths, ["m/44'/60'/0'/9999'/1337'/0'/1'/0'"]); assert.deepEqual(labelsFor(E0, s).claimed, ['external: vault']); assert.deepEqual(labelsFor(E0, s).paths, []);
});

test('F3 display: canonicality, observed gaps, conditions and "unknown authorities always possible" are stated in the view, summary and JSON report', () => {
  const ok = mkDiscovery();
  const v = buildSecurityView(ok, [], { implementation: { classification: 'trusted-current' } as never });
  assert.match(v.completenessWords, /Unknown authorities remain possible, always/); assert.ok(v.unknowns.some((u) => /Unknown authorities may exist whatever/.test(u))); assert.match(v.canonicalityWords, /not finality/);
  const re = mkDiscovery({ canonicality: 'reorged', usableForDecisions: false, canonicalityDetail: { primary: 'DIFFERENT hash 0xee' }, completeness: 'incomplete', incompleteReasons: ['x'] });
  assert.match(buildSecurityView(re, [], { implementation: { classification: 'trusted-current' } as never }).canonicalityWords, /REPLACED/); assert.ok(buildSecurityView(re, [], { implementation: { classification: 'trusted-current' } as never }).unknowns.some((u) => /REPLACED/.test(u)));
  const un = mkDiscovery({ canonicality: 'unresolved', usableForDecisions: false, canonicalityDetail: { primary: 're-check failed: x' }, completeness: 'incomplete' });
  assert.match(completenessWordsOf(un), /INCOMPLETE/); assert.match(buildSecurityView(un, [], { implementation: { classification: 'trusted-current' } as never }).canonicalityWords, /UNRESOLVED/);
  const sum = buildSummaryText(verified(), re, st(), new Date('2026-12-10T10:00:00Z'));
  assert.match(sum, /Unknown authorities possible: ALWAYS/); assert.match(sum, /canonicality: reorged \(NOT usable for decisions\)/); assert.match(sum, /Observed gaps: 0 failed/); assert.match(sum, /Conditions \(this result depends on all of them/);
  const j = JSON.parse(buildDiscoveryReport(verified(), mkDiscovery({ observedGaps: { failedRanges: [{ from: 1n, to: 2n, error: 'e', purpose: 'account-logs' }], uncoveredRanges: [{ from: 1n, to: 2n }], rpcDisagreements: [] } }), new Date('2026-12-10T10:00:00Z')));
  assert.equal(j.format, DISCOVERY_REPORT_FORMAT); assert.equal(j.unknownAuthoritiesPossible, true); assert.equal(j.completeness, 'conditional'); assert.equal(j.canonicality, 'verified-at-time'); assert.deepEqual(j.observedGaps.uncoveredRanges, [{ from: '1', to: '2' }]); assert.equal(j.conditions[0].id, 'rpc-log-completeness');
  assert.doesNotMatch(JSON.stringify(j), /"complete"|"proven"/);
});
const completenessWordsOf = completenessWords;
test('F1/F2 display: exposure on other accounts is reported per authority; claimed retirement is shown as a claim; no session -> no exposure column', () => {
  const GEN = `0x${'33'.repeat(32)}` as `0x${string}`, EP = verified().entryPoint, OTHER = A(0xdd);
  const base = (acct: `0x${string}`, chain: number) => newSession(acct, chain, { genesisHash: GEN, entryPoint: EP, factory: A(0xfac) });
  let other = addPlan(base(OTHER, 10), { planId: 'o1', authenticator: X, replacement: A(0x99), additions: [], retirements: [] }); other = updatePlan(other, 'o1', { status: 'signed', outcome: 'signed' });
  const mine = { ...base(ACCOUNT, 1337), claimedRetired: [{ address: R0, source: 'exporter' }] };   // bound to THIS chain identity
  const stt = { ...st(), verified: verified({ observedGenesis: GEN }), imported: [{ source: 'other.json', time: '2026-12-10T00:00:00Z', artifact: parseSession(serializeSession(other)) }, { source: 'mine.json', time: '2026-12-10T00:00:00Z', artifact: parseSession(serializeSession(mine)) }], discovery: null };
  const w = workingSession(stt)!; assert.equal(w.outcomes[0]!.applied, false); assert.ok(w.outcomes[0]!.mismatches.includes('account')); assert.equal(w.outcomes[1]!.applied, true);
  const view = buildSecurityView(mkDiscovery(), [], { implementation: { classification: 'trusted-current' } as never }, new Map(), w);
  const rx = view.active.find((r) => r.address === X)!; assert.equal(rx.exposure?.level, 'exposed'); assert.equal(rx.exposure?.hasExposureElsewhere, true); assert.match(rx.exposure!.statement, /other account\/chain/);
  assert.equal(view.active.find((r) => r.address === E0)!.exposure?.level, null);
  const rr = view.retired.find((r) => r.address === R0)!; assert.deepEqual(rr.claimedRetiredBy, ['mine.json (exporter)']); assert.equal(w.evidence.observedRetired.length, 0);   // a claim is not an observation
  assert.equal(view.artifacts?.foreignPlans, 1); assert.equal(view.artifacts?.claims, 1); assert.ok(view.limitations.some((l) => /exposure is global/.test(l)));
  assert.equal(buildSecurityView(mkDiscovery(), [], { implementation: { classification: 'trusted-current' } as never }).active[0]!.exposure, undefined);
  const sum = buildSummaryText(stt.verified, mkDiscovery(), stt as never, new Date('2026-12-10T10:00:00Z')); assert.match(sum, /Recorded exposure/); assert.match(sum, /foreign/);
  // an unverified (no observed genesis) page applies nothing
  assert.equal(workingSession({ ...stt, verified: verified() }), null);
});

import { refusalLine, scenarioAdvice, SIGNING_OUTCOME_WORDS, ELIGIBILITY_WORDS } from '../src/words.ts';
test('refusal and outcome wording: plain language, never "safe", provider decline is not proof', () => {
  assert.match(refusalLine({ code: 'no-controllable-authority', role: 'plan', detail: 'x' }), /LOCK-OUT/);
  assert.match(refusalLine({ code: 'address-exposed', role: 'replacement', detail: 'x' }), /does not mean "never exposed"/);
  assert.match(refusalLine({ code: 'address-reserved', role: 'replacement', detail: 'x', address: A(1) }), /reserved/);
  assert.match(SIGNING_OUTCOME_WORDS.declinedProvider, /NOT proof that no signature exists/);
  assert.match(SIGNING_OUTCOME_WORDS.uncertain, /possibly exposed/);
  for (const k of ['eligible', 'stale-nonce', 'binding-mismatch', 'shape-refused', 'unchecked']) assert.ok(ELIGIBILITY_WORDS[k], k);
  assert.doesNotMatch(Object.values(SIGNING_OUTCOME_WORDS).join(' '), /\bsafe\b/i);
});
test('scenario answers only produce review text', () => {
  assert.match(scenarioAdvice({ priorExposure: '', keyCompromise: '', seedCompromise: '', presentControl: '', independentAccess: '' }).join(' '), /change nothing in the plan/);
  assert.match(scenarioAdvice({ priorExposure: 'unknown', keyCompromise: 'yes', seedCompromise: '', presentControl: 'no', independentAccess: 'no' }).join(' '), /possibly compromised[\s\S]*do not control[\s\S]*no access to an authority/);
});

test('R3b wording: every evidence class, exposure kind, stale reason, submission state and completion status has plain words; the loss text names what is and is not lost', () => {
  assert.deepEqual(Object.keys(EVIDENCE_WORDS).sort(), ['alternative-digest', 'recoverable-unknown-provenance', 'unparseable', 'verified-authentication']);
  assert.match(EVIDENCE_WORDS['recoverable-unknown-provenance']!.text, /NOT proof that its holder signed/); assert.match(EVIDENCE_WORDS.unparseable!.text, /not evidence that no signature exists/);
  for (const k of EXPOSURE_KINDS) assert.ok(EXPOSURE_KIND_WORDS[k], `exposure kind ${k}`);
  for (const c of ['stale-nonce', 'authenticator-not-active', 'replacement-no-longer-fresh', 'funding-insufficient', 'implementation-untrusted', 'address-reserved', 'address-exposed']) assert.ok(STALE_WORDS[c], c);
  for (const s of ['accepted', 'rejected', 'uncertain', 'hash-mismatch', 'refused-before-send']) assert.ok(BUNDLER_STATE_WORDS[s], s);
  for (const s of ['accepted', 'rejected', 'unknown', 'refused', 'busy', 'already-mined']) assert.ok(DIRECT_STATE_WORDS[s], s);
  assert.match(BUNDLER_STATE_WORDS.accepted!.text, /NOT inclusion and NOT execution/); assert.match(BUNDLER_STATE_WORDS.uncertain!.text, /no signing authority is needed/);
  assert.deepEqual(Object.keys(COMPLETION_WORDS).sort(), ['complete', 'complete-awaiting-confirmations', 'implementation-unknown-or-changed', 'incomplete', 'inconsistent', 'not-included', 'unresolved']);
  for (const v of Object.values(COMPLETION_WORDS)) assert.doesNotMatch(v.label, /secure|safe/i);
  const loss = LOSS_TEXT.join(' '); assert.match(loss, /What you do NOT lose/); assert.match(loss, /cannot be reconstructed|cannot recover/); assert.match(loss, /resume without the original authority/);
});
test('R3b endpoints: the submission paths resolve against the loopback origin only; in a file page a relative path is refused with the explanation', () => {
  assert.equal(resolveEndpoint('/bundler', 'http://127.0.0.1:8787/'), 'http://127.0.0.1:8787/bundler'); assert.equal(resolveEndpoint('/rpc-submit', 'http://localhost:1/'), 'http://localhost:1/rpc-submit');
  assert.throws(() => resolveEndpoint('/bundler', 'file:///x.html'), /served by the local server/);
});
