#!/usr/bin/env node
// VERIFY (frame 0) execution gas of the COMBINED implementation on the pinned client (EIP-8141 revision f1bcca1b, reth bogota-devnet-2) as a function of the number of
// application frames and total application calldata (the rotation frame has a fixed 68-byte argument list: no retire dimension), for the EIP-712 FrameTransaction construction. Run it against a MEASUREMENT BUILD whose limits are
// raised (BUNKER_OUT=<out dir of the build made from a copy of contracts/ with MAX_APP_FRAMES=12 and MAX_APP_DATA_BYTES=65536>; see README): the shipped limits would refuse
// the points above them. The public pool admits a VERIFY frame only up to MAX_VERIFY_GAS = 100,000, so points above that are recorded as refused.
// Fresh account per measurement (a rotation consumes its signer). Writes ../reports/verify-gas-<time>.json. Software keys only.
import { writeFileSync, mkdirSync } from 'node:fs';
import * as C from '../lib/harness.mjs';
import * as CH from '../lib/chain.mjs';
const { key, freshAccount, nativeTx, submit, app, SINK } = C;
const K = await C.deployKind('native');
await CH.pub.waitForTransactionReceipt({ hash: await CH.wallet.sendTransaction({ to: SINK, value: 1n }) });
const out = { client: await CH.rpc('web3_clientVersion', []), implementation: K.impl.address, runtimeBytes: K.runtimeBytes, rows: [] };
// [application frames, bytes per frame, kind]
const cases = [[0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0], [8, 0], [1, 1000], [1, 4000], [1, 8000], [1, 16000], [4, 1000], [4, 2000], [2, 4000], [4, 4000], [4, 8000], [0, 0, 'personal'], [4, 1000, 'personal']];
for (const [k, bytesEach, kind = 'typed'] of cases) {
  const label = `v${k}-${bytesEach}-${kind}`;
  const a = await freshAccount(K, label); const next = key(`${label}/next`).address;
  const data = '0x' + '11'.repeat(bytesEach);
  const apps = Array.from({ length: k }, () => app(SINK, 0n, data, 100_000n + BigInt(bytesEach) * 20n));
  const r = await submit(await nativeTx({ account: a, signerAcct: a.rot, next, kind, app: apps, verifyExec: 100_000n }), 8000);
  out.rows.push({ appFrames: k, bytesPerFrame: bytesEach, totalAppBytes: k * bytesEach, kind, included: r.included, error: r.error, verifyExecUsed: r.frames?.[0].exec, rotationExecUsed: r.frames?.[1].exec });
  console.log(JSON.stringify(out.rows.at(-1)));
}
mkdirSync(new URL('../reports', import.meta.url), { recursive: true });
writeFileSync(new URL(`../reports/verify-gas-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
