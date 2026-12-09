import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashMessage, recoverAddress, keccak256, concat } from 'viem';
import { TrezorSession, UsbTransport, withRelaxedPathChecks, RelaxedSession, TrezorError } from '../src/index.ts';
import { createFakeTrezor } from '../src/testing/fake-trezor.ts';

const H = 0x80000000;
const BUNKER = [44 + H, 60 + H, 9999 + H, 1 + H, 0 + H, 0 + H, 0 + H];
const STANDARD = [44 + H, 60 + H, 0 + H, 0, 0];

async function open(opts = {}) {
  const fake = createFakeTrezor(opts);
  const transport = new UsbTransport({ usbInterface: fake.usbInterface as never, kind: 'node' });
  const prompts: string[] = [];
  const session = await TrezorSession.open(transport, { ui: { onButtonRequest: (c) => prompts.push(c) } });
  return { fake, session, prompts };
}
const consent = (answer: boolean, calls: unknown[] = []) => ({ requestConsent: async (i: unknown) => { calls.push(i); return answer; } });

test('real transport-common + protobuf framing: Initialize -> Features, standard path address', async () => {
  const { session, fake } = await open();
  assert.equal(session.features.internal_model, 'T2T1');
  assert.equal(session.safetyLevel(), 'Strict');
  const a = await session.ethereumGetAddress(STANDARD);
  assert.match(a, /^0x[0-9a-fA-F]{40}$/);
  assert.deepEqual(fake.log.received.slice(0, 2), ['Initialize', 'EthereumGetAddress']);
  await session.close();
});

test('Strict rejects the bunker path with forbidden_key_path', async () => {
  const { session } = await open();
  await assert.rejects(() => session.ethereumGetAddress(BUNKER), (e: TrezorError) => e.kind === 'forbidden_key_path');
});

test('signMessage and signTypedHash verify against the derived address (test mnemonic)', async () => {
  const { session } = await open({ initialSafety: 'PromptAlways' });
  const addr = await session.ethereumGetAddress(BUNKER);
  const msg = Uint8Array.from({ length: 52 }, (_, i) => i);
  const s = await session.ethereumSignMessage(BUNKER, msg);
  const rec = await recoverAddress({ hash: hashMessage({ raw: msg }), signature: (s.r + s.s.slice(2) + s.v.toString(16)) as `0x${string}` });
  assert.equal(rec.toLowerCase(), addr.toLowerCase());
  const ds = '0x' + '11'.repeat(32); const mh = '0x' + '22'.repeat(32);
  const t = await session.ethereumSignTypedHash(BUNKER, ds, mh);
  const rec2 = await recoverAddress({ hash: keccak256(concat(['0x1901', ds as `0x${string}`, mh as `0x${string}`])), signature: (t.r + t.s.slice(2) + t.v.toString(16)) as `0x${string}` });
  assert.equal(rec2.toLowerCase(), addr.toLowerCase());
});

test('safety workflow: Strict -> consent -> temporary prompt -> use -> restore Strict', async () => {
  const { session, fake, prompts } = await open();
  const calls: unknown[] = [];
  const { value, safety } = await withRelaxedPathChecks(session, consent(true, calls), () => session.ethereumGetAddress(BUNKER));
  assert.match(value, /^0x/);
  assert.equal(calls.length, 1);
  assert.deepEqual(fake.log.applySettings, ['PromptTemporarily', 'Strict']);
  assert.deepEqual(safety, { initialLevel: 'Strict', changed: true, restored: true, finalLevel: 'Strict' });
  assert.equal(fake.device.effective(), 'Strict');
  assert.ok(prompts.includes('UnknownDerivationPath'), 'device warned about the path');
});

test('declined consent: no ApplySettings is ever sent', async () => {
  const { session, fake } = await open();
  await assert.rejects(() => withRelaxedPathChecks(session, consent(false), async () => 1), (e: TrezorError) => e.kind === 'safety_declined');
  assert.deepEqual(fake.log.applySettings, []);
  assert.equal(fake.device.effective(), 'Strict');
});

test('rejecting on the device leaves the setting unchanged and surfaces safety_change_rejected', async () => {
  const { session, fake } = await open({ rejectApplySettings: ['PromptTemporarily'] });
  await assert.rejects(() => withRelaxedPathChecks(session, consent(true), async () => 1), (e: TrezorError) => e.kind === 'safety_change_rejected');
  assert.equal(fake.device.effective(), 'Strict');
  assert.deepEqual(fake.log.applySettings, ['PromptTemporarily']);
});

test('PromptAlways is NEVER overwritten: no ApplySettings, not even a consent prompt', async () => {
  const { session, fake } = await open({ initialSafety: 'PromptAlways' });
  const calls: unknown[] = [];
  const { safety } = await withRelaxedPathChecks(session, consent(true, calls), () => session.ethereumGetAddress(BUNKER));
  assert.equal(calls.length, 0);
  assert.deepEqual(fake.log.applySettings, []);
  assert.equal(safety.changed, false);
  assert.equal(fake.device.safetyStored, 'PromptAlways');
});

test('pre-existing PromptTemporarily is left alone and not restored', async () => {
  const { session, fake } = await open({ initialSafety: 'PromptTemporarily' });
  const { safety } = await withRelaxedPathChecks(session, consent(true), () => session.ethereumGetAddress(BUNKER));
  assert.equal(safety.changed, false);
  assert.deepEqual(fake.log.applySettings, []);
  assert.equal(fake.device.effective(), 'PromptTemporarily');
});

test('MODEL CHECK: requesting PromptTemporarily over a persisted PromptAlways would downgrade it (why the guard exists)', async () => {
  const { session, fake } = await open({ initialSafety: 'PromptAlways' });
  await session.applySafetyChecks('PromptTemporarily'); // raw call, bypassing the guard
  fake.device.reboot();
  assert.equal(fake.device.effective(), 'Strict', 'persisted PromptAlways was silently replaced by Strict');
});

test('failure inside the relaxed section still restores Strict and attaches the outcome', async () => {
  const { session, fake } = await open();
  await assert.rejects(
    () => withRelaxedPathChecks(session, consent(true), async () => { throw new Error('boom'); }),
    (e: Error & { safety?: { restored: boolean } }) => e.message === 'boom' && e.safety?.restored === true,
  );
  assert.equal(fake.device.effective(), 'Strict');
  assert.deepEqual(fake.log.applySettings, ['PromptTemporarily', 'Strict']);
});

test('restore rejected on the device: reported as not restored, with reboot advice, temp mode still active', async () => {
  const { session, fake } = await open({ rejectApplySettings: ['Strict'] });
  const events: string[] = [];
  const { safety } = await withRelaxedPathChecks(session, { requestConsent: async () => true, notify: (e) => events.push(e.kind) }, () => session.ethereumGetAddress(BUNKER));
  assert.equal(safety.restored, false);
  assert.ok(safety.restoreError);
  assert.ok(events.includes('restore_failed'));
  assert.equal(fake.device.effective(), 'PromptTemporarily');
  fake.device.reboot();
  assert.equal(fake.device.effective(), 'Strict', 'reboot restores Strict (model of source)');
});

test('disconnect during the relaxed section: restore fails cleanly, error surfaces', async () => {
  const { session, fake } = await open({ disconnectOn: 'EthereumGetAddress' });
  await assert.rejects(
    () => withRelaxedPathChecks(session, consent(true), () => session.ethereumGetAddress(BUNKER)),
    (e: Error & { safety?: { restored: boolean; restoreError?: string } }) => e.safety?.restored === false && !!e.safety.restoreError,
  );
  fake.device.reboot();
  assert.equal(fake.device.effective(), 'Strict');
});

test('RelaxedSession: many operations, ONE enable and ONE restore (fewer confirmations per session); end() is idempotent', async () => {
  const { session, fake } = await open();
  const rs = await RelaxedSession.begin(session, consent(true));
  try {
    for (let i = 0; i < 5; i++) await rs.run(() => session.ethereumGetAddress([...BUNKER.slice(0, 6), i + H]));
  } finally { await rs.end(); }
  await rs.end(); await rs.end();
  assert.deepEqual(fake.log.applySettings, ['PromptTemporarily', 'Strict']);
  assert.equal(rs.outcome.restored, true);
  assert.equal(fake.device.effective(), 'Strict');
});

test('RelaxedSession: consent is asked once; declined consent sends nothing; PromptAlways is never touched and end() restores nothing', async () => {
  const a = await open();
  const calls: unknown[] = [];
  const rs = await RelaxedSession.begin(a.session, consent(true, calls));
  await rs.end();
  assert.equal(calls.length, 1);
  const b = await open();
  await assert.rejects(() => RelaxedSession.begin(b.session, consent(false)), (e: TrezorError) => e.kind === 'safety_declined');
  assert.deepEqual(b.fake.log.applySettings, []);
  const c = await open({ initialSafety: 'PromptAlways' });
  const rc = await RelaxedSession.begin(c.session, consent(true, calls));
  await rc.end();
  assert.deepEqual(c.fake.log.applySettings, []);
  assert.equal(c.fake.device.safetyStored, 'PromptAlways');
  assert.equal(rc.outcome.changed, false);
});

test('RelaxedSession: restore failure after the session is reported (not thrown) with restart advice; a second end() does not retry silently', async () => {
  const { session, fake } = await open({ rejectApplySettings: ['Strict'] });
  const events: { kind: string; advice?: string }[] = [];
  const rs = await RelaxedSession.begin(session, { requestConsent: async () => true, notify: (e) => events.push(e as never) });
  const out = await rs.end();
  assert.equal(out.restored, false);
  assert.ok(events.find((e) => e.kind === 'restore_failed')?.advice?.includes('Restart'));
  assert.equal(fake.device.effective(), 'PromptTemporarily');
  assert.deepEqual(fake.log.applySettings, ['PromptTemporarily', 'Strict']);
  await rs.end();
  assert.deepEqual(fake.log.applySettings, ['PromptTemporarily', 'Strict'], 'no repeated unprompted restore attempts');
});

test('unplug during signing: close() does not release a vanished device (no library "Session background error"), restore reports honestly, original error kept', async () => {
  const errors: unknown[][] = []; const orig = console.error; console.error = (...a: unknown[]) => { errors.push(a); };
  try {
    const { session, fake } = await open({ disconnectOn: 'EthereumSignMessage' });
    const rs = await RelaxedSession.begin(session, consent(true));
    const addr = await session.ethereumGetAddress(BUNKER); assert.match(addr, /^0x/);
    let original: unknown;
    try { await session.ethereumSignMessage(BUNKER, new Uint8Array(32)); } catch (e) { original = e; }
    assert.ok(original instanceof TrezorError && (original as TrezorError).kind === 'transport', 'the original transport failure is what the caller sees');
    assert.equal(session.lost, true);
    const out = await rs.end();
    assert.equal(out.changed, true); assert.equal(out.restored, false); assert.match(out.restoreError ?? '', /disconnected/);
    await session.close(); await session.close(); // idempotent, never throws
    assert.deepEqual(errors.filter((a) => String(a[0]).includes('Session background error')), [], 'no upstream session-bookkeeping error');
    fake.device.reboot(); assert.equal(fake.device.effective(), 'Strict');
  } finally { console.error = orig; }
});

test('close() on a device that vanished without any failed call is detected by enumeration and does not release', async () => {
  const errors: unknown[][] = []; const orig = console.error; console.error = (...a: unknown[]) => { errors.push(a); };
  try {
    const { session, fake } = await open();
    fake.device.disconnected = true;
    await session.close();
    assert.deepEqual(errors.filter((a) => String(a[0]).includes('Session background error')), []);
  } finally { console.error = orig; }
});

test('a signature obtained in the relaxed section survives a rejected restoration: it is returned, the failure is only in the outcome', async () => {
  const { session, fake } = await open({ rejectApplySettings: ['Strict'], initialSafety: 'Strict' });
  const { value, safety } = await withRelaxedPathChecks(session, consent(true), async () => session.ethereumSignMessage(BUNKER, new Uint8Array(32).fill(7)).catch(async () => {
    // Strict is relaxed only for the path scheme; a message at the bunker path signs under PromptTemporarily
    throw new Error('signing unexpectedly failed');
  }));
  assert.match(value.r, /^0x[0-9a-f]{64}$/); assert.equal(safety.changed, true); assert.equal(safety.restored, false); assert.match(safety.restoreError ?? '', /./);
  assert.equal(fake.device.effective(), 'PromptTemporarily', 'still relaxed: the wallet must say so (it does: RESTORE_ADVICE)');
});

test('restoring Strict can happen BEFORE later network work: end() right after the last device call leaves the device Strict while the caller keeps its signature', async () => {
  const { session, fake } = await open();
  const rs = await RelaxedSession.begin(session, consent(true));
  const sig = await session.ethereumSignMessage(BUNKER, new Uint8Array(32).fill(1));
  const out = await rs.end(); // the CLI does this right after persisting the signature, before submitting anything
  assert.equal(out.restored, true); assert.equal(fake.device.effective(), 'Strict');
  assert.match(sig.r, /^0x/); // the signature is still usable after the device was restored and closed
  await session.close();
});

test('close(): an unexpected release failure with the device still connected is REPORTED (not thrown); a vanished device is not an issue', async () => {
  const { session } = await open();
  (session.transport as unknown as { release: () => Promise<never> }).release = async () => { throw new Error('release exploded'); };
  const r = await session.close();
  assert.equal(r.deviceLost, false); assert.ok(r.issues.some((i) => /releasing the device session failed \(release exploded\)/.test(i)), r.issues.join('|'));
  const again = await session.close(); assert.deepEqual(again.issues, [], 'idempotent');
  const b = await open({ disconnectOn: 'EthereumGetAddress' });
  await assert.rejects(() => b.session.ethereumGetAddress(BUNKER));
  const rb = await b.session.close(); assert.deepEqual(rb, { deviceLost: true, issues: [] });
});

test('close(): a failing enumeration and a failing transport.stop are reported while the device may still be connected', async () => {
  const { session } = await open();
  const t = session.transport as unknown as { enumerate: () => Promise<never>; stop: () => void };
  t.enumerate = async () => { throw new Error('enumeration broke'); }; t.stop = () => { throw new Error('stop broke'); };
  const r = await session.close();
  assert.ok(r.issues.some((i) => /could not confirm whether the device is still connected \(enumeration broke\)/.test(i))); assert.ok(r.issues.some((i) => /stopping the transport failed \(stop broke\)/.test(i)));
});

test('open() that fails after the session was acquired (Initialize fails: device unplugged) cleans up and surfaces the ORIGINAL error', async () => {
  const errors: unknown[][] = []; const orig = console.error; console.error = (...a: unknown[]) => { errors.push(a); };
  try {
    const fake = createFakeTrezor({ disconnectOn: 'Initialize' });
    const transport = new UsbTransport({ usbInterface: fake.usbInterface as never, kind: 'node' });
    let stopped = 0; const stop = transport.stop.bind(transport); transport.stop = () => { stopped++; return stop(); };
    await assert.rejects(() => TrezorSession.open(transport), (e: Error) => e instanceof TrezorError && e.kind === 'transport');
    assert.equal(stopped, 1, 'the transport was stopped');
    assert.deepEqual(errors.filter((a) => String(a[0]).includes('Session background error')), []);
  } finally { console.error = orig; }
});

test('open() with no device attached stops the transport and reports no_device', async () => {
  const fake = createFakeTrezor({}); fake.device.disconnected = true;
  const transport = new UsbTransport({ usbInterface: fake.usbInterface as never, kind: 'node' });
  let stopped = 0; const stop = transport.stop.bind(transport); transport.stop = () => { stopped++; return stop(); };
  await assert.rejects(() => TrezorSession.open(transport), (e: Error) => e instanceof TrezorError && e.kind === 'no_device');
  assert.equal(stopped, 1);
});

test('open() failing part-way: the original error is kept AND unexpected cleanup problems are reported (attached to it and via onCleanupIssue)', async () => {
  const fake = createFakeTrezor({});
  const transport = new UsbTransport({ usbInterface: fake.usbInterface as never, kind: 'node' });
  (transport as unknown as { call: () => Promise<unknown> }).call = async () => ({ success: false, error: { code: 'something odd', message: 'Initialize failed' } }); // not a disconnect
  transport.stop = () => { throw new Error('stop broke during cleanup'); };
  // a device that is still enumerated while Initialize failed for another reason: make presence report "unknown" so the issue is unexpected
  (transport as unknown as { enumerate: () => Promise<never> }).enumerate = (() => { let n = 0; const real = transport.enumerate.bind(transport); return (async () => { if (++n > 1) throw new Error('enumeration broke'); return real(); }) as never; })();
  const seen: unknown[] = [];
  await assert.rejects(() => TrezorSession.open(transport, { onCleanupIssue: (r) => seen.push(r) }), (e: Error & { cleanup?: { issues: string[] } }) => e instanceof TrezorError && e.kind === 'transport' && !!e.cleanup?.issues.length);
  assert.equal(seen.length, 1);
});

test('close(): an UNSUCCESSFUL RESULT from transport.release (not an exception) is an issue; a device-gone result is not', async () => {
  const a = await open();
  (a.session.transport as unknown as { release: () => Promise<unknown> }).release = async () => ({ success: false, error: 'session not found' });
  const ra = await a.session.close(); assert.ok(ra.issues.some((i) => /refused by the transport \(session not found\)/.test(i)), ra.issues.join('|'));
  const b = await open();
  (b.session.transport as unknown as { release: () => Promise<unknown> }).release = async () => ({ success: false, error: 'device not found' });
  const rb = await b.session.close(); assert.deepEqual(rb.issues, []); assert.equal(rb.deviceLost, true);
});
