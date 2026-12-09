import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/journal.ts';
import { ExposureJournal } from '../src/exposure.ts';
import { asSigned } from '../src/types.ts';
import { opHash } from '../src/userop.ts';
import { sendToBundler } from '../src/submit.ts';
import { describeCall, formatReview, type Review } from '../src/prepare.ts';
import { simulateExecution } from '../src/estimate/gas.ts';
import { encodeAddKeysCall, encodeRetireKeysCall, ENTRYPOINT_V09 } from '@bunker/core';

const ACC = '0x00000000000000000000000000000000000000ac' as const;
const K1 = '0x00000000000000000000000000000000000000a1' as const;
const K2 = '0x00000000000000000000000000000000000000a2' as const;

function signedOp() {
  const fields = { sender: ACC, nonce: 0n, callData: '0x' as const, callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n };
  const signature = `0x${'11'.repeat(65)}` as const;
  const signed = asSigned(fields, signature); const h = opHash(signed, 1, ENTRYPOINT_V09);
  const j = new ExposureJournal(new MemoryStore());
  j.append('op.prepared', { userOpHash: h, sender: ACC, nonce: 0n, chainId: 1, signer: K1, next: K2, blockNumber: 1n });
  j.append('sign.intent', { userOpHash: h, signer: K1 }); j.append('op.signed', { userOpHash: h, signer: K1, signature });
  return { signed, h, j };
}

test('a fetch failure is a TRANSPORT failure (unknown whether the bundler saw the signature), an RPC error is an explicit REJECTION', async () => {
  const a = signedOp();
  const r1 = await sendToBundler({ journal: a.j, url: 'http://x', signed: a.signed, chainId: 1, fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as never });
  assert.equal(r1.ok, false); assert.equal(r1.kind, 'transport');
  const b = signedOp();
  const r2 = await sendToBundler({ journal: b.j, url: 'http://x', signed: b.signed, chainId: 1, fetchImpl: (async () => ({ json: async () => ({ error: { message: 'replacement underpriced' } }) })) as never });
  assert.equal(r2.ok, false); assert.equal(r2.kind, 'rejected');
  const rec = b.j.ledger().ops.get(b.h)!;
  assert.equal(rec.attempts[0]!.kind, 'rejected');
  assert.equal(a.j.ledger().ops.get(a.h)!.attempts[0]!.kind, 'transport');
});

test('addKeys / retireKeys provenance: derived live in this command, locally recorded (not re-derived), prepared in advance, and genuinely external are labelled differently', () => {
  const K3 = '0x00000000000000000000000000000000000000a3' as const; const K4 = '0x00000000000000000000000000000000000000a4' as const;
  const known = { "m/44'/60'/0'/9999'/1337'/0'/1'/3'": K1, "m/44'/60'/0'/9999'/1337'/0'/1'/4'": K3, "m/44'/60'/0'/9999'/1337'/0'/1'/5'": K4 } as Record<string, `0x${string}`>;
  const prov = (a: string) => ({ [K1]: 'live', [K3]: 'recorded', [K4]: 'prederived' } as Record<string, 'live' | 'recorded' | 'prederived'>)[a.toLowerCase()];
  const add = describeCall(ACC, { target: ACC, value: 0n, data: encodeAddKeysCall(ACC, [K1, K3, K4, K2]).data }, known, prov);
  const line = (a: string) => add.split('\n').find((l) => l.toLowerCase().includes(a.toLowerCase()))!;
  assert.match(line(K1), /derived live on the device in this command: role 1, normal/); assert.doesNotMatch(line(K1), /NOT|EXTERNALLY/);
  assert.match(line(K3), /locally recorded association; NOT re-derived in this command/); assert.doesNotMatch(line(K3), /EXTERNALLY/);
  assert.match(line(K4), /prepared in advance by this wallet; NOT re-derived in this command and NOT verified/);
  assert.match(line(K2), /EXTERNALLY SUPPLIED/);
  // without provenance information a known path is NEVER presented as freshly derived
  assert.doesNotMatch(describeCall(ACC, { target: ACC, value: 0n, data: encodeAddKeysCall(ACC, [K1]).data }, known), /derived live/);
  const ret = describeCall(ACC, { target: ACC, value: 0n, data: encodeRetireKeysCall(ACC, [K2]).data }, known, prov);
  assert.match(ret, /retireKeys/); assert.match(ret, /EXTERNALLY SUPPLIED/);
});

const base = (): Review => ({
  chainId: 1337, entryPoint: ENTRYPOINT_V09, sender: ACC, nonce: (2n << 64n) + 7n, lane: 2n, sequence: 7n,
  userOpHash: `0x${'ab'.repeat(32)}`, eip191Digest: `0x${'cd'.repeat(32)}`, signer: { path: 'p/1', address: K1 }, replacement: { path: 'p/2', address: K2 }, calls: [], 
  gas: { verificationGasLimit: 1n, callGasLimit: 2n, preVerificationGas: 3n, callGasBasis: 'state-override-simulation', callGasNote: '' },
  fees: { maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, baseFee: 7n }, maxPossibleFee: 10n ** 15n,
  estimatedFee: { gas: 100n, pricePerGas: 5n, fee: 500n, basis: 'x' },
  execution: { status: 'succeeds', basis: 'state-override' }, funding: { deposit: 10n ** 18n, accountBalance: 10n ** 16n, sufficient: true }, warnings: [],
});
test('review: chain, EntryPoint, sender, nonce lane and sequence, submission, three distinct hashes, estimated vs maximum fee, validation vs execution, funding destinations', () => {
  const t = formatReview(base(), { signerKind: 'software', submission: 'directly: no bundler is contacted' });
  for (const re of [/chain\s+1337/, new RegExp(`EntryPoint\\s+${ENTRYPOINT_V09}`), /sender account/, /lane 2, sequence 7/, /submission\s+directly/, /userOpHash\s+0xabab/, /signed message\s+the 32 raw bytes/, /EIP-191 digest\s+0xcdcd/, /estimated fee/, /MAXIMUM fee/, /validation\s+succeeds/, /execution\s+simulated: succeeds/, /two separate destinations/]) assert.match(t, re);
  assert.match(t, /software signer/); assert.doesNotMatch(t, /hardware device|look at the device/i);
  assert.match(formatReview(base(), { signerKind: 'ledger' }), /hardware device shows only the raw 32-byte hash/);
});
test('review: a simulated application revert is the first, prominent thing, with the consequence spelled out; no estimated fee is shown for it', () => {
  const r = base(); r.execution = { status: 'reverts', reason: 'execution reverted: boom', basis: 'state-override' }; delete r.estimatedFee;
  const t = formatReview(r, { signerKind: 'software' });
  assert.match(t.split('\n')[0]!, /APPLICATION CALL REVERTS IN SIMULATION/);
  assert.match(t, /signing key is RETIRED and the replacement ACTIVATED/); assert.match(t, /intended application action does NOT happen/);
  assert.doesNotMatch(t, /estimated fee/);
});

test('simulation classification: a revert is reported as a revert; a provider limitation is "unknown", never "reverts"', async () => {
  const mk = (err: (n: number) => Error | null) => { let n = 0; return { getCode: async () => '0x6000', call: async () => { const e = err(n++); if (e) throw e; return {}; } } as never; };
  const params = { account: ACC, callData: '0x' as const, signer: K1, next: K2 };
  assert.equal((await simulateExecution(mk(() => new Error('execution reverted: boom')), params)).status, 'reverts');
  assert.equal((await simulateExecution(mk(() => null), params)).status, 'succeeds');
  const oog = await simulateExecution(mk(() => Object.assign(new Error('Missing or invalid parameters.'), { details: 'out of gas: out of gas' })), { ...params, gas: 4000n });
  assert.equal(oog.status, 'reverts', 'running out of the explicit call gas is a failing execution');
  const lim = await simulateExecution(mk(() => new Error('state override is not supported')), params);
  assert.equal(lim.status, 'unknown');
});
