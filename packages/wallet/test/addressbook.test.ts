import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AddressBook, AddressMismatch, journalAssociations, validPrederived, DERIVATION_SCHEME, type PrederivedStore } from '../src/addressbook.ts';
import { deriveLedger } from '../src/exposure.ts';
import { MemoryStore } from '../src/journal.ts';
import { bunkerPathString, type BunkerKeyId } from '@bunker/core';

const id = (key: number, role: 0 | 1 = 1): BunkerKeyId => ({ family: 0, chainId: 1337, index: 0, role, key });
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as `0x${string}`;
const ACC = A(0xacc);

test('a path is derived on the device once per process: the second request is served from the live result', async () => {
  const book = new AddressBook({ recorded: {} }); let calls = 0;
  const dev = async () => { calls++; return A(7); };
  assert.equal(await book.derive(id(3), dev), A(7)); assert.equal(await book.derive(id(3), dev), A(7));
  assert.equal(calls, 1); assert.equal(book.lookup(id(3))!.provenance, 'live'); assert.deepEqual(book.liveAddresses(), [A(7)]);
});

test('a recorded address is NOT live: a replacement still needs the device, and a disagreement fails closed', async () => {
  const rec = { [bunkerPathString(id(4))]: A(4) };
  const book = new AddressBook({ recorded: rec });
  assert.equal(book.lookup(id(4))!.provenance, 'recorded'); assert.deepEqual(book.liveAddresses(), [], 'recorded addresses are not counted as verified now');
  let calls = 0; assert.equal(await book.derive(id(4), async () => { calls++; return A(4); }), A(4)); assert.equal(calls, 1);
  assert.equal(book.lookup(id(4))!.provenance, 'live');
  const other = new AddressBook({ recorded: { ...rec } });
  await assert.rejects(() => other.derive(id(4), async () => A(0x99)), (e: unknown) => e instanceof AddressMismatch && e.source === 'recorded' && /different seed, passphrase or device/.test(e.message));
  assert.equal(other.lookup(id(4))!.address, A(4), 'a mismatch changes nothing');
  assert.deepEqual(other.liveAddresses(), []);
});

test('mismatch is detected against journal-derived and prepared addresses too (wrong seed / passphrase on the same device)', async () => {
  const p = bunkerPathString(id(9));
  await assert.rejects(() => new AddressBook({ recorded: {}, prederived: { [p]: A(9) } }).derive(id(9), async () => A(1)), (e: unknown) => e instanceof AddressMismatch && e.source === 'prederived');
  await assert.rejects(() => new AddressBook({ recorded: {}, journal: { [p]: A(9) } }).derive(id(9), async () => A(1)), (e: unknown) => e instanceof AddressMismatch && e.source === 'journal');
});

test('advance preparation records nothing as "recorded"; a prepared address is never "live" or "recorded"', async () => {
  const rec: Record<string, `0x${string}`> = {}; const book = new AddressBook({ recorded: rec, prederived: {} });
  await book.derive(id(12), async () => A(12), { record: false });
  assert.deepEqual(rec, {});
  const b2 = new AddressBook({ recorded: {}, prederived: { [bunkerPathString(id(12))]: A(12) } });
  assert.equal(b2.lookup(id(12))!.provenance, 'prederived'); assert.equal(b2.ofAddress(A(12))!.provenance, 'prederived');
});

const store = (over: Partial<PrederivedStore> = {}, entries: PrederivedStore['entries'] = { [bunkerPathString(id(5))]: { address: A(5), at: 1 } }): PrederivedStore =>
  ({ scheme: DERIVATION_SCHEME, account: ACC, chainId: 1337, family: 0, index: 0, entries, ...over });
const who = { account: ACC, chainId: 1337, family: 0, index: 0 };

test('prepared addresses are bound to the wallet identity: another account, chain, family, index or scheme discards them all', () => {
  assert.equal(Object.keys(validPrederived(store(), who).entries).length, 1);
  for (const over of [{ account: A(0xbad) }, { chainId: 1 }, { family: 1 }, { index: 1 }, { scheme: 'm/44/60' }]) {
    const v = validPrederived(store(over), who); assert.deepEqual(v.entries, {}); assert.equal(v.dropped, 1); assert.match(v.reason!, /different wallet identity/);
  }
});

test('prepared entries whose path leaves this wallet\'s namespace, is not fully hardened, or whose address is malformed are dropped individually', () => {
  const good = bunkerPathString(id(5));
  const entries = {
    [good]: { address: A(5), at: 1 },
    [bunkerPathString({ ...id(6), chainId: 1 })]: { address: A(6), at: 1 },          // another chain
    [bunkerPathString({ ...id(7), index: 3 })]: { address: A(7), at: 1 },             // another account index
    "m/44'/60'/0'/9999'/1337'/0'/1'/8": { address: A(8), at: 1 },                     // not hardened
    [bunkerPathString(id(9))]: { address: 'nonsense' as never, at: 1 },
  };
  const v = validPrederived(store({}, entries), who);
  assert.deepEqual(Object.keys(v.entries), [good]); assert.equal(v.dropped, 4);
});

test('the journal already holds path↔address associations of every prepared operation', () => {
  const s = new MemoryStore();
  s.append('op.prepared', { userOpHash: '0x' + '11'.repeat(32), sender: ACC, nonce: 0n, chainId: 1337, signer: A(1), next: A(2), signerId: id(1), nextId: id(2), blockNumber: 1n });
  const j = journalAssociations(deriveLedger(s.readAll()));
  assert.deepEqual(j, { [bunkerPathString(id(1))]: A(1), [bunkerPathString(id(2))]: A(2) });
});
