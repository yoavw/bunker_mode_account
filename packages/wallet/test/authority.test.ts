// Externally supplied authorities (public address only), id-less KeyRef/address-book/review support, and the software-only private-key export capability.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { getAddress } from 'viem';
import { validateExternalAuthority, AuthorityRefused, EXTERNAL_AUTHORITY_CONFIRMATION } from '../src/authority.ts';
import { AddressBook } from '../src/addressbook.ts';
import { describeCall } from '../src/prepare.ts';
import { SoftwareSeedSigner } from '../src/signer.ts';
import { addressOfKey, wipe } from '../src/keystore.ts';
import { encodeAddKeysCall } from '@bunker/core';

const ACC = '0x00000000000000000000000000000000000000ac' as const;
const EXT = getAddress('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd');
const MNEMONIC = 'test test test test test test test test test test test junk';
const client = (state: number | 'throw', code = '0x60') => ({ getCode: async () => code, readContract: async () => { if (state === 'throw') throw new Error('rpc down'); return state; } }) as never;

test('external authority: a valid address is accepted (checksummed), lower-case, upper-case and EIP-55 forms alike', async () => {
  const base = { derived: [] as never[] };
  assert.equal(await validateExternalAuthority({ ...base, address: EXT.toLowerCase() }), EXT);
  assert.equal(await validateExternalAuthority({ ...base, address: EXT }), EXT);
  assert.equal(await validateExternalAuthority({ ...base, address: `0x${EXT.slice(2).toUpperCase()}` }), EXT);
  assert.ok(EXTERNAL_AUTHORITY_CONFIRMATION.length > 10);
});
test('external authority: format, checksum, zero, duplicates, derived keys, the submission EOA and unverified recovery keys are refused with every reason listed', async () => {
  const bad = (c: Parameters<typeof validateExternalAuthority>[0], re: RegExp) => assert.rejects(() => validateExternalAuthority(c), (e: unknown) => e instanceof AuthorityRefused && re.test(e.message));
  await bad({ derived: [], address: '0x1234' }, /20-byte/); await bad({ derived: [], address: 'not an address' }, /20-byte/);
  const i = [...EXT.slice(2)].findIndex((c) => /[a-f]/i.test(c)) + 2; const flipped = EXT.slice(0, i) + (EXT[i] === EXT[i]!.toLowerCase() ? EXT[i]!.toUpperCase() : EXT[i]!.toLowerCase()) + EXT.slice(i + 1);
  await bad({ derived: [], address: flipped }, /checksum/);
  await bad({ derived: [], address: `0x${'00'.repeat(20)}` }, /zero address/);
  await bad({ derived: [EXT], address: EXT }, /already a key this wallet derived/);
  await bad({ derived: [], submissionEoa: EXT, address: EXT }, /submission EOA/);
  await bad({ derived: [], plan: [EXT], address: EXT }, /twice in the same plan/);
  await bad({ derived: [], recoveryKeys: [{ address: EXT, backupVerified: false }], address: EXT }, /NOT been verified/);
  assert.equal(await validateExternalAuthority({ derived: [], recoveryKeys: [{ address: EXT, backupVerified: true }], address: EXT }), EXT);
});
test('external authority: the authoritative on-chain state must be 0; active and retired are refused; an unreadable state is refused (never read as 0)', async () => {
  assert.equal(await validateExternalAuthority({ derived: [], address: EXT, chain: { client: client(0), account: ACC } }), EXT);
  await assert.rejects(() => validateExternalAuthority({ derived: [], address: EXT, chain: { client: client(1), account: ACC } }), /already knows this address \(on-chain state 1: active/);
  await assert.rejects(() => validateExternalAuthority({ derived: [], address: EXT, chain: { client: client(2), account: ACC } }), /retired key can never be authorised again/);
  await assert.rejects(() => validateExternalAuthority({ derived: [], address: EXT, chain: { client: client('throw'), account: ACC } }), /could not read the authoritative key state/);
  await assert.rejects(() => validateExternalAuthority({ derived: [], address: EXT, chain: { client: client(0, '0x'), account: ACC } }), /could not read/);
});
test('address book and review: external authorities are labelled as such (no derivation path), distinct from derived and from unknown addresses', () => {
  const book = new AddressBook({ recorded: {}, external: { [EXT.toLowerCase()]: 'cold storage' } });
  assert.deepEqual(book.externalOf(EXT), { label: 'cold storage' }); assert.equal(book.externalOf(ACC), undefined); assert.equal(book.ofAddress(EXT), undefined, 'an external authority has no path association');
  const call = encodeAddKeysCall(ACC, [EXT]);
  assert.match(describeCall(ACC, call, {}, undefined, book.externals()), /KNOWN EXTERNAL AUTHORITY "cold storage".*no derivation path/);
  assert.match(describeCall(ACC, call, {}), /EXTERNALLY SUPPLIED.*NOT verified/);
});
test('SoftwareSeedSigner.exportPrivateKey: returns the key whose address is the derived address; the capability is a class method, not part of any other signer', async () => {
  const s = new SoftwareSeedSigner(MNEMONIC); const id = { family: 0, chainId: 1337, index: 0, role: 0 as const, key: 3 };
  const k = s.exportPrivateKey(id); assert.equal(k.length, 32); assert.equal(addressOfKey(k), await s.getAddress(id)); wipe(k); assert.ok(k.every((b) => b === 0));
  // hardware code can never export: no private-key / export API exists in the hardware signer packages (source scan)
  for (const dir of ['signers-hw', 'signer-trezor']) { const d = join(import.meta.dirname, '../../..', dir, 'src'); for (const f of readdirSync(d)) if (f.endsWith('.ts')) assert.ok(!/exportPrivateKey|exportSeed|getXpub|xpub/i.test(readFileSync(join(d, f), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')) || ['protobuf.ts', 'session.ts'].includes(f), `${dir}/${f}`); }
});
