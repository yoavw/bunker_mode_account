// The public recovery descriptor: builder output conforms to the independent strict validator (tests/recovery-portability/descriptor-validator.mjs); the validator itself rejects what FORMATS.md forbids.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { getAddress } from 'viem';
import { pathToFileURL } from 'node:url';
import { buildDescriptor, descriptorJson, authoritiesOf, DESCRIPTOR_FORMAT } from '../src/descriptor.ts';
import { deriveLedger } from '../src/exposure.ts';
import { buildEntry, headOf, type JournalEntry } from '../src/journal.ts';
import { encodeAddKeysCall } from '@bunker/core';

const { validateDescriptor } = (await import(pathToFileURL(join(import.meta.dirname, '../../../../tests/recovery-portability/descriptor-validator.mjs')).href)) as { validateDescriptor: (t: string) => { ok: boolean; errors: string[] } };
const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const ACC = A(0xac); const P = (role: number, key: number) => `m/44'/60'/0'/9999'/1337'/0'/${role}'/${key}'`;
const chain = (...items: Array<[string, unknown]>): JournalEntry[] => { const out: JournalEntry[] = []; for (const [t, d] of items) { const h = headOf(out); out.push(buildEntry(h.length, h.lastHash, t, d)); } return out; };
const BASE = { origin: { tool: 'bunker-cli', version: '0.0.1' }, chainId: 1337, genesisHash: `0x${'11'.repeat(32)}`, entryPoint: '0x433709009B8330FDa32311DF1C2AFA402eD8D009', factory: A(0xfa), account: ACC, counterfactual: { salt: `0x${'22'.repeat(32)}`, initialKeys: [A(1), A(0xee)] }, derivation: { family: 0, index: 0 } } as const;

test('a complete descriptor (derived + external authority, hints) conforms to the strict validator; an external authority carries no derivation metadata', () => {
  const j = descriptorJson({ ...BASE, createdAt: new Date(), implementation: { address: A(0x1c), codeHash: `0x${'33'.repeat(32)}` }, authorities: [{ address: A(1), kind: 'derived', role: 'rotating', path: P(1, 0) }, { address: A(0xee), kind: 'external', label: 'cold storage' }], hints: { highWater: { rotating: 0 }, observedAtBlock: 12, complete: false } });
  const r = validateDescriptor(j); assert.deepEqual(r.errors, []); const d = JSON.parse(j);
  assert.equal(d.format, DESCRIPTOR_FORMAT); assert.deepEqual(Object.keys(d.authorities[1]).sort(), ['address', 'kind', 'label']); assert.equal(d.derivation.spec, 2); assert.equal(d.hints.complete, false);
  assert.ok(!/private|mnemonic|xpub|signature|keystore|chainCode/i.test(j));
});
test('minimal descriptor: only account and chain id', () => { assert.deepEqual(validateDescriptor(descriptorJson({ origin: { tool: 't', version: '1' }, chainId: 1, account: ACC })).errors, []); });
test('the builder refuses what the format forbids (limits, duplicates, bad paths)', () => {
  assert.throws(() => buildDescriptor({ ...BASE, authorities: Array.from({ length: 257 }, (_, i) => ({ address: A(i + 1), kind: 'external' as const })) }), /too many authorities/);
  assert.throws(() => buildDescriptor({ ...BASE, counterfactual: { salt: `0x${'22'.repeat(32)}`, initialKeys: Array.from({ length: 33 }, (_, i) => A(i + 1)) } }), /too many initial keys/);
  assert.throws(() => buildDescriptor({ ...BASE, authorities: [{ address: A(1), kind: 'external' }, { address: A(1), kind: 'external' }] }), /duplicate/);
  assert.throws(() => buildDescriptor({ ...BASE, authorities: [{ address: A(1), kind: 'derived', role: 'rotating', path: 'm/1' }] }), /path/);
  assert.throws(() => buildDescriptor({ ...BASE, origin: { tool: 'x'.repeat(65), version: '1' } }), /origin.tool/);
});
test('the strict validator rejects: unknown top-level fields, bad checksum, secrets, external with derivation data, limits, wrong format, missing account', () => {
  const ok = JSON.parse(descriptorJson({ ...BASE }));
  const bad = (m: (d: Record<string, any>) => void, re: RegExp) => { const d = structuredClone(ok); m(d); const r = validateDescriptor(JSON.stringify(d)); assert.ok(!r.ok && r.errors.some((e) => re.test(e)), `${re}: ${r.errors.join('|')}`); };
  bad((d) => { d.surprise = 1; }, /unknown top-level/); bad((d) => { delete d.account; }, /REQUIRED/); bad((d) => { d.format = 'x'; }, /format/);
  bad((d) => { d.account = '0xAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCd'; }, /checksum/); bad((d) => { d.chain.chainId = 0; }, /chainId/);
  bad((d) => { d.authorities = [{ address: A(2), kind: 'external', path: P(0, 0) }]; }, /unknown field "path"/); bad((d) => { d.authorities = [{ address: A(2), kind: 'external', derivation: {} }]; }, /unknown field/);
  bad((d) => { d.privateKey = `0x${'ab'.repeat(32)}`; }, /unknown top-level|secret-looking/); bad((d) => { d.extensions = { privateKey: `0x${'ab'.repeat(32)}` }; }, /secret-looking|unexplained 32-byte/);
  bad((d) => { d.extensions = { note: 'legal winner thank year wave sausage worth useful legal winner thank yellow' }; }, /mnemonic-like/); bad((d) => { d.extensions = { k: 'xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8' }; }, /extended key/);
  bad((d) => { d.extensions = { big: 'x'.repeat(2000) }; }, /1024|16 KiB/); bad((d) => { d.counterfactual.initialKeys = Array.from({ length: 33 }, (_, i) => A(i + 1)); }, /at most 32/);
  bad((d) => { d.extensions = { a: { b: { c: { d: { e: { f: 1 } } } } } }; }, /nesting/); bad((d) => { d.derivation = { spec: 1, family: 0, index: 0 }; }, /spec must be 2/);
  assert.equal(validateDescriptor('{').ok, false); assert.equal(validateDescriptor('x'.repeat(300_000)).ok, false);
});
test('authoritiesOf: derived keys listed only when involved (initial, journal, addKeys target, or known on chain), external ones without a path, high-water marks as hints', () => {
  const calls = [{ target: ACC, value: 0n, data: encodeAddKeysCall(ACC, [A(7)]).data }];
  const l = deriveLedger(chain(['op.prepared', { userOpHash: `0x${'ab'.repeat(32)}`, sender: ACC, nonce: 0n, chainId: 1337, signer: A(1), next: A(2), calls, fields: {}, entryPoint: BASE.entryPoint }], ['journal.format', { v: 2 }], ['authority.registered', { address: A(0xee), origin: 'external', label: 'ext' }]));
  const recorded = { [P(1, 0)]: A(1), [P(1, 1)]: A(2), [P(1, 6)]: A(7), [P(0, 0)]: A(9), [P(1, 9)]: A(0x77) }; // A(9) emergency(0): derived but never authorised; A(0x77): only derived once
  const a = authoritiesOf({ recorded, ledger: l, initialKeys: [A(1), A(0xee)] });
  assert.deepEqual(a.authorities.map((x) => x.address), [A(1), A(2), A(7), A(0xee)].map((x) => x));
  assert.deepEqual(a.authorities.find((x) => x.address === A(0xee)), { address: A(0xee), kind: 'external', label: 'ext' });
  assert.deepEqual(a.highWater, { rotating: 6, emergency: -1 });
  const withStates = authoritiesOf({ recorded, ledger: l, initialKeys: [A(1)], states: { [A(9).toLowerCase()]: 1, [A(7).toLowerCase()]: 0, [A(0x77).toLowerCase()]: 0, [A(1).toLowerCase()]: 2 } });
  assert.ok(withStates.authorities.some((x) => x.address === A(9) && x.kind === 'derived' && x.role === 'emergency'), 'known active on chain: listed'); 
});
