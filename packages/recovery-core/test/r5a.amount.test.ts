// R5a: exact / rounded-UP amounts (the maintainer's real case: 0.000352760004938640 ETH must never be shown as 0.000352), hardware-derivation evidence, wording.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatEtherExact, formatEtherCeil, recommendFunding } from '../src/amount.ts';
import { HardwareDerivationLog, deriveHardwareReplacement, replacementChoiceForPasted, findFreshHardwareReplacement } from '../src/replacement/hardware.ts';
import { checkChoice } from '../src/plan/eligibility.ts';
import { MnemonicAccess } from '../src/local.ts';
import { review } from '../src/plan/review.ts';
import { makeWorld, planOk, SKIP } from './planworld.ts';
import { LedgerAccess } from '../src/hardware.ts';
const ledgerAccess = () => { const m = new MnemonicAccess('test test test test test test test test test test test junk'); return new LedgerAccess({ getAddress: async (path: string) => ({ address: m.addressAtPath(`m/${path}`) }) }); };

const REAL = 352_760_004_938_640n;   // the maintainer's observed maximum: 0.000352760004938640 ETH
test('amounts: exact formatting has all 18 decimals; ceil never rounds down (the real case)', () => {
  assert.equal(formatEtherExact(REAL), '0.00035276000493864'); assert.equal(formatEtherExact(0n), '0'); assert.equal(formatEtherExact(10n ** 18n), '1'); assert.equal(formatEtherExact(1n), '0.000000000000000001'); assert.equal(formatEtherExact(12n * 10n ** 17n), '1.2');
  assert.equal(formatEtherCeil(REAL, 6), '0.000353'); assert.notEqual(formatEtherCeil(REAL, 6), '0.000352');
  assert.equal(formatEtherCeil(REAL, 18), '0.000352760004938640'); assert.equal(formatEtherCeil(REAL, 9), '0.000352761'); assert.equal(formatEtherCeil(REAL, 0), '1'); assert.equal(formatEtherCeil(0n, 6), '0.000000'); assert.equal(formatEtherCeil(1_000_000_000_000n, 6), '0.000001');
  assert.equal(formatEtherCeil(1_000_000_000_000n + 1n, 6), '0.000002'); assert.equal(formatEtherCeil(10n ** 18n, 3), '1.000'); assert.equal(formatEtherCeil(10n ** 18n + 1n, 3), '1.001');
  assert.throws(() => formatEtherCeil(1n, 19)); assert.throws(() => formatEtherCeil(-1n, 6)); assert.throws(() => formatEtherExact(-1n));
  // property: the displayed (ceil) amount is never below the exact amount, for every precision
  for (const wei of [1n, 999n, REAL, 10n ** 17n + 7n, 123_456_789_012_345_678n]) for (let d = 0; d <= 18; d++) assert.ok(toWei(formatEtherCeil(wei, d)) >= wei, `${wei} ${d}`);
});
const toWei = (s: string): bigint => { const [w, f = ''] = s.split('.'); return BigInt(w!) * 10n ** 18n + BigInt(f.padEnd(18, '0')); };
test('recommendFunding: the shortfall is rounded UP so that sending exactly the displayed amount suffices; the real case', () => {
  const r = recommendFunding(REAL, 0n); assert.equal(r.shortfallWei, REAL); assert.equal(r.recommendedEth, '0.000353'); assert.equal(r.recommendedWei, 353_000_000_000_000n); assert.ok(r.recommendedWei >= r.shortfallWei); assert.equal(r.exactEth, '0.00035276000493864');
  const part = recommendFunding(REAL, 100_000_000_000_000n); assert.equal(part.shortfallWei, 252_760_004_938_640n); assert.equal(part.recommendedEth, '0.000253'); assert.ok(toWei(part.recommendedEth) >= part.shortfallWei);
  const none = recommendFunding(REAL, REAL + 1n); assert.equal(none.shortfallWei, 0n); assert.equal(none.recommendedWei, 0n); assert.equal(none.recommendedEth, '0.000000');
  assert.equal(recommendFunding(REAL, 0n, 18).recommendedEth, '0.000352760004938640'); assert.equal(recommendFunding(5n, 0n, 18).recommendedWei, 5n);
  for (let k = 0; k < 200; k++) { const need = BigInt(k) * 7_919_000_003_123n + BigInt(k); const f = recommendFunding(need, 0n); assert.ok(f.recommendedWei >= need && f.recommendedWei - need < 10n ** 12n); assert.ok(toWei(f.recommendedEth) >= need); }
});
test('review: the maximum fee is shown EXACTLY in ETH (never a rounded-down approximation); the wording names a signing authority TO sign, not "signed by"', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w); const m = review(plan); const f = (id: string) => m.facts.find((x) => x.id === id)!;
  assert.match(f('max-fee').value, new RegExp(`${plan.fees.maxAuthorizedFee} wei \\(${formatEtherExact(plan.fees.maxAuthorizedFee)} ETH\\)`));
  assert.equal(f('authenticator').label, 'Selected signing authority (to sign this operation; your explicit choice)'); assert.equal(f('eip191').label, 'Digest to be signed (EIP-191 of the 32 hash bytes)');
  const all = JSON.stringify(m); assert.ok(!/signed by|actually signed|Authenticating authority/.test(all), 'a plan has no signature yet');
});

// ---- hardware-derivation evidence --------------------------------------------------------------------------------------------------------
test('pasted address equal to an address derived on a hardware device IN THIS SESSION keeps the hardware-derivation evidence (case-insensitive); any other address stays a user statement', SKIP, async () => {
  const log = new HardwareDerivationLog(); const dev = ledgerAccess();
  const h = await deriveHardwareReplacement(dev, "m/44'/60'/0'/0/3", { log }); const addr = h.derivation.address;
  const exact = replacementChoiceForPasted(addr, { statedIndependentAccess: false, log });
  assert.equal(exact.evidence, 'hardware-derivation'); assert.equal(exact.choice.method, 'hardware'); assert.equal(exact.choice.path, "m/44'/60'/0'/0/3"); assert.equal(exact.choice.device, 'ledger'); assert.equal(exact.derivation!.scheme, 'user-path');
  assert.equal(checkChoice('replacement', exact.choice).planned!.control.kind, 'hardware-derived');   // the planner sees the verified derivation, not a statement
  for (const variant of [addr.toLowerCase(), `0x${addr.slice(2).toUpperCase()}`]) { const r = replacementChoiceForPasted(variant, { statedIndependentAccess: false, log }); assert.equal(r.evidence, 'hardware-derivation', variant); assert.equal(r.choice.address, addr); }
  // mismatch: one nibble different, a prefix, an address from another path, a garbage string, an empty log, no log
  const flip = `${addr.slice(0, -1)}${addr.endsWith('0') ? '1' : '0'}`;
  for (const other of [flip, addr.slice(0, 20), '0x000000000000000000000000000000000000dEaD', 'not an address', '']) {
    const r = replacementChoiceForPasted(other, { statedIndependentAccess: true, log }); assert.equal(r.evidence, 'user-statement', other); assert.equal(r.choice.method, 'pasted'); assert.equal(r.derivation, undefined);
  }
  assert.equal(replacementChoiceForPasted(addr, { statedIndependentAccess: true, log: new HardwareDerivationLog() }).evidence, 'user-statement'); assert.equal(replacementChoiceForPasted(addr, { statedIndependentAccess: true }).evidence, 'user-statement');
  // an ordinary pasted address without the statement is still refused (nothing is inferred)
  assert.equal(checkChoice('replacement', replacementChoiceForPasted('0x000000000000000000000000000000000000dEaD', { statedIndependentAccess: false, log }).choice).refusals[0]!.code, 'access-not-stated');
  // only addresses the DEVICE returned are recorded: deriving without a log records nothing; the log is per session object
  const quiet = new HardwareDerivationLog(); await deriveHardwareReplacement(dev, "m/44'/60'/0'/0/4"); assert.equal(quiet.list().length, 0); assert.equal(log.list().length, 1);
  const w = makeWorld(); void w; void findFreshHardwareReplacement;
});
