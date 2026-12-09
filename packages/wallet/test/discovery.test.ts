import { test } from 'node:test';
import assert from 'node:assert/strict';
import { discoverKeys, nextKeyIndex } from '../src/discovery.ts';
import { Role } from '@bunker/core';

// fake chain: states by derived address; address = 0x..role..key
const addr = (role: number, key: number) => (`0x${role.toString(16).padStart(2, '0')}${key.toString(16).padStart(38, '0')}`) as `0x${string}`;
const mk = (states: Record<string, 0 | 1 | 2>) => ({
  getCode: async () => '0x60',
  readContract: async (a: { args: [string] }) => states[a.args[0].toLowerCase()] ?? 0,
  getLogs: async () => [],
}) as never;
const base = { account: '0x00000000000000000000000000000000000000aa', chainId: 1, family: 0, index: 0, deriveAddress: async (id: { role: number; key: number }) => addr(id.role, id.key) } as const;

test('the scan slides: after several rotations the active key is at a high index and is still found', async () => {
  const st: Record<string, 0 | 1 | 2> = {};
  for (let k = 0; k < 6; k++) st[addr(Role.rotating, k)] = 2; st[addr(Role.rotating, 6)] = 1; st[addr(Role.emergency, 0)] = 1;
  const d = await discoverKeys({ ...base, client: mk(st), gap: 2 });
  assert.equal(d.keys.find((k) => k.state === 1 && k.id.role === Role.rotating)?.id.key, 6);
  assert.equal(nextKeyIndex(d, Role.rotating, null, 0), 7);
  assert.equal(nextKeyIndex(d, Role.rotating, null), 8, 'without a journal a gap is added: state 0 is not proof of never-signed');
});
test('indices known to the caller are always checked, even beyond the contiguous scan; the scan is bounded', async () => {
  const st: Record<string, 0 | 1 | 2> = { [addr(Role.rotating, 0)]: 1, [addr(Role.rotating, 20)]: 1 };
  const without = await discoverKeys({ ...base, client: mk(st), gap: 2 });
  assert.ok(!without.keys.some((k) => k.id.key === 20), 'unknown index beyond the gap is not examined');
  const withKnown = await discoverKeys({ ...base, client: mk(st), gap: 2, knownKeyIndices: (r) => (r === Role.rotating ? [20] : []) });
  assert.equal(withKnown.keys.find((k) => k.id.key === 20)?.state, 1);
  const capped = await discoverKeys({ ...base, client: mk({}), gap: 1000, maxKeys: 5 });
  assert.equal(capped.keys.filter((k) => k.id.role === Role.rotating).length, 5);
});
test('a key that cannot be derived here is skipped and never counted as untouched', async () => {
  const st: Record<string, 0 | 1 | 2> = { [addr(Role.rotating, 0)]: 1 };
  const d = await discoverKeys({ ...base, client: mk(st), gap: 1, deriveAddress: async (id) => (id.key === 1 ? null : addr(id.role, id.key)) });
  assert.ok(d.keys.some((k) => k.id.key === 2), 'scan continued past the underivable index');
});
test('ordinary operations do not probe beyond the last known index once an active key is known; a role with no known active key is still explored', async () => {
  const st: Record<string, 0 | 1 | 2> = { [addr(Role.rotating, 0)]: 2, [addr(Role.rotating, 1)]: 2, [addr(Role.rotating, 2)]: 1 }; // 3 is the released, recorded, unused replacement
  const derived: number[] = [];
  const dd = async (id: { role: number; key: number }) => { derived.push(id.key); return addr(id.role, id.key); };
  await discoverKeys({ ...base, client: mk(st), gap: 1, roles: [Role.rotating], knownKeyIndices: () => [0, 1, 2, 3], deriveAddress: dd, probeBeyondKnown: 'if-no-active' });
  assert.deepEqual(derived, [0, 1, 2, 3], 'index 4 is not probed');
  derived.length = 0;
  await discoverKeys({ ...base, client: mk(st), gap: 1, roles: [Role.rotating], knownKeyIndices: () => [0, 1, 2, 3], deriveAddress: dd });
  assert.deepEqual(derived, [0, 1, 2, 3, 4], 'the default still probes one beyond (keys introduced elsewhere are found)');
  // stale records (another installation advanced the account): nothing known is active, so the scan continues past the recorded unused index and finds the active key
  const stale: Record<string, 0 | 1 | 2> = { [addr(Role.rotating, 0)]: 2, [addr(Role.rotating, 1)]: 0, [addr(Role.rotating, 2)]: 1 };
  const d = await discoverKeys({ ...base, client: mk(stale), gap: 1, roles: [Role.rotating], knownKeyIndices: () => [0, 1], probeBeyondKnown: 'if-no-active' });
  assert.equal(d.keys.find((k) => k.state === 1)?.id.key, 2);
});
