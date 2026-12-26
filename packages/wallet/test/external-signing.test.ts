// External signing: signature import verification (canonical hash, 65 bytes, v conversion, high-s, recovered signer == expected ACTIVE authority, operation unchanged, intent recorded first).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { SECP256K1_N } from '@bunker/core';
import { MemoryStore } from '../src/journal.ts';
import { ExposureJournal } from '../src/exposure.ts';
import { importExternalSignature, splitSignature, parseSignatureInput, fieldsFromRpcForm, ExternalSigningError } from '../src/external-signing.ts';
import { SignaturePersistError } from '../src/signing.ts';
import { ERC1967_IMPLEMENTATION_SLOT } from '../src/implementation.ts';
import { opHash } from '../src/userop.ts';
import { rpcForm } from '../src/userop.ts';

const EP = '0x433709009B8330FDa32311DF1C2AFA402eD8D009' as const; const ACCT = `0x${'44'.repeat(20)}` as Address; const IMPL = `0x${'99'.repeat(20)}` as Address; const NEXT = `0x${'02'.repeat(20)}` as Address;
const ext = privateKeyToAccount(`0x${'0b'.repeat(32)}`); const other = privateKeyToAccount(`0x${'0c'.repeat(32)}`);
const fields = { sender: ACCT, nonce: 5n, callData: '0x1234' as Hex, callGasLimit: 100000n, verificationGasLimit: 200000n, preVerificationGas: 50000n, maxFeePerGas: 10n, maxPriorityFeePerGas: 1n };
const CH = 1337; const H = opHash(fields, CH, EP);
const sign = async (acct: typeof ext, hash: Hex): Promise<Hex> => acct.signMessage({ message: { raw: hash } });

function world(o: { state?: number; nonce?: bigint; nextState?: number; intent?: boolean; signed?: boolean } = {}) {
  const s = new MemoryStore(); const j = new ExposureJournal(s);
  const put = async () => {
    await s.append('op.prepared', { userOpHash: H, sender: ACCT, nonce: fields.nonce, chainId: CH, signer: ext.address, next: NEXT, fields, entryPoint: EP });
    await s.append('key.reserved', { address: NEXT, role: 1, family: 0, index: 0, key: 1, chainId: CH, forOp: H });
    if (o.intent !== false) await s.append('sign.intent', { userOpHash: H, signer: ext.address, device: 'external', external: true });
    if (o.signed) await s.append('op.signed', { userOpHash: H, signer: ext.address, signature: `0x${'11'.repeat(65)}`, fields });
  };
  const client = {
    getStorageAt: async ({ slot }: { slot: Hex }) => (slot === ERC1967_IMPLEMENTATION_SLOT ? `0x${'00'.repeat(12)}${IMPL.slice(2)}` : '0x'),
    getCode: async () => '0x6001', getBlock: async () => ({ number: 7n }),
    readContract: async ({ functionName, args }: { functionName: string; args: unknown[] }) => (functionName === 'keys' ? ((args[0] as string).toLowerCase() === NEXT.toLowerCase() ? (o.nextState ?? 0) : (o.state ?? 1)) : (o.nonce ?? fields.nonce)),
  } as never;
  const ctx = { chainId: CH, account: ACCT, entryPoint: EP, implementations: { addresses: [IMPL] } };
  return { j, put, client, ctx, s };
}
const refused = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: unknown) => e instanceof ExternalSigningError && re.test(e.message));

test('import: a valid personal_sign signature (v 27/28) is converted to v 31/32, persisted durably before anything else, and returned; the signer is the external authority', async () => {
  const w = world(); await w.put();
  const sig = await sign(ext, H); assert.ok(['1b', '1c'].includes(sig.slice(-2)));
  const signed = await importExternalSignature(w.client, w.j, H, { signature: sig }, w.ctx);
  assert.ok(['1f', '20'].includes(signed.signature.slice(-2)), 'v is 31/32'); const rec = w.j.ledger().ops.get(H)!;
  assert.equal(rec.signature, signed.signature); assert.equal(rec.status, 'signed'); assert.equal(w.j.ledger().keys.get(ext.address.toLowerCase())!.status, 'exposed_pending');
  const e = w.s.readAll().at(-1)!; assert.equal(e.type, 'op.signed'); assert.equal((e.data as { external: boolean }).external, true);
});
test('import: v given as 0/1, 31/32 works; high-s is normalised to low-s for the same key; the recovered signer must equal the expected authority', async () => {
  const sig = await sign(ext, H); const rs = sig.slice(0, 130); const v = parseInt(sig.slice(130), 16);
  for (const vb of [v - 27, v, v + 4]) { const w = world(); await w.put(); const out = await importExternalSignature(w.client, w.j, H, { signature: `${rs}${vb.toString(16).padStart(2, '0')}` }, w.ctx); assert.equal(out.signature.slice(0, 130), rs); }
  const s = BigInt(`0x${sig.slice(66, 130)}`); const hi = `${sig.slice(0, 66)}${(SECP256K1_N - s).toString(16).padStart(64, '0')}${(v === 27 ? 28 : 27).toString(16)}` as Hex;
  const w = world(); await w.put(); const out = await importExternalSignature(w.client, w.j, H, { signature: hi }, w.ctx);
  assert.equal(out.signature.slice(0, 130), sig.slice(0, 130), 'the high-s form was normalised to the canonical low-s signature of the same key');
});
test('import refusals (nothing is written): wrong signer, signature over another hash or chain, altered operation, wrong lengths and v, unknown operation', async () => {
  const before = async (w: ReturnType<typeof world>) => w.s.readAll().length;
  const w = world(); await w.put(); const n = await before(w);
  await refused(importExternalSignature(w.client, w.j, H, { signature: await sign(other, H) }, w.ctx), /recovers to .*not to the expected authority/);
  const hOther = opHash(fields, 1, EP); await refused(importExternalSignature(w.client, w.j, H, { signature: await sign(ext, hOther) }, w.ctx), /not to the expected authority/);
  await refused(importExternalSignature(w.client, w.j, H, { signature: await sign(ext, H), chainId: 1 }, w.ctx), /for chain 1/);
  await refused(importExternalSignature(w.client, w.j, H, { signature: await sign(ext, H), operation: rpcForm({ ...fields, callData: '0x9999' }, '0x') }, w.ctx), /altered/);
  await refused(importExternalSignature(w.client, w.j, H, { signature: await sign(ext, H), userOpHash: hOther }, w.ctx), /names operation/);
  await refused(importExternalSignature(w.client, w.j, H, { signature: `0x${'ab'.repeat(64)}` }, w.ctx), /65 bytes/);
  await refused(importExternalSignature(w.client, w.j, H, { signature: `0x${'ab'.repeat(64)}05` }, w.ctx), /recovery byte/);
  await refused(importExternalSignature(w.client, w.j, `0x${'cd'.repeat(32)}`, { signature: await sign(ext, H) }, w.ctx), /not in this wallet's journal/);
  assert.equal(await before(w), n, 'no journal entry was written by any refused import');
  // a correct operation in the file is accepted (unchanged)
  await importExternalSignature(w.client, w.j, H, { signature: await sign(ext, H), operation: rpcForm(fields, '0x'), userOpHash: H, chainId: CH }, w.ctx);
});
test('import requires the recorded external-signing intent, an unsigned operation, an ACTIVE authority, the same nonce and an unused replacement', async () => {
  let w = world({ intent: false }); await w.put(); await refused(importExternalSignature(w.client, w.j, H, { signature: await sign(ext, H) }, w.ctx), /no external-signing intent/);
  w = world({ signed: true }); await w.put(); await refused(importExternalSignature(w.client, w.j, H, { signature: await sign(ext, H) }, w.ctx), /already has a signature/);
  w = world({ state: 2 }); await w.put(); await refused(importExternalSignature(w.client, w.j, H, { signature: await sign(ext, H) }, w.ctx), /no longer active/);
  w = world({ nonce: 6n }); await w.put(); await refused(importExternalSignature(w.client, w.j, H, { signature: await sign(ext, H) }, w.ctx), /nonce is now 6/);
  w = world({ nextState: 1 }); await w.put(); await refused(importExternalSignature(w.client, w.j, H, { signature: await sign(ext, H) }, w.ctx), /no longer in state 0/);
});
test('a journal that cannot persist the signature: SignaturePersistError carries it for an emergency copy, nothing is returned as signed', async () => {
  const w = world(); await w.put(); const real = w.s.append.bind(w.s); (w.s as { append: unknown }).append = async (t: string, ...r: never[]) => { if (t === 'op.signed') throw new Error('disk full'); return (real as (...a: unknown[]) => unknown)(t, ...r); };
  await assert.rejects(importExternalSignature(w.client, w.j, H, { signature: await sign(ext, H) }, w.ctx), (e: unknown) => e instanceof SignaturePersistError);
});
test('input parsing helpers: bare hex, JSON file form, operation round trip, split of any accepted v', () => {
  assert.deepEqual(parseSignatureInput(`  0x${'ab'.repeat(65)}\n`), { signature: `0x${'ab'.repeat(65)}` });
  assert.equal(parseSignatureInput(JSON.stringify({ signature: '0x12', chainId: 5, userOpHash: '0xab' })).chainId, 5);
  assert.throws(() => parseSignatureInput('{"nosig":1}'), ExternalSigningError); assert.throws(() => parseSignatureInput('{ nope'), ExternalSigningError);
  assert.deepEqual(fieldsFromRpcForm(rpcForm(fields, '0x')), fields);
  assert.throws(() => fieldsFromRpcForm({ ...rpcForm(fields, '0x'), extra: '0x1' }), /unexpected operation field/);
  assert.equal(splitSignature(`0x${'ab'.repeat(64)}20`).v, 1); assert.equal(splitSignature(`0x${'ab'.repeat(64)}1b`).v, 0); void toHex;
});
