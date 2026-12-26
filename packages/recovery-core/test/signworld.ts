// Fixtures for the signer tests: a plan authenticated by a TEST key (the harness may sign; the library under test holds the key only inside the access objects it is given).
import { concat, hashMessage, hexToBigInt, hexToBytes, numberToHex, pad, toHex } from 'viem';
import { sign } from 'viem/accounts';
import type { Address, Hex } from 'viem';
import { SingleKeyAccess } from '../src/local.ts';
import { importRawKey } from '../src/rawkey.ts';
import { createSessionRef } from '../src/plan/reserve.ts';
import type { SessionRef } from '../src/plan/reserve.ts';
import type { Plan } from '../src/plan/types.ts';
import { SECP256K1_N } from '../src/signature.ts';
import { BackupLedger } from '../src/replacement/ledger.ts';
import { freshSession, K, KEYS, makeWorld, planOk } from './planworld.ts';
import type { World } from './planworld.ts';
import type { PlannerInput } from '../src/plan/planner.ts';

export interface Scenario { w: World; plan: Plan; ref: SessionRef; ledger: BackupLedger; opts: { reader: World['reader']; backups: BackupLedger } }
export async function scenario(over: Partial<PlannerInput> = {}, w: World = makeWorld()): Promise<Scenario> {
  const ref = createSessionRef(freshSession()); const ledger = new BackupLedger();
  const plan = await planOk(w, { session: ref.state, ...over });
  return { w, plan, ref, ledger, opts: { reader: w.reader, backups: ledger } };
}
export const keyAccess = (pk: Hex = KEYS.A): SingleKeyAccess => { const k = importRawKey(pk); return new SingleKeyAccess('private-key', k.privateKey); };
/** harness: a raw EIP-191 signature over the 32 hash bytes in the given wire shape */
export async function harnessSign(pk: Hex, hash: Hex, shape: 'raw' | 'zero-one' | 'high-s' | 'high-s-zero-one' = 'raw'): Promise<Hex> {
  const s = await sign({ hash: hashMessage({ raw: hexToBytes(hash) }), privateKey: pk }); const r = hexToBigInt(s.r); let sv = hexToBigInt(s.s), par = s.yParity ?? 0;
  if (shape === 'high-s' || shape === 'high-s-zero-one') { sv = SECP256K1_N - sv; par ^= 1; }
  return concat([pad(toHex(r), { size: 32 }), pad(toHex(sv), { size: 32 }), numberToHex((shape === 'zero-one' || shape === 'high-s-zero-one' ? 0 : 27) + par, { size: 1 })]);
}
export type { Address };
export { K, KEYS };
