// R5b unit tests (pure presentation logic): the four classes of the account result, exact/rounded-up ETH amounts, the hardware-derivation lookup of pasted addresses, and wording rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DiscoveryResult } from '@bunker/recovery-core';
import { accountStatus, worthDiscovering } from '../src/account-status.ts';
import { ethAmount, ethExact, ethRoundedUp } from '../src/format.ts';
import { hardwareEvidence, HW_DERIVED } from '../src/plan-state.ts';
import { state } from '../src/state.ts';
import type { VerifiedAccount } from '../src/state.ts';
import { EQUAL_AUTHORITY_PLAIN, STANDING_QUALIFICATION } from '../src/words.ts';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as `0x${string}`;
const ACCOUNT = A(0xacc);
const disc = (over: Partial<DiscoveryResult> = {}): DiscoveryResult => ({
  account: ACCOUNT, pinnedBlock: { number: 100n, hash: `0x${'11'.repeat(32)}`, requested: 'latest', hashStillCanonical: true },
  implementation: { classification: 'trusted-current' } as never, creation: { block: 5n, source: 'factory-log', implementation: null },
  authorities: [{ address: A(1), state: 1, inLogs: true, sources: ['log'], paths: [] }, { address: A(2), state: 1, inLogs: true, sources: ['log'], paths: [] }, { address: A(3), state: 2, inLogs: true, sources: ['log'], paths: [] }, { address: A(4), state: 2, inLogs: true, sources: ['log'], paths: [] }] as never,
  coveredRanges: [{ from: 5n, to: 100n }], failedRanges: [], implementationChangeEvidence: { upgradedEvents: [], creationImplementation: null, currentImplementation: null, upgradeEvidence: false, initialEventSeen: true },
  crossCheck: { enabled: false, disagreements: [], secondaryFailures: [] }, canonicality: 'verified-at-time', canonicalityDetail: { primary: 'same hash' }, usableForDecisions: true, observedGaps: { failedRanges: [], uncoveredRanges: [], rpcDisagreements: [] },
  ...over,
} as DiscoveryResult);
const ver = (over: Partial<VerifiedAccount> = {}): VerifiedAccount => ({
  account: ACCOUNT, chainId: 1337n, chainIdSource: 'user', entryPoint: '0x433709009B8330FDa32311DF1C2AFA402eD8D009', factory: A(0xfac), pin: { number: 100n, hash: `0x${'11'.repeat(32)}`, requested: 'latest' }, endpointLabel: 'x',
  identity: { ok: true, checks: [{ id: 'chain-id', status: 'pass', detail: 'ok' }, { id: 'entrypoint-code', status: 'pass', detail: 'ok' }], block: 100n } as never,
  implementation: { classification: 'trusted-current', reasons: [] } as never, descriptorChecks: [], localChecks: [], crossCheck: { enabled: false, disagreements: [], secondaryFailures: [] }, trust: [], verdict: 'consistent', reader: {} as never, ...over,
});

test('account result: a verified account is ONE concise line with the counts; limitations are separate and short', () => {
  const s = accountStatus(ver(), disc());
  assert.equal(s.kind, 'verified'); assert.equal(s.headline, 'Account verified: 2 active keys found, 2 retired.'); assert.deepEqual(s.counts, { active: 2, retired: 2 }); assert.equal(s.canContinue, true);
  assert.ok(s.limitations.length >= 2 && s.limitations.every((l) => l.length < 220)); assert.deepEqual(s.reasons, []);
  assert.equal(accountStatus(ver(), disc({ authorities: [{ address: A(1), state: 1 }] as never })).headline, 'Account verified: 1 active key found.');
});
test('account result: four DISTINCT non-success classes', () => {
  // conflicting observations: the nodes disagree, the chain id differs, a block was replaced, a contradiction in the history
  const dis = ver({ crossCheck: { enabled: true, disagreements: [{ method: 'eth_getCode', detail: 'x differs' }], secondaryFailures: [] } });
  assert.equal(accountStatus(dis, null).kind, 'conflict');
  assert.equal(accountStatus(ver({ identity: { ok: false, checks: [{ id: 'chain-id', status: 'fail', detail: 'the node reports chain 5, you expected 1' }], block: 1n } as never }), null).kind, 'conflict');
  assert.equal(accountStatus(ver(), disc({ canonicality: 'reorged' })).kind, 'conflict');
  assert.equal(accountStatus(ver(), disc({ authorities: [{ address: A(1), state: 1, contradiction: 'logged as retired but keys() is not 2' }] as never })).kind, 'conflict');
  // unrecognized implementation
  const unk = accountStatus(ver({ implementation: { classification: 'untrusted', reasons: ['code hash is not known'] } as never }), null);
  assert.equal(unk.kind, 'unrecognized'); assert.match(unk.reasons.join(' '), /code hash is not known/); assert.equal(unk.canContinue, false);
  assert.equal(accountStatus(ver({ implementation: { classification: 'not-a-proxy', reasons: [] } as never }), null).kind, 'unrecognized');
  assert.equal(accountStatus(ver({ identity: { ok: false, checks: [{ id: 'entrypoint-code', status: 'fail', detail: 'not the official EntryPoint' }], block: 1n } as never }), null).kind, 'unrecognized');
  // actual failure / missing data
  assert.equal(accountStatus(ver({ identity: { ok: false, checks: [{ id: 'chain-id', status: 'error', detail: 'the node did not answer' }], block: 1n } as never }), null).kind, 'missing-data');
  assert.equal(accountStatus(ver(), disc({ failedRanges: [{ from: 1n, to: 9n, error: 'range too large' }] as never })).kind, 'missing-data');
  assert.equal(accountStatus(ver(), disc({ authorities: [{ address: A(1), state: null, stateError: 'no answer' }] as never })).kind, 'missing-data');
  assert.equal(accountStatus(ver({ implementation: { classification: 'unreadable', reasons: ['timeout'] } as never }), null).kind, 'missing-data');
  assert.equal(accountStatus(ver(), null).kind, 'missing-data', 'no discovery yet is missing data, never a success');
  // the four classes never share a headline
  const heads = new Set([accountStatus(ver(), disc()), accountStatus(dis, null), unk, accountStatus(ver(), null)].map((x) => x.headline)); assert.equal(heads.size, 4);
});
test('only a plausibly genuine account is worth a discovery run', () => {
  assert.equal(worthDiscovering(ver()), true);
  assert.equal(worthDiscovering(ver({ implementation: { classification: 'untrusted', reasons: [] } as never })), false);
  assert.equal(worthDiscovering(ver({ crossCheck: { enabled: true, disagreements: [{ method: 'm', detail: 'd' }], secondaryFailures: [] } })), false);
});
test('ETH amounts: exact or rounded UP, never down (the funding recommendation that said 0.000352 for 0.000352760004938640)', () => {
  const w = 352760004938640n;
  assert.equal(ethExact(w), '0.00035276000493864'); assert.equal(ethRoundedUp(w, 6), '0.000353'); assert.ok(BigInt(Math.round(Number(ethRoundedUp(w, 6)) * 1e6)) * 10n ** 12n >= w);
  assert.equal(ethAmount(w), '0.000353 ETH (exactly 0.00035276000493864 ETH)');
  assert.equal(ethAmount(1_000_000_000_000_000_000n), '1 ETH'); assert.equal(ethAmount(0n), '0 ETH'); assert.equal(ethAmount(500_000_000_000_000n), '0.0005 ETH');
  assert.equal(ethRoundedUp(1n, 6), '0.000001'); assert.equal(ethExact(12_345_678_901_234_567_890n), '12.34567890123456789');
  for (const x of [1n, 999999999999n, 1000000000000n, 1000000000001n, 123456789012345678n]) assert.ok(BigInt(ethRoundedUp(x, 6).replace('.', '')) * 10n ** 12n >= x, `rounded up: ${x}`);
});
test('hardware evidence for a pasted address: only an EXACT match of an address this page derived on a device', () => {
  const Ledger = '0x1111111111111111111111111111111111111111', other = '0x1111111111111111111111111111111111111112';
  state.access = [{ id: 'l1', kind: 'ledger', label: 'Ledger', entries: [{ address: Ledger, path: "m/44'/60'/0'/9999'/1337'/0'/1'/7'" }], warnings: [] }, { id: 'k', kind: 'private-key', label: 'Private key', entries: [{ address: other, path: '' }], warnings: [] }];
  assert.deepEqual(hardwareEvidence(Ledger), { device: 'ledger', path: "m/44'/60'/0'/9999'/1337'/0'/1'/7'" });
  assert.deepEqual(hardwareEvidence(` ${Ledger.toUpperCase().replace('0X', '0x')} `), { device: 'ledger', path: "m/44'/60'/0'/9999'/1337'/0'/1'/7'" }, 'case and spaces do not matter, the 20 bytes do');
  assert.equal(hardwareEvidence(other), null, 'a key typed or imported is not hardware evidence');
  assert.equal(hardwareEvidence('0x1111111111111111111111111111111111111113'), null); assert.equal(hardwareEvidence('0x11111111111111111111111111111111111111'), null, 'a prefix is not a match');
  HW_DERIVED.set('0x2222222222222222222222222222222222222222', { device: 'trezor', path: "m/44'/60'/0'/9999'/1337'/0'/1'/9'" });
  assert.equal(hardwareEvidence('0x2222222222222222222222222222222222222222')?.device, 'trezor'); HW_DERIVED.clear(); state.access = [];
});
test('wording rules: no "secure" or exclusive-control claim in the standing text; equal authority is plain', () => {
  assert.doesNotMatch(`${STANDING_QUALIFICATION} ${EQUAL_AUTHORITY_PLAIN}`, /(?<!not mean the account )\b(is|are) (now )?secure\b|exclusive control of the account is|you are safe/i);
  assert.match(STANDING_QUALIFICATION, /never discovered/); assert.match(STANDING_QUALIFICATION, /not mean the account is secure/); assert.match(EQUAL_AUTHORITY_PLAIN, /no privileged recovery rights/);
});
