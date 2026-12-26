// ORACLE: recovery-core's strict `bunker-expected-addresses/1` parser against packages/verifier/src/addresslist.ts: same acceptance decisions and same entries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getAddress } from 'viem';
import { parseExpectedList } from '@bunker/verifier';
import { parseExpectedAddresses } from '../../src/index.ts';

const a = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const sample = () => ({ format: 'bunker-expected-addresses/1', scheme: "m/44'/60'/family'/9999'/chain'/index'/role'/key'", account: a(0xacc), chainId: 1337, family: 2, index: 1, origin: { tool: 't', generated: 'now' },
  entries: [0, 1].flatMap((role) => [0, 1, 2, 3].map((key) => ({ role, key, path: `m/44'/60'/2'/9999'/1337'/1'/${role}'/${key}'`, address: a(0x100 + role * 10 + key) }))) });
const decide = (f: (t: string) => unknown, t: string) => { try { return { ok: true as const, v: f(t) }; } catch { return { ok: false as const }; } };

test('the same decisions and entries as the verifier on the sample and on 4000 seeded mutations', () => {
  const text = JSON.stringify(sample()); let seed = 99; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
  let both = 0, neither = 0;
  for (let i = 0; i < 4000; i++) {
    let t = text;
    if (i > 0) for (let k = 0; k < 1 + (rnd() % 3); k++) {
      const p = rnd() % t.length; const op = rnd() % 3;
      t = op === 0 ? t.slice(0, p) + t.slice(p + 1) : op === 1 ? t.slice(0, p) + '0123456789abcdefxyz"{}[],:'[rnd() % 27]! + t.slice(p + 1) : t.slice(0, p) + t.slice(p, p + 3) + t.slice(p);
    }
    const mine = decide(parseExpectedAddresses, t), theirs = decide(parseExpectedList, t);
    if (mine.ok !== theirs.ok) {
      // the only documented difference: an address written entirely in UPPER case (FORMATS.md: a checksum is required only for MIXED case)
      assert.ok(/0x[0-9A-F]*[A-F][0-9A-F]*"/.test(t), `decision differs on: ${t.slice(0, 200)}`);
      continue;
    }
    if (mine.ok && theirs.ok) { both++; assert.deepEqual((mine.v as any).entries, (theirs.v as any).entries); assert.equal((mine.v as any).account, (theirs.v as any).account); } else neither++;
  }
  assert.ok(both >= 1 && neither > 500, `both ${both} neither ${neither}`);
});
