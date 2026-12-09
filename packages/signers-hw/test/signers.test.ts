import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLedgerSigner, createTrezorSigner } from '../src/index.ts';
import { SignerCancelled } from '@bunker/wallet';

const id = { family: 0, chainId: 1337, index: 0, role: 1 as const, key: 3 };
const H = `0x${'ab'.repeat(32)}` as const;
const notes: string[] = []; const ui = { notice: (t: string) => notes.push(t) };
const sig = { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 };

test('Ledger: path without "m/", message without 0x, v kept; the rendering warning is shown before the signature', async () => {
  let seen: { path?: string; msg?: string } = {};
  const eth = { getAddress: async (p: string) => ({ address: '0x00000000000000000000000000000000000000a1' }), signPersonalMessage: async (p: string, m: string) => { seen = { path: p, msg: m }; return sig; } };
  const s = createLedgerSigner(eth, ui);
  assert.equal(s.kind, 'ledger'); assert.match(await s.getAddress(id), /^0x00000000000000000000000000000000000000A1$/i);
  const r = await s.personalSignDigest(id, H);
  assert.equal(seen.path, "44'/60'/0'/9999'/1337'/0'/1'/3'"); assert.equal(seen.msg, 'ab'.repeat(32)); assert.equal(r.v, 27);
  assert.ok(notes.some((n) => /depends on the device model and its Ethereum app version/.test(n)));
});
test('Ledger: only status 0x6985 is a definitive rejection; anything else stays an unknown outcome', async () => {
  const mk = (e: unknown) => createLedgerSigner({ getAddress: async () => ({ address: '0x' }), signPersonalMessage: async () => { throw e; } }, ui);
  await assert.rejects(() => mk(Object.assign(new Error('denied'), { statusCode: 0x6985 })).personalSignDigest(id, H), SignerCancelled);
  for (const e of [new Error('disconnected'), Object.assign(new Error('locked'), { statusCode: 0x5515 }), Object.assign(new Error('x'), { name: 'DisconnectedDevice' })])
    await assert.rejects(() => mk(e).personalSignDigest(id, H), (x: unknown) => !(x instanceof SignerCancelled));
});
test('Trezor: hardened path array and raw 32 bytes; user_cancelled is the only definitive rejection', async () => {
  let got: { path?: readonly number[]; msg?: Uint8Array } = {};
  const session = { ethereumGetAddress: async () => '0x00000000000000000000000000000000000000a2', ethereumSignMessage: async (p: readonly number[], m: Uint8Array) => { got = { path: p, msg: m }; return sig; } };
  const s = createTrezorSigner(session, ui); await s.personalSignDigest(id, H);
  assert.equal(got.path!.length, 8); assert.ok(got.path!.every((c) => c >= 0x80000000)); assert.equal(got.msg!.length, 32);
  const rej = createTrezorSigner({ ...session, ethereumSignMessage: async () => { throw Object.assign(new Error('cancel'), { name: 'TrezorError', kind: 'user_cancelled' }); } }, ui);
  await assert.rejects(() => rej.personalSignDigest(id, H), SignerCancelled);
  const unk = createTrezorSigner({ ...session, ethereumSignMessage: async () => { throw Object.assign(new Error('usb'), { name: 'TrezorError', kind: 'transport' }); } }, ui);
  await assert.rejects(() => unk.personalSignDigest(id, H), (x: unknown) => !(x instanceof SignerCancelled));
});
