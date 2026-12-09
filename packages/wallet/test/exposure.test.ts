import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/journal.ts';
import { rejectionText, rejectionOutcome, deriveLedger, pendingExposure, signedSet, disclosureOf, isRetransmittable, reservationReleasable, decodeNonce, displayStatus } from '../src/exposure.ts';

const S = '0x00000000000000000000000000000000000000a1';
const N = '0x00000000000000000000000000000000000000b2';
const H1 = '0x' + '11'.repeat(32), H2 = '0x' + '22'.repeat(32);
const prep = (s: MemoryStore, h: string, signer = S, next = N, nonce = 0n) => s.append('op.prepared', { userOpHash: h, sender: '0xacc', nonce, chainId: 1, signer, next, blockNumber: 1n });

test('a signing intent exposes the key BEFORE any signature exists; a crash leaves it unresolved', () => {
  const s = new MemoryStore(); prep(s, H1);
  s.append('sign.intent', { userOpHash: H1, signer: S });
  const l = deriveLedger(s.readAll());
  assert.equal(l.keys.get(S)!.status, 'possibly_exposed');
  assert.equal(l.ops.get(H1 as never)!.status, 'signing_unresolved');
  assert.equal(l.unresolved.length, 1);
  assert.deepEqual(signedSet(l), [S]);
});

test('a definitive device cancellation withdraws the intent; any other error does not', () => {
  const s = new MemoryStore(); prep(s, H1);
  s.append('sign.intent', { userOpHash: H1, signer: S }); s.append('sign.cancelled', { userOpHash: H1, signer: S });
  const l = deriveLedger(s.readAll());
  assert.equal(l.keys.size, 0); assert.equal(l.ops.get(H1 as never)!.status, 'signing_rejected'); assert.equal(l.ops.get(H1 as never)!.signing!.outcome, 'rejected');
  const t = new MemoryStore(); prep(t, H1); t.append('sign.intent', { userOpHash: H1, signer: S }); t.append('sign.error', { userOpHash: H1, signer: S, error: 'usb' });
  assert.equal(deriveLedger(t.readAll()).keys.get(S)!.status, 'possibly_exposed');
});

test('signed -> submitted -> included -> observed -> final; a reorg regresses an observed retirement; every variant is kept', () => {
  const s = new MemoryStore(); prep(s, H1); prep(s, H2); // two variants of the same nonce
  for (const h of [H1, H2]) { s.append('sign.intent', { userOpHash: h, signer: S }); s.append('op.signed', { userOpHash: h, signer: S, signature: '0x01' }); }
  s.append('submit.attempt', { userOpHash: H1, channel: 'bundler:x' });
  s.append('submit.result', { userOpHash: H1, channel: 'bundler:x', ok: false, detail: 'rejected: underpriced' });
  let l = deriveLedger(s.readAll());
  assert.equal(l.ops.get(H1 as never)!.status, 'submitted');
  assert.ok(l.ops.get(H1 as never)!.unresolvedReason?.includes('underpriced'));
  assert.deepEqual(l.keys.get(S)!.operations, [H1, H2], 'both signed variants stay attached to the exposed key');
  s.append('chain.included', { userOpHash: H2, block: 10n, success: true });
  s.append('key.retired_observed', { address: S, block: 10n, userOpHash: H2 });
  l = deriveLedger(s.readAll());
  assert.equal(l.keys.get(S)!.status, 'retired_observed');
  assert.equal(pendingExposure(l).length, 1, 'observed but not finalized is NOT a resolved exposure');
  s.append('chain.reorged', { userOpHash: H2 });
  l = deriveLedger(s.readAll());
  assert.equal(l.keys.get(S)!.status, 'exposed_pending', 'observed is not finalized: a reorg makes the key exposed and active again');
  s.append('chain.included', { userOpHash: H2, block: 11n, success: true });
  s.append('key.retired_observed', { address: S, block: 11n, userOpHash: H2 });
  s.append('key.retired_final', { address: S, userOpHash: H2 });
  l = deriveLedger(s.readAll());
  assert.equal(l.keys.get(S)!.status, 'retired_final'); assert.equal(l.ops.get(H2 as never)!.status, 'finalized');
});

test('reservations are tracked and released', () => {
  const s = new MemoryStore(); s.append('key.reserved', { address: N, role: 1, family: 0, index: 0, key: 3, chainId: 1, forOp: H1 });
  assert.equal(deriveLedger(s.readAll()).reservations.size, 1);
  s.append('key.released', { address: N });
  assert.equal(deriveLedger(s.readAll()).reservations.size, 0);
});

test('definitive rejection: historical status, reservation released only when nothing else references it; an unknown outcome never releases', () => {
  const s = new MemoryStore(); prep(s, H1);
  s.append('key.reserved', { address: N, role: 1, family: 0, index: 1, key: 1, chainId: 1, forOp: H1 });
  s.append('sign.intent', { userOpHash: H1, signer: S }); s.append('sign.cancelled', { userOpHash: H1, signer: S, reason: 'user' });
  let l = deriveLedger(s.readAll());
  assert.equal(reservationReleasable(l, N, H1 as never), true);
  // another operation still names the same replacement key: not releasable
  prep(s, H2, '0x00000000000000000000000000000000000000a9');
  l = deriveLedger(s.readAll());
  assert.equal(reservationReleasable(l, N, H1 as never), false);
  // unknown outcome (device error): never releasable
  const t = new MemoryStore(); prep(t, H1); t.append('sign.intent', { userOpHash: H1, signer: S }); t.append('sign.error', { userOpHash: H1, signer: S, error: 'usb unplugged' });
  const lt = deriveLedger(t.readAll());
  assert.equal(reservationReleasable(lt, N, H1 as never), false);
  assert.equal(lt.ops.get(H1 as never)!.signing!.outcome, 'error');
  assert.equal(isRetransmittable(lt.ops.get(H1 as never)!), false, 'no signature: nothing to resubmit');
  assert.equal(disclosureOf(lt.ops.get(H1 as never)!), 'no_signature');
});

test('a signature never submitted is local_only; a failed attempt is distinguished from rejection vs transport; both stay exposed', () => {
  const s = new MemoryStore(); prep(s, H1); prep(s, H2, S, N, 1n);
  for (const h of [H1, H2]) { s.append('sign.intent', { userOpHash: h, signer: S }); s.append('op.signed', { userOpHash: h, signer: S, signature: '0x01' }); }
  let l = deriveLedger(s.readAll());
  assert.equal(disclosureOf(l.ops.get(H1 as never)!), 'local_only');
  assert.equal(isRetransmittable(l.ops.get(H1 as never)!), true);
  assert.equal(l.keys.get(S)!.status, 'exposed_pending', 'a local signature restricts signing exactly like a disclosed one');
  s.append('submit.attempt', { userOpHash: H1, channel: 'bundler:x' });
  assert.equal(disclosureOf(deriveLedger(s.readAll()).ops.get(H1 as never)!), 'submission_attempted');
  s.append('submit.result', { userOpHash: H1, channel: 'bundler:x', ok: false, kind: 'transport', detail: 'transport error: fetch failed' });
  l = deriveLedger(s.readAll());
  assert.equal(l.ops.get(H1 as never)!.attempts[0]!.kind, 'transport');
  assert.equal(disclosureOf(l.ops.get(H1 as never)!), 'submission_attempted_failed');
  s.append('submit.attempt', { userOpHash: H2, channel: 'bundler:x' }); s.append('submit.result', { userOpHash: H2, channel: 'bundler:x', ok: true });
  assert.equal(disclosureOf(deriveLedger(s.readAll()).ops.get(H2 as never)!), 'accepted_by_bundler');
});

test('application execution outcome is kept independently of inclusion and retirement; nonce lanes decode; "finalized" is never shown for a depth heuristic', () => {
  const s = new MemoryStore(); prep(s, H1, S, N, (5n << 64n) + 3n);
  s.append('sign.intent', { userOpHash: H1, signer: S }); s.append('op.signed', { userOpHash: H1, signer: S, signature: '0x01' });
  s.append('chain.included', { userOpHash: H1, block: 10n, success: false, txHash: '0x' + 'aa'.repeat(32), actualGasCost: 123n, actualGasUsed: 45n });
  s.append('key.retired_observed', { address: S, block: 10n, userOpHash: H1 });
  s.append('key.retired_final', { address: S, userOpHash: H1, basis: 'depth 2 heuristic', basisKind: 'depth' });
  const l = deriveLedger(s.readAll()); const o = l.ops.get(H1 as never)!;
  assert.equal(o.status, 'finalized'); // legacy internal state, kept for journal compatibility
  assert.equal(o.execution, 'reverted');
  assert.equal(o.inclusion!.actualGasCost, 123n);
  assert.deepEqual(decodeNonce(o.nonce), { lane: 5n, seq: 3n });
  const shown = displayStatus(o, l.keys);
  assert.match(shown, /execution REVERTED/); assert.match(shown, /depth heuristic/); assert.doesNotMatch(shown, /finalized/);
});

const prepWith = (s: MemoryStore, h: string) => s.append('op.prepared', { userOpHash: h, sender: '0xacc', nonce: 0n, chainId: 1, signer: S, next: N, signerId: { family: 0, chainId: 1, index: 0, role: 1, key: 1 }, nextId: { family: 0, chainId: 1, index: 0, role: 1, key: 2 }, blockNumber: 1n });

test('signing attempts: rejection, identical-hash retry, uncertain outcome, later retirement: every attempt stays distinguishable', () => {
  const s = new MemoryStore(); prepWith(s, H1);
  s.append('sign.intent', { userOpHash: H1, signer: S, device: 'trezor' }); s.append('sign.cancelled', { userOpHash: H1, signer: S, reason: 'rejected on the Trezor' });
  s.append('sign.intent', { userOpHash: H1, signer: S, device: 'trezor' }); s.append('sign.error', { userOpHash: H1, signer: S, error: 'LIBUSB_TRANSFER_NO_DEVICE' });
  let l = deriveLedger(s.readAll()); let o = l.ops.get(H1 as never)!;
  assert.equal(o.status, 'signing_unresolved'); assert.equal(o.signing!.outcome, 'error');
  assert.deepEqual(o.signingAttempts.map((a) => [a.n, a.outcome]), [[1, 'rejected'], [2, 'error']]);
  assert.equal(l.keys.get(S)!.status, 'possibly_exposed');
  // the possibly exposed signer is rotated by another operation and the retirement becomes final
  s.append('key.retired_observed', { address: S, block: 5n }); s.append('key.retired_final', { address: S, basisKind: 'tag' });
  l = deriveLedger(s.readAll()); o = l.ops.get(H1 as never)!;
  assert.equal(o.status, 'void_signer_retired');
  assert.deepEqual(o.signingAttempts.map((a) => a.outcome), ['rejected', 'error'], 'history survives the operation becoming void');
  assert.match(o.signingAttempts[1]!.detail!, /NO_DEVICE/); assert.match(o.signingAttempts[0]!.detail!, /rejected/);
  assert.equal(o.signingAttempts[0]!.device, 'trezor');
});

test('an UNCERTAIN attempt followed by a rejected one is NOT reported as rejected: the key stays possibly exposed and nothing is releasable', () => {
  const s = new MemoryStore(); prepWith(s, H1);
  s.append('key.reserved', { address: N, role: 1, family: 0, index: 0, key: 2, chainId: 1, forOp: H1 });
  s.append('sign.intent', { userOpHash: H1, signer: S }); s.append('sign.error', { userOpHash: H1, signer: S, error: 'usb' });
  s.append('sign.intent', { userOpHash: H1, signer: S }); s.append('sign.cancelled', { userOpHash: H1, signer: S, reason: 'user' });
  const l = deriveLedger(s.readAll()); const o = l.ops.get(H1 as never)!;
  assert.equal(o.status, 'signing_unresolved'); assert.equal(l.keys.get(S)!.status, 'possibly_exposed');
  assert.deepEqual(o.signingAttempts.map((a) => a.outcome), ['error', 'rejected']);
  assert.equal(reservationReleasable(l, N, H1 as never), false);
});

test('an unusable signature (does not recover to the requested key) is its own attempt outcome and keeps the key possibly exposed', () => {
  const s = new MemoryStore(); prepWith(s, H1);
  s.append('sign.intent', { userOpHash: H1, signer: S }); s.append('sign.unusable', { userOpHash: H1, signer: S, recovered: '0x00000000000000000000000000000000000000cc', reason: 'recovers to another address' });
  const l = deriveLedger(s.readAll()); const o = l.ops.get(H1 as never)!;
  assert.equal(o.signingAttempts[0]!.outcome, 'unusable'); assert.equal(o.signingAttempts[0]!.recovered, '0x00000000000000000000000000000000000000cc');
  assert.equal(o.signature, undefined); assert.equal(o.status, 'signing_unresolved'); assert.equal(l.keys.get(S)!.status, 'possibly_exposed');
});

test('preparing the SAME userOpHash again (a retry) does not reset the record: earlier attempts, the signature and the exposure all survive', () => {
  const s = new MemoryStore(); prepWith(s, H1);
  s.append('sign.intent', { userOpHash: H1, signer: S }); s.append('sign.cancelled', { userOpHash: H1, signer: S, reason: 'user' });
  prepWith(s, H1); // identical hash prepared again
  let o = deriveLedger(s.readAll()).ops.get(H1 as never)!;
  assert.equal(o.status, 'prepared', 'a rejected operation is prepared again'); assert.deepEqual(o.signingAttempts.map((a) => a.outcome), ['rejected']);
  s.append('sign.intent', { userOpHash: H1, signer: S }); s.append('sign.error', { userOpHash: H1, signer: S, error: 'usb' });
  prepWith(s, H1); // and again, after an UNCERTAIN attempt: nothing may be forgotten and the key stays exposed
  const l = deriveLedger(s.readAll()); o = l.ops.get(H1 as never)!;
  assert.equal(o.status, 'signing_unresolved'); assert.deepEqual(o.signingAttempts.map((a) => a.outcome), ['rejected', 'error']); assert.equal(l.keys.get(S)!.status, 'possibly_exposed');
  // a signed operation prepared again keeps its signature
  const t = new MemoryStore(); prepWith(t, H2); t.append('sign.intent', { userOpHash: H2, signer: S }); t.append('op.signed', { userOpHash: H2, signer: S, signature: '0x01' }); prepWith(t, H2);
  assert.equal(deriveLedger(t.readAll()).ops.get(H2 as never)!.signature, '0x01');
});

const R = '0x00000000000000000000000000000000000000cc'; // an address that was NOT asked to sign

test('a signature recovered to a DIFFERENT address: that address joins the signed set; retiring the requested signer does not resolve it', () => {
  const s = new MemoryStore(); prepWith(s, H1);
  s.append('sign.intent', { userOpHash: H1, signer: S }); s.append('sign.unusable', { userOpHash: H1, signer: S, recovered: R, reason: 'recovers to another address' });
  let l = deriveLedger(s.readAll());
  assert.equal(l.keys.get(S)!.status, 'possibly_exposed', 'the REQUESTED key stays conservatively possibly exposed');
  const k = l.keys.get(R)!;
  assert.equal(k.status, 'exposed_pending'); assert.equal(k.source, 'recovered_from_unusable_signature'); assert.equal(k.account, '0xacc'); assert.deepEqual(k.operations, [H1]);
  assert.ok(signedSet(l).includes(R as never) && signedSet(l).includes(S as never));
  assert.equal(l.ops.get(H1 as never)!.signature, undefined, 'the unusable signature is not stored and is never submitted');
  assert.deepEqual(l.ops.get(H1 as never)!.attempts, []);
  // the requested signer is rotated and its retirement becomes final
  s.append('key.retired_observed', { address: S, block: 5n }); s.append('key.retired_final', { address: S, basisKind: 'tag' });
  l = deriveLedger(s.readAll());
  assert.equal(l.keys.get(S)!.status, 'retired_final'); assert.equal(l.keys.get(R)!.status, 'exposed_pending', 'a DIFFERENT address that signed is not resolved by the retirement of the requested one');
  assert.ok(pendingExposure(l).some((x) => x.address === R));
  assert.equal(l.ops.get(H1 as never)!.status, 'void_signer_retired');
  assert.equal(l.ops.get(H1 as never)!.signingAttempts[0]!.recovered, R);
});

test('the recovered address is its own key: its own retirement resolves it, and it is never offered again as a fresh replacement index', async () => {
  const s = new MemoryStore(); prepWith(s, H1);
  s.append('sign.intent', { userOpHash: H1, signer: S }); s.append('sign.unusable', { userOpHash: H1, signer: S, recovered: R, reason: 'x' });
  s.append('key.retired_observed', { address: R, block: 9n }); s.append('key.retired_final', { address: R, basisKind: 'depth' });
  const l = deriveLedger(s.readAll());
  assert.equal(l.keys.get(R)!.status, 'retired_final'); assert.equal(l.keys.get(S)!.status, 'possibly_exposed');
  // namespace case: the recovered address is another key of the SAME wallet (index 5); replacement selection must skip it although the chain says state 0
  const { nextKeyIndex } = await import('../src/discovery.ts');
  const s2 = new MemoryStore(); prepWith(s2, H2);
  s2.append('sign.intent', { userOpHash: H2, signer: S }); s2.append('sign.unusable', { userOpHash: H2, signer: S, recovered: R, reason: 'x' });
  const l2 = deriveLedger(s2.readAll());
  const d = { keys: [{ id: { family: 0, chainId: 1, index: 0, role: 1, key: 4 }, address: '0x00000000000000000000000000000000000000d4', state: 1 }, { id: { family: 0, chainId: 1, index: 0, role: 1, key: 5 }, address: R, state: 0 }], foreignActive: [], highestExamined: {} } as never;
  assert.equal(nextKeyIndex(d, 1, l2), 6, 'index 5 (state 0 on chain, but it signed locally) is not offered');
});

test('a refused re-sign of an operation that already has a verified signature keeps it signed and the key exposed', () => {
  const s = new MemoryStore(); prepWith(s, H1);
  s.append('sign.intent', { userOpHash: H1, signer: S }); s.append('op.signed', { userOpHash: H1, signer: S, signature: '0x01' });
  s.append('sign.intent', { userOpHash: H1, signer: S }); s.append('sign.cancelled', { userOpHash: H1, signer: S, reason: 'user' });
  const l = deriveLedger(s.readAll()); const o = l.ops.get(H1 as never)!;
  assert.equal(o.status, 'signed'); assert.equal(o.signature, '0x01'); assert.equal(l.keys.get(S)!.status, 'exposed_pending');
  assert.equal(rejectionOutcome(l, H1 as never).kind, 'earlier_signature');
});

test('rejectionOutcome: safe, earlier uncertain (exposure and reservation remain)', () => {
  const a = new MemoryStore(); prepWith(a, H1); a.append('key.reserved', { address: N, role: 1, family: 0, index: 0, key: 2, chainId: 1, forOp: H1 });
  a.append('sign.intent', { userOpHash: H1, signer: S }); a.append('sign.cancelled', { userOpHash: H1, signer: S, reason: 'user' }); a.append('key.released', { address: N });
  assert.deepEqual(rejectionOutcome(deriveLedger(a.readAll()), H1 as never), { kind: 'safe', keyExposed: false, reservationHeld: false });
  const b = new MemoryStore(); prepWith(b, H1); b.append('key.reserved', { address: N, role: 1, family: 0, index: 0, key: 2, chainId: 1, forOp: H1 });
  b.append('sign.intent', { userOpHash: H1, signer: S }); b.append('sign.error', { userOpHash: H1, signer: S, error: 'usb' });
  b.append('sign.intent', { userOpHash: H1, signer: S }); b.append('sign.cancelled', { userOpHash: H1, signer: S, reason: 'user' });
  assert.deepEqual(rejectionOutcome(deriveLedger(b.readAll()), H1 as never), { kind: 'earlier_uncertain', keyExposed: true, reservationHeld: true });
});

test('rejectionText: the words match what the journal says (safe / earlier uncertain / earlier signature)', () => {
  const safe = new MemoryStore(); prepWith(safe, H1); safe.append('sign.intent', { userOpHash: H1, signer: S }); safe.append('sign.cancelled', { userOpHash: H1, signer: S, reason: 'u' });
  assert.match(rejectionText(deriveLedger(safe.readAll()), H1 as never, 'the device', S as never), /no signature was produced.*signing_rejected.*is NOT recorded as exposed by this operation/);
  const unc = new MemoryStore(); prepWith(unc, H1); unc.append('key.reserved', { address: N, role: 1, family: 0, index: 0, key: 2, chainId: 1, forOp: H1 });
  unc.append('sign.intent', { userOpHash: H1, signer: S }); unc.append('sign.error', { userOpHash: H1, signer: S, error: 'usb' }); unc.append('sign.intent', { userOpHash: H1, signer: S }); unc.append('sign.cancelled', { userOpHash: H1, signer: S, reason: 'u' });
  const t = rejectionText(deriveLedger(unc.readAll()), H1 as never, 'the device', S as never);
  assert.match(t, /does NOT resolve an EARLIER attempt/); assert.match(t, /POSSIBLY EXPOSED/); assert.match(t, /signing_unresolved/); assert.match(t, /reservation is kept/); assert.doesNotMatch(t, /is NOT recorded as exposed/);
  const sig = new MemoryStore(); prepWith(sig, H1); sig.append('sign.intent', { userOpHash: H1, signer: S }); sig.append('op.signed', { userOpHash: H1, signer: S, signature: '0x01' }); sig.append('sign.intent', { userOpHash: H1, signer: S }); sig.append('sign.cancelled', { userOpHash: H1, signer: S, reason: 'u' });
  const u = rejectionText(deriveLedger(sig.readAll()), H1 as never, 'the device', S as never);
  assert.match(u, /verified signature from an EARLIER attempt/); assert.match(u, /does not revoke it/); assert.match(u, /EXPOSED/); assert.match(u, /bunker submit/); assert.doesNotMatch(u, /is NOT recorded as exposed/);
});
