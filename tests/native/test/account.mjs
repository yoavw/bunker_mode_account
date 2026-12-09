#!/usr/bin/env node
// Native-client tests of the REAL accounts (EIP-8141 revision f1bcca1b, reth bogota-devnet-2): the COMBINED implementation (ERC-4337 + EIP-8141) and the MINIMAL
// ERC-4337-only implementation on the same EIP-8141-enabled client. Software dev keys only.
// What this establishes is limited to what is asserted here on this client: it is not a claim about other clients or revisions.
import { writeFileSync, mkdirSync } from 'node:fs';
import { keccak256, toHex, encodeFunctionData, parseAbi } from 'viem';
import * as C from '../lib/harness.mjs';
import { signUserOpHash, getUserOpHash, ENTRYPOINT_V09 } from '@bunker/core';
import { verificationGasBound, SCHEDULE_EIP8037 } from '@bunker/core';
import { encodeRetireKeysCall } from '@bunker/core';
import { nativeVerificationGasBound, ROTATE_EXEC_BOUND, ROTATE_STATE_BOUND, ROTATE_NATIVE_SELECTOR, VERIFY_NATIVE_SELECTOR, MAX_APP_FRAMES, MAX_APP_DATA_BYTES } from '@bunker/core/native';
const { key, KEY, freshAccount, nativeTx, submit, app, retireFrame, addKeysFrame, refused, userOp, handleOps, simulateHandleOps, deposit, SINK, accAbi, reverterAbi, implOf, rotData } = C;
const rpc = (await import('../lib/chain.mjs'));
const EP = ENTRYPOINT_V09;
const out = { env: {}, results: [] };
const log = (id, title, rec) => { out.results.push({ id, title, ...rec }); if (rec.verdict === 'FAIL') console.log(JSON.stringify(rec, (k, v) => (typeof v === 'bigint' ? v.toString() : v)).slice(0, 2500));
  console.log(`${(rec.verdict ?? 'OBS').padEnd(5)} ${id} ${title}${rec.note ? '  :: ' + String(rec.note).slice(0, 170) : ''}`); };

// ---------------------------------------------------------------- deploy the real contracts: combined (native) and minimal
const K = await C.deployKind('native');
const M = await C.deployKind('minimal');
const reverter = await C.deploy(rpc.art('TestAccounts.sol', 'Reverter').bytecode.object);
const asRaw = async (to, data, from) => { try { await rpc.rpc('eth_call', [{ to, data, ...(from ? { from } : {}) }, 'latest']); return { ok: true }; } catch (e) { const d = e.data ?? ''; return { ok: false, data: d === '0x' ? '' : d, message: e.message }; } };
out.env = { client: await rpc.rpc('web3_clientVersion', []), combined: { implementation: K.impl.address, factory: K.factory.address, runtimeBytes: K.runtimeBytes, deployGasUsed: { implementation: K.impl.gasUsed.toString(), factory: K.factory.gasUsed.toString() } }, minimal: { implementation: M.impl.address, factory: M.factory.address, runtimeBytes: M.runtimeBytes, deployGasUsed: { implementation: M.impl.gasUsed.toString(), factory: M.factory.gasUsed.toString() } } };
console.log('env', JSON.stringify(out.env));
// the application target must EXIST: a value transfer to a new account costs 120 x 1530 = 183,600 state gas (a frame without that budget halts) [EIP-8037 on this client]
await rpc.pub.waitForTransactionReceipt({ hash: await rpc.wallet.sendTransaction({ to: SINK, value: 1n }) });
const fresh = (label) => freshAccount(K, label);
const C_ = rpc; // chain helpers
const boom = encodeFunctionData({ abi: reverterAbi, functionName: 'boom' });
const verified = (r) => r.included && r.frames.every((f) => f.status === 1);

// ---------------------------------------------------------------- N1: rotation, then application success
{
  const a = await fresh('n1'); const next = key('n1/next').address;
  const r = await submit(await nativeTx({ account: a, signerAcct: a.rot, next, app: [app(SINK, 1n)] }));
  const st = [await KEY(a.address, a.rot.address), await KEY(a.address, next), await KEY(a.address, a.emg.address)];
  log('N1', 'native rotation (VERIFY, SENDER rotate, SENDER app): accepted by the node pool, included, rotation applied, application executed', { accepted: r.accepted, included: r.included, error: r.error, frames: r.frames, payer: r.receipt?.payer, keyStates: st, verdict: r.included && r.frames.every((f) => f.status === 1) && st[0] === 2 && st[1] === 1 && st[2] === 1 && r.receipt.payer.toLowerCase() === a.address.toLowerCase() ? 'PASS' : 'FAIL' });
  out.measured = { verifyExec: r.frames?.[0].exec, rotationExec: r.frames?.[1].exec, rotationState: r.frames?.[1].state };
}

// ---------------------------------------------------------------- N2/N3/N4: rotation persists when application execution fails
{
  const a = await fresh('n2'); const next = key('n2/next').address;
  const r = await submit(await nativeTx({ account: a, signerAcct: a.rot, next, app: [app(reverter.address, 0n, boom)] }));
  const st = [await KEY(a.address, a.rot.address), await KEY(a.address, next)];
  log('N2', 'application frame REVERTS: rotation persisted, transaction included and paid', { error: r.error, frames: r.frames, keyStates: st, verdict: r.included && r.frames[1].status === 1 && r.frames[2].status === 0 && st[0] === 2 && st[1] === 1 ? 'PASS' : 'FAIL' });
  const b = await fresh('n3'); const nextB = key('n3/next').address;
  const burn = '0x' + 'ff'.repeat(4); // calldata to a contract that burns gas: use the account's own execute? simpler: call an unfunded precompile-like address with tiny gas limit and value that cannot be paid
  const r2 = await submit(await nativeTx({ account: b, signerAcct: b.rot, next: nextB, app: [app(SINK, 10n ** 30n, '0x', 30_000n)] })); // value above the balance: the frame fails
  const st2 = [await KEY(b.address, b.rot.address), await KEY(b.address, nextB)];
  log('N3', 'application frame FAILS (cannot pay its value): rotation persisted', { error: r2.error, frames: r2.frames, keyStates: st2, verdict: r2.included && r2.frames[1].status === 1 && r2.frames[2].status === 0 && st2[0] === 2 && st2[1] === 1 ? 'PASS' : 'FAIL' });
  const c = await fresh('n4'); const nextC = key('n4/next').address;
  const r3 = await submit(await nativeTx({ account: c, signerAcct: c.rot, next: nextC, app: [app(SINK, 1n, '0x', 100_000n, 4), app(reverter.address, 0n, boom, 100_000n, 0)] }));
  const st3 = [await KEY(c.address, c.rot.address), await KEY(c.address, nextC)];
  log('N4', 'atomic batch of two application frames, the second reverts: the batch is unrolled, the ROTATION (frame 1, outside the batch) persists', { error: r3.error, frames: r3.frames, keyStates: st3, verdict: r3.included && r3.frames[1].status === 1 && r3.frames[3].status === 0 && st3[0] === 2 && st3[1] === 1 ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------- N5: recovery: the rotation frame is the same for every recovery; retirement of n never-used keys is a separate application frame (execution + state gas measured)
{
  const rows = [];
  for (const n of [1, 4, 16]) {
    const a = await fresh(`n5-${n}`); const next = key(`n5-${n}/next`).address;
    const retire = Array.from({ length: n }, (_, i) => key(`n5-${n}/r${i}`).address);
    const r = await submit(await nativeTx({ account: a, signerAcct: a.emg, next, retire, app: [app(SINK, 1n)] }), 20_000);
    const st = await Promise.all([a.emg.address, next, ...retire].map((k) => KEY(a.address, k)));
    rows.push({ retired: n, error: r.error, frames: r.frames, keyStates: st.join(), ok: r.included && r.frames.every((f) => f.status === 1) && st[0] === 2 && st[1] === 1 && st.slice(2).every((x) => x === 2) && r.frames[1].state === Number(ROTATE_STATE_BOUND) && r.frames[1].exec < Number(ROTATE_EXEC_BOUND) && r.frames[2].state === n * 97_920 });
  }
  log('N5', 'recovery: rotation frame (exec/state independent of the list) + dedicated retirement frame (state gas = n x 97,920); the requested keys reach state 2', { bounds: { rotationExec: ROTATE_EXEC_BOUND.toString(), rotationState: ROTATE_STATE_BOUND.toString() }, rows, verdict: rows.every((x) => x.ok) ? 'PASS' : 'FAIL' });
  out.measured.recovery = rows.map((x) => ({ retired: x.retired, rotation: x.frames?.[1], retirement: x.frames?.[2] }));
}

// ---------------------------------------------------------------- N12: retirement inside a FAILING atomic batch is rolled back; the mandatory rotation persists; the retry with the replacement signer (dedicated frame) retires
{
  const a = await fresh('n12'); const next = key('n12/next').address, next2 = key('n12/next2').address;
  const victims = [0, 1].map((i) => key(`n12/v${i}`).address);
  const first = await submit(await nativeTx({ account: a, signerAcct: a.emg, next, app: [retireFrame(a, victims, { flags: 4 }), app(reverter.address, 0n, boom, 100_000n, 0)] }), 20_000);
  const st1 = await Promise.all([a.emg.address, next, ...victims].map((k) => KEY(a.address, k)));
  const retry = await submit(await nativeTx({ account: a, signerAcct: key('n12/next'), next: next2, retire: victims }), 20_000);
  const st2 = await Promise.all([next, next2, ...victims].map((k) => KEY(a.address, k)));
  log('N12', 'native recovery whose retirement frame is rolled back by a failing atomic batch: rotation persists, retirement did not happen; retry by the replacement signer retires the keys (state 2 verified)', { first: { error: first.error, frames: first.frames }, keyStatesAfterFirst: st1.join(), retry: { error: retry.error, frames: retry.frames }, keyStatesAfterRetry: st2.join(), verdict: first.included && first.frames[1].status === 1 && first.frames[3].status === 0 && st1.join() === '2,1,0,0' && retry.included && retry.frames.every((f) => f.status === 1) && st2.join() === '2,1,2,2' ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------- N13: `addKeys` is an ordinary application frame (no native-specific logic): authorises unused keys (0 -> 1); inside a failing atomic batch it is rolled back while the mandatory rotation persists; a retired key cannot be re-added
{
  const a = await fresh('n13'); const next = key('n13/next').address, next2 = key('n13/next2').address, next3 = key('n13/next3').address;
  const added = [0, 1].map((i) => key(`n13/add${i}`).address);
  const ok = await submit(await nativeTx({ account: a, signerAcct: a.rot, next, app: [addKeysFrame(a, added), app(SINK, 1n)] }), 20_000);
  const st1 = await Promise.all([a.rot.address, next, ...added].map((k) => KEY(a.address, k)));
  const late = [key('n13/late0').address];
  const failed = await submit(await nativeTx({ account: a, signerAcct: key('n13/next'), next: next2, app: [addKeysFrame(a, late, { flags: 4 }), app(reverter.address, 0n, boom, 100_000n, 0)] }), 20_000);
  const st2 = await Promise.all([next, next2, ...late].map((k) => KEY(a.address, k)));
  const readd = await submit(await nativeTx({ account: a, signerAcct: key('n13/next2'), next: next3, app: [addKeysFrame(a, [a.rot.address])] }), 20_000); // a.rot is retired (state 2): the frame reverts, nothing changes but the mandatory rotation
  const st3 = await Promise.all([next2, next3, a.rot.address].map((k) => KEY(a.address, k)));
  log('N13', 'addKeys through an ordinary application frame: unused keys become active; rolled back by a failing atomic batch while the rotation persists; re-adding a retired key reverts and the key stays retired', { ok: { error: ok.error, frames: ok.frames }, keyStatesAfterAdd: st1.join(), failedBatch: { error: failed.error, frames: failed.frames }, keyStatesAfterFailedBatch: st2.join(), readd: { error: readd.error, frames: readd.frames }, keyStatesAfterReadd: st3.join(), verdict: ok.included && ok.frames.every((f) => f.status === 1) && st1.join() === '2,1,1,1' && failed.included && st2.join() === '2,1,0' && readd.included && readd.frames[2]?.status === 0 && st3.join() === '2,1,2' ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------- N6: rotation frame state budget: exact bound accepted, one below refused by the account (VERIFY), nothing paid
{
  const a = await fresh('n6'); const next = key('n6/next').address;
  const short = await submit(await nativeTx({ account: a, signerAcct: a.rot, next, rotState: ROTATE_STATE_BOUND - 1n }));
  const exact = await submit(await nativeTx({ account: a, signerAcct: a.rot, next, rotState: ROTATE_STATE_BOUND, app: [app(SINK, 1n)] }));
  log('N6', 'rotation frame with state gas one below the bound is refused (never reaches inclusion); exactly the bound works', { short: { accepted: short.accepted, included: short.included, error: short.error }, exact: { included: exact.included, frames: exact.frames }, verdict: refused(short) && exact.included && exact.frames.every((f) => f.status === 1) ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------- N7: tamper after signing: each change invalidates authentication (refused, nothing paid)
{
  const a = await fresh('n7'); const next = key('n7/next').address;
  const cases = [
    ['application value', (t) => { t.frames[2].value = 2n; }], ['application target', (t) => { t.frames[2].target = '0x000000000000000000000000000000000000baad'; }],
    ['application calldata', (t) => { t.frames[2].data = '0x01'; }], ['application gas limit', (t) => { t.frames[2].execGasLimit += 1n; }],
    ['application flags', (t) => { t.frames[2].flags = 4; t.frames.push({ ...t.frames[2], flags: 0 }); }], ['max fee', (t) => { t.maxFee += 1n; }],
    ['rotation exec gas limit', (t) => { t.frames[1].execGasLimit += 1n; }], ['rotation state gas limit', (t) => { t.frames[1].stateGasLimit += 1n; }],
    ['frame order', (t) => { [t.frames[1], t.frames[2]] = [t.frames[2], t.frames[1]]; }], ['frame count (extra frame)', (t) => { t.frames.push({ ...t.frames[2] }); }],
  ];
  const rows = [];
  for (const [name, fn] of cases) { const r = await submit(await nativeTx({ account: a, signerAcct: a.rot, next, app: [app(SINK, 1n)], mutate: fn }), 3000); rows.push({ name, included: r.included, error: r.error }); }
  const st = [await KEY(a.address, a.rot.address), await KEY(a.address, next)];
  log('N7', 'tamper after signing: every changed committed field/order/count is refused; keys unchanged', { rows, keyStates: st, verdict: rows.every((x) => !x.included) && st[0] === 1 && st[1] === 0 ? 'PASS' : 'FAIL' });
  // null vs explicit target for frame 0: the same authenticated transaction
  const eq = await submit(await nativeTx({ account: a, signerAcct: a.rot, next, app: [app(SINK, 1n)], nullTarget0: false }));
  log('N7b', 'null and explicit sender target for the VERIFY frame are the same authenticated transaction (intended equivalence)', { included: eq.included, frames: eq.frames, error: eq.error, verdict: eq.included && eq.frames.every((f) => f.status === 1) ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------- N8: unsupported layouts and unauthorised keys are refused
{
  const a = await fresh('n8'); const next = key('n8/next').address;
  const rows = [];
  const tryTx = async (name, opts) => { const r = await submit(await nativeTx({ account: a, signerAcct: a.rot, next, app: [app(SINK, 1n)], ...opts }), 3000); rows.push({ name, included: r.included, error: r.error }); };
  await tryTx('signed by an unknown key', { signWith: key('n8/stranger') });
  await tryTx('rotation frame carries the atomic-batch flag', { rotFlags: 4 });
  await tryTx('VERIFY frame has a state gas limit... (layout)', { mutate: (t) => { t.frames[0].stateGasLimit = 1n; } });
  await tryTx('a deploy-style DEFAULT frame before VERIFY', { mutate: (t) => { t.frames.unshift({ mode: 0, flags: 0, target: SINK, execGasLimit: 50_000n, stateGasLimit: 0n, value: 0n, data: '0x' }); } });
  await tryTx('VERIFY with approval scope 2 (sponsored layout)', { mutate: (t) => { t.frames[0].flags = 2; } });
  await tryTx('rotation frame with value', { mutate: (t) => { t.frames[1].value = 1n; } });
  await tryTx(`${MAX_APP_FRAMES + 1} application frames (one above the maximum of ${MAX_APP_FRAMES})`, { app: Array.from({ length: MAX_APP_FRAMES + 1 }, () => app(SINK, 1n, '0x', 30_000n)) });
  await tryTx(`application data ${MAX_APP_DATA_BYTES + 1} bytes (one above the maximum)`, { app: [app(SINK, 1n, '0x' + '11'.repeat(MAX_APP_DATA_BYTES + 1), 300_000n)] });
  await tryTx('ten application frames (above the maximum)', { app: Array.from({ length: 10 }, () => app(SINK, 1n, '0x', 30_000n)) });
  log('N8', 'unsupported layouts/fields and an unknown signer are refused', { rows, verdict: rows.every((x) => !x.included) ? 'PASS' : 'FAIL' });
}

const nativeAbi = parseAbi(['function rotateNativeV1(address,address)', 'function verifyNativeV1(bytes)']);
// ---------------------------------------------------------------- N9: unauthorised invocation of the native entry points
{
  const a = await fresh('n9'); const next = key('n9/next').address;
  // (a) ordinary transaction calling rotateNativeV1 (msg.sender is not the account)
  let ordinary = 'did not revert';
  try { await C_.pub.call({ account: C_.funder.address, to: a.address, data: encodeFunctionData({ abi: nativeAbi, functionName: 'rotateNativeV1', args: [a.rot.address, next] }) }); } catch { ordinary = 'reverted'; }
  // (b) eth_call FROM the account itself (msg.sender and tx.origin are the account, but no frame transaction exists): introspection halts
  let self = 'did not revert';
  try { await C_.pub.call({ account: a.address, to: a.address, data: encodeFunctionData({ abi: nativeAbi, functionName: 'rotateNativeV1', args: [a.rot.address, next] }) }); } catch { self = 'reverted'; }
  // (c) verifyNativeV1 from the frame entry point address outside a frame transaction
  let fromEntry = 'did not revert';
  try { await C_.pub.call({ account: '0x00000000000000000000000000000000000000aa', to: a.address, data: encodeFunctionData({ abi: nativeAbi, functionName: 'verifyNativeV1', args: ['0x' + '00'.repeat(65)] }) }); } catch { fromEntry = 'reverted'; }
  // (d) inside a REAL frame transaction: an application frame (index 2) calls rotateNativeV1 directly (as the account): wrong frame index
  const boomRot = rotData(a.rot.address, key('n9/other').address);
  const r = await submit(await nativeTx({ account: a, signerAcct: a.rot, next, app: [app(a.address, 0n, boomRot, 300_000n, 0, 100_000n)] }));
  const st = [await KEY(a.address, a.rot.address), await KEY(a.address, next), await KEY(a.address, key('n9/other').address)];
  log('N9', 'unauthorised invocation: (a) ordinary call, (b) from the account without a frame tx, (c) verify from 0xaa without a frame tx, (d) a rotation call from application frame 2', { ordinary, self, fromEntry, frames: r.frames, keyStates: st, verdict: ordinary === 'reverted' && self === 'reverted' && fromEntry === 'reverted' && r.included && r.frames[1].status === 1 && r.frames[2].status === 0 && st[2] === 0 ? 'PASS' : 'FAIL' });
}

// N3b: application frame runs out of gas (limit far below what the call needs): rotation persists
{
  const a = await fresh('n3b'); const next = key('n3b/next').address;
  const r = await submit(await nativeTx({ account: a, signerAcct: a.rot, next, app: [app(reverter.address, 0n, boom, 2_700n)] }));
  const st = [await KEY(a.address, a.rot.address), await KEY(a.address, next)];
  log('N3b', 'application frame RUNS OUT OF GAS: rotation persisted, transaction included', { error: r.error, frames: r.frames, keyStates: st, verdict: r.included && r.frames[1].status === 1 && r.frames[2].status === 0 && r.frames[2].exec >= 2_000 && st[0] === 2 && st[1] === 1 ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------- N10/N11: ERC-4337 (combined implementation) on the EIP-8141 client, and alternation with native on ONE account
// conservative verificationGasLimit defaults of the shared library (packages/core gas.ts); the implementation is part of the key
const vgl = (_unused, implementation = 'native') => (implementation === 'native' ? nativeVerificationGasBound({ schedule: SCHEDULE_EIP8037 }) : verificationGasBound({ implementation, schedule: SCHEDULE_EIP8037 }));
{
  const a = await fresh('n10');
  await deposit(a.address);
  const k1 = key('n10/k1'), k2 = key('n10/k2'), k3 = key('n10/k3'), k4 = key('n10/k4');
  const r1 = await handleOps(await userOp(a, a.rot, k1.address, { verificationGas: vgl(0) }));
  const s1 = [await KEY(a.address, a.rot.address), await KEY(a.address, k1.address)];
  log('N10', 'ERC-4337 (direct handleOps, rotation parameters in callData, verificationGasLimit from the EIP-8037-schedule conservative bound) works on the EIP-8141 client with the COMBINED implementation', { status: r1.status, keyStates: s1, verdict: r1.status === 'success' && s1[0] === 2 && s1[1] === 1 ? 'PASS' : 'FAIL' });
  const rn = await submit(await nativeTx({ account: a, signerAcct: k1, next: k2.address, app: [app(SINK, 1n)] }));
  const r2 = await handleOps(await userOp(a, k2, k3.address, { verificationGas: vgl(0), kind: 'personal' }));
  const rn2 = await submit(await nativeTx({ account: a, signerAcct: k3, next: k4.address, kind: 'personal', app: [app(SINK, 1n)] }));
  const s = await Promise.all([a.rot.address, k1.address, k2.address, k3.address, k4.address, a.emg.address].map((k) => KEY(a.address, k)));
  log('N11', 'alternating ERC-4337 and native rotations on ONE account without changing implementation or key storage: 4337 typed, native typed, 4337 personal_sign, native personal_sign', { native1: { included: rn.included, frames: rn.frames, error: rn.error }, native2: { included: rn2.included, frames: rn2.frames, error: rn2.error }, handleOps2: r2.status, keyStates: s, verdict: rn.included && r2.status === 'success' && rn2.included && s.join() === '2,2,2,2,1,1' ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------- S1: both native signature types, and the unsupported ones
{
  const a = await fresh('s1'); const rows = [];
  let cur = a.rot; const nexts = ['s1/k1', 's1/k2', 's1/k3'].map(key);
  const rt = await submit(await nativeTx({ account: a, signerAcct: cur, next: nexts[0].address, kind: 'typed', app: [app(SINK, 1n)] })); rows.push({ kind: 'typed (v 27/28)', included: rt.included, frames: rt.frames });
  const rp = await submit(await nativeTx({ account: a, signerAcct: nexts[0], next: nexts[1].address, kind: 'personal', app: [app(SINK, 1n)] })); rows.push({ kind: 'personal_sign (v 31/32)', included: rp.included, frames: rp.frames });
  // negatives: a typed signature relabelled personal (v+4), and unsupported v values, never accepted
  const x = await nativeTx({ account: a, signerAcct: nexts[1], next: nexts[2].address, kind: 'typed', app: [app(SINK, 1n)] });
  const flip = (sig, v) => sig.slice(0, -2) + v.toString(16).padStart(2, '0');
  const neg = [];
  for (const v of [0, 1, 29, 30, 33, 35]) {
    const t = await nativeTx({ account: a, signerAcct: nexts[1], next: nexts[2].address, kind: 'typed', app: [app(SINK, 1n)], mutate: (tx) => { tx.frames[0] = { ...tx.frames[0], data: C.verifyData(flip(x.sig, v)) }; } });
    const r = await submit(t, 2500); neg.push({ v, included: r.included });
  }
  const relabel = parseInt(x.sig.slice(-2), 16) + 4;
  const r = await submit(await nativeTx({ account: a, signerAcct: nexts[1], next: nexts[2].address, kind: 'typed', app: [app(SINK, 1n)], mutate: (tx) => { tx.frames[0] = { ...tx.frames[0], data: C.verifyData(flip(x.sig, relabel)) }; } }), 2500); neg.push({ v: `typed relabelled ${relabel}`, included: r.included });
  const st = [await KEY(a.address, nexts[1].address), await KEY(a.address, nexts[2].address)];
  log('S1', 'native signature types: typed (27/28) and personal_sign (31/32) both included; unsupported v and relabelled signatures refused', { rows, negatives: neg, keyStates: st, verdict: rows.every((q) => q.included && q.frames.every((f) => f.status === 1)) && neg.every((q) => !q.included) && st[0] === 1 && st[1] === 0 ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------- D1: domain separation between ERC-4337 and native authentication
{
  const a = await fresh('d1'); await deposit(a.address);
  const next = key('d1/next').address;
  // (a) a valid ERC-4337 signature of an operation of this account cannot authenticate a frame transaction
  const op = await userOp(a, a.rot, next, { verificationGas: vgl(0) });
  const t4337 = await nativeTx({ account: a, signerAcct: a.rot, next, app: [app(SINK, 1n)], signDigest: op.hash });
  const ra = await submit(t4337, 3000);
  // (b) the native signature (of this very account and key) cannot authenticate an ERC-4337 operation
  const native = await nativeTx({ account: a, signerAcct: a.rot, next, app: [app(SINK, 1n)] });
  const op2 = await userOp(a, a.rot, next, { verificationGas: vgl(0) });
  const sim = await simulateHandleOps({ ...op2, signature: native.sig });
  const st = [await KEY(a.address, a.rot.address), await KEY(a.address, next)];
  log('D1', 'domain separation: a 4337 signature does not authenticate a frame transaction; a native signature does not authenticate a UserOperation', { nativeWithErc4337Signature: { included: ra.included, error: ra.error }, erc4337WithNativeSignature: sim, keyStates: st, verdict: !ra.included && !sim.ok && /AA24|signature/i.test(sim.error ?? '') && st[0] === 1 && st[1] === 0 ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------- M1: the MINIMAL implementation on the EIP-8141-enabled client (4337 only, no native code)
{
  const a = await freshAccount(M, 'm1'); await deposit(a.address);
  const k1 = key('m1/k1'), k2 = key('m1/k2');
  const r1 = await handleOps(await userOp(a, a.rot, k1.address, { verificationGas: vgl(0, 'minimal') }));
  const r2 = await handleOps(await userOp(a, k1, k2.address, { verificationGas: vgl(0, 'minimal'), kind: 'personal' }));
  const st = [await KEY(a.address, a.rot.address), await KEY(a.address, k1.address), await KEY(a.address, k2.address)];
  // no native entry points: both selectors revert with EMPTY revert data (no function, no fallback), from the entry point address and from the account
  const v = await asRaw(a.address, encodeFunctionData({ abi: parseAbi(['function verifyNativeV1(bytes)']), functionName: 'verifyNativeV1', args: ['0x'] }), '0x00000000000000000000000000000000000000aa');
  const ro = await asRaw(a.address, rotData(a.rot.address, k1.address), a.address);
  const dom = await asRaw(a.address, encodeFunctionData({ abi: accAbi, functionName: 'eip712Domain' }));
  const code = await rpc.pub.getCode({ address: M.impl.address });
  const hasSel = (sel) => code.includes(sel.slice(2));
  // a frame transaction for the minimal account is refused: its VERIFY frame has nothing to call
  const t = await submit(await nativeTx({ account: a, signerAcct: k2, next: key('m1/k3').address, app: [app(SINK, 1n)] }), 3000);
  log('M1', 'MINIMAL implementation on the EIP-8141 client: ERC-4337 works (typed, personal_sign); no native entry points exist (empty revert data, selectors absent from the runtime code); a frame transaction is refused', { handleOps: [r1.status, r2.status], keyStates: st, verifyRevert: v, rotateRevert: ro, eip712DomainRevert: dom, selectorInCode: { verifyNativeV1: hasSel(VERIFY_NATIVE_SELECTOR), rotateNativeV1: hasSel(ROTATE_NATIVE_SELECTOR) }, frameTx: { included: t.included, error: t.error }, verdict: r1.status === 'success' && r2.status === 'success' && st.join() === '2,2,1' && !v.ok && (v.data ?? '') === '' && !ro.ok && (ro.data ?? '') === '' && !dom.ok && !hasSel(VERIFY_NATIVE_SELECTOR) && !hasSel(ROTATE_NATIVE_SELECTOR) && !t.included ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------- U1: upgrade minimal -> combined -> minimal on the real client; state preserved; native works after the upgrade
{
  const a = await freshAccount(M, 'u1'); await deposit(a.address);
  const [k1, k2, k3, k4, k5] = ['k1', 'k2', 'k3', 'k4', 'k5'].map((n) => key(`u1/${n}`));
  const H = keccak256(toHex('u1-registered-hash'));
  const addHash = encodeFunctionData({ abi: accAbi, functionName: 'addSignedHash', args: [H] });
  const upTo = (impl) => encodeFunctionData({ abi: accAbi, functionName: 'upgradeToAndCall', args: [impl, '0x'] });
  const rows = {};
  const nativeSel = async () => (await asRaw(a.address, encodeFunctionData({ abi: parseAbi(['function verifyNativeV1(bytes)']), functionName: 'verifyNativeV1', args: ['0x'] }), '0x00000000000000000000000000000000000000aa'));
  // 1) minimal: rotate rot->k1 and register an ERC-1271 hash in the same operation
  rows.s1 = (await handleOps(await userOp(a, a.rot, k1.address, { verificationGas: vgl(0), calls: [{ target: a.address, value: 0n, data: addHash }, encodeRetireKeysCall(a.address, [key('u1/never').address])] }))).status;
  rows.implMinimal = (await implOf(a.address)).toLowerCase() === M.impl.address.toLowerCase(); rows.nativeAbsent1 = (await nativeSel()).data === '';
  // 2) 4337 op on the minimal implementation upgrades to the combined implementation
  rows.s2 = (await handleOps(await userOp(a, k1, k2.address, { verificationGas: vgl(0), calls: [{ target: a.address, value: 0n, data: upTo(K.impl.address) }] }))).status;
  rows.implCombined = (await implOf(a.address)).toLowerCase() === K.impl.address.toLowerCase(); rows.nativePresent = (await nativeSel()).data?.startsWith('0x') && (await nativeSel()).data !== '';
  // 3) a REAL frame transaction on the upgraded account: native rotation k2->k3, then (typed) native k3->k4 whose application frame upgrades back to minimal
  const n1 = await submit(await nativeTx({ account: a, signerAcct: k2, next: k3.address, kind: 'personal', app: [app(SINK, 1n)] })); rows.native1 = { included: n1.included, frames: n1.frames, error: n1.error };
  const n2 = await submit(await nativeTx({ account: a, signerAcct: k3, next: k4.address, app: [app(a.address, 0n, upTo(M.impl.address), 300_000n)] })); rows.native2 = { included: n2.included, frames: n2.frames, error: n2.error };
  rows.implMinimalAgain = (await implOf(a.address)).toLowerCase() === M.impl.address.toLowerCase(); rows.nativeAbsent2 = (await nativeSel()).data === '';
  // 4) ERC-4337 on the minimal implementation with the key installed natively
  rows.s4 = (await handleOps(await userOp(a, k4, k5.address, { verificationGas: vgl(0) }))).status;
  const st = await Promise.all([a.rot, k1, k2, k3, k4, k5, a.emg, key('u1/never')].map((k) => KEY(a.address, k.address)));
  const hashOk = await C_.pub.readContract({ address: a.address, abi: accAbi, functionName: 'isValidSignature', args: [H, '0x'] });
  const ok = rows.s1 === 'success' && rows.s2 === 'success' && rows.s4 === 'success' && rows.implMinimal && rows.nativeAbsent1 && rows.implCombined && rows.nativePresent && n1.included && n2.included && n1.frames.every((f) => f.status === 1) && n2.frames.every((f) => f.status === 1) && rows.implMinimalAgain && rows.nativeAbsent2 && st.join() === '2,2,2,2,2,1,1,2' && hashOk === '0x1626ba7e';
  log('U1', 'upgrade minimal -> combined -> minimal on the real client (same address): key states and the registered ERC-1271 hash preserved; native rotation works while combined; native entry points vanish again', { ...rows, keyStates: st, erc1271: hashOk, verdict: ok ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------- R1: unconditional rotation: every valid included native transaction authenticated by a key retires it and installs the replacement
{
  const rows = [];
  const variants = [
    ['application reverts', (a) => [app(reverter.address, 0n, boom)]],
    ['application out of gas', () => [app(reverter.address, 0n, boom, 2_700n)]],
    ['atomic batch fails midway', () => [app(SINK, 1n, '0x', 100_000n, 4), app(reverter.address, 0n, boom, 100_000n, 0)]],
    ['application value unpayable', () => [app(SINK, 10n ** 30n, '0x', 30_000n)]],
    ['no application frames', () => []],
  ];
  for (const [i, [name, mk]] of variants.entries()) for (const kind of ['typed', 'personal']) for (const nr of [0, 4]) {
    const a = await fresh(`r1-${i}-${kind}-${nr}`); const next = key(`r1-${i}-${kind}-${nr}/next`).address;
    const retire = Array.from({ length: nr }, (_, j) => key(`r1-${i}-${kind}-${nr}/r${j}`).address);
    const r = await submit(await nativeTx({ account: a, signerAcct: nr ? a.emg : a.rot, next, retire, kind, app: mk(a) }), 15_000);
    const st = await Promise.all([nr ? a.emg.address : a.rot.address, next, ...retire].map((k) => KEY(a.address, k)));
    rows.push({ name, kind, retire: nr, included: r.included, rotationFrameStatus: r.frames?.[1]?.status, states: st.join(), ok: r.included && r.frames[1].status === 1 && st[0] === 2 && st[1] === 1 && st.slice(2).every((x) => x === 2) });
  }
  log('R1', `unconditional rotation across application outcomes (${rows.length} included transactions: revert, OOG, failed atomic batch, unpayable value, none; typed/personal; 0 and 4 keys retired by a separate application frame)`, { rows, verdict: rows.every((x) => x.ok) ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------- L1: the worst permitted layout is admitted by the public pool (VERIFY under MAX_VERIFY_GAS) for both signature types
{
  const rows = [];
  for (const kind of ['typed', 'personal']) {
    const a = await fresh(`l1-${kind}`); const next = key(`l1-${kind}/next`).address;
    const each = MAX_APP_DATA_BYTES / MAX_APP_FRAMES;
    const apps = Array.from({ length: MAX_APP_FRAMES }, () => app(SINK, 0n, '0x' + '11'.repeat(each), 100_000n + BigInt(each) * 20n));
    const r = await submit(await nativeTx({ account: a, signerAcct: a.emg, next, kind, app: apps }), 15_000);
    rows.push({ kind, appFrames: MAX_APP_FRAMES, appBytes: MAX_APP_DATA_BYTES, included: r.included, verifyExec: r.frames?.[0]?.exec, error: r.error });
  }
  log('L1', `worst permitted layout (${MAX_APP_FRAMES} application frames, ${MAX_APP_DATA_BYTES} bytes) is admitted by the pool and VERIFY stays under MAX_VERIFY_GAS`, { rows, verdict: rows.every((x) => x.included && x.verifyExec < 100_000) ? 'PASS' : 'FAIL' });
}

mkdirSync(new URL('../reports', import.meta.url), { recursive: true });
const file = new URL(`../reports/native-account-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url);
writeFileSync(file, JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
console.log('report:', file.pathname);
const bad = out.results.filter((r) => r.verdict === 'FAIL'); process.exit(bad.length ? 1 : 0);
