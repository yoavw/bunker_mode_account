#!/usr/bin/env node
// Regression tests for the submission-EOA sweep against the dev chain, using the REAL deployed bunker proxy as the native-transfer recipient
// (a plain EOA recipient would hide the bug: a transfer to a contract costs more than 21,000 gas). Needs the dev chain (tests/bundler `npm run env:up`).
import { mkdirSync, writeFileSync } from 'node:fs';
import { keccak256, toHex, parseEther, formatEther } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import * as L from '../bundler/e2e/lib.mjs';
import { ENTRYPOINT_V09 } from '@bunker/core';
import * as W from '@bunker/wallet';
import * as WN from '@bunker/wallet/node';

const results = [];
const check = (id, title, ok, extra) => { results.push({ id, title, verdict: ok ? 'PASS' : 'FAIL' }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${title}${ok ? '' : ' ' + JSON.stringify(extra, (k, v) => (typeof v === 'bigint' ? v.toString() : v))}`); };
const client = L.pub;
const impl = await L.deploy(L.art(...L.IMPL_ARTIFACT), [ENTRYPOINT_V09]);
const factory = await L.deploy(L.art('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [impl]);
const token = await L.deploy(L.art('TestAccounts.sol', 'TestToken'));
const nft = await L.deploy(L.art('TestAccounts.sol', 'TestNft'));
const multi = await L.deploy(L.art('TestAccounts.sol', 'TestMulti'));
const reverter = await L.deploy(L.art('TestAccounts.sol', 'Reverter'));
const mintAbi = (n, ins) => [{ type: 'function', name: n, stateMutability: 'nonpayable', inputs: ins, outputs: [] }];
const mined = async (h) => { const r = await client.waitForTransactionReceipt({ hash: h }); if (r.status !== 'success') throw new Error('setup tx reverted'); return r; };
let seq = 0;
async function newProxy() {
  const k = [privateKeyToAccount(generatePrivateKey()).address, privateKeyToAccount(generatePrivateKey()).address];
  const salt = keccak256(toHex(`sweep-e2e/${Date.now()}/${seq++}`));
  const address = await client.readContract({ address: factory, abi: L.factoryAbi, functionName: 'getAddress', args: [k, salt] });
  await mined(await L.wallet.writeContract({ address: factory, abi: L.factoryAbi, functionName: 'createAccount', args: [k, salt] }));
  return address;
}
const fees = async () => W.computeFees(client, { maxPriorityFeePerGas: 1_000_000_000n });
/** a fresh EOA funded with native + the listed assets */
async function newEoa(native, { tok = 0n, nftIds = [], m1155 = 0n } = {}) {
  const acct = privateKeyToAccount(generatePrivateKey());
  await mined(await L.wallet.sendTransaction({ to: acct.address, value: native }));
  if (tok) await mined(await L.wallet.writeContract({ address: token, abi: mintAbi('mint', [{ type: 'address' }, { type: 'uint256' }]), functionName: 'mint', args: [acct.address, tok] }));
  for (const id of nftIds) await mined(await L.wallet.writeContract({ address: nft, abi: mintAbi('mint', [{ type: 'address' }, { type: 'uint256' }]), functionName: 'mint', args: [acct.address, id] }));
  if (m1155) await mined(await L.wallet.writeContract({ address: multi, abi: mintAbi('mint', [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }]), functionName: 'mint', args: [acct.address, 1n, m1155] }));
  const wc = L.wallet.extend ? null : null; void wc;
  return acct;
}
import { createWalletClient, http } from 'viem';
const sender = (acct, gasOverride) => { const w = createWalletClient({ account: acct, chain: L.chain, transport: http(L.GETH) }); return (tx) => w.sendTransaction(gasOverride ? { ...tx, gas: gasOverride(tx) } : tx); };
const ids = (base) => Array.from({ length: 2 }, (_, i) => BigInt(base + i));
const uniq = () => BigInt(Date.now()) * 1000n + BigInt(seq++);

// ---- S0 premise: a native transfer to the real proxy costs more than 21,000 gas -------------------------------------------------
{
  const proxy = await newProxy(); const eoa = await newEoa(parseEther('1'));
  const est = await client.estimateGas({ account: eoa.address, to: proxy, value: 1n });
  check('S0', `a native transfer to the bunker proxy needs more than 21,000 gas (estimated ${est})`, est > 21_000n, { est });
}
// ---- S1 reserve mode to the real proxy: succeeds, amount computed from the live balance, reserve retained --------------------------
{
  const proxy = await newProxy(); const eoa = await newEoa(parseEther('2')); const f = await fees();
  const reserve = parseEther('0.5');
  const before = await client.getBalance({ address: proxy });
  const plan = await W.planSweep(client, eoa.address, proxy, [], { kind: 'reserve', reserve }, f);
  check('S1a', 'plan: native gas limit comes from an estimate against the proxy (> 21,000) and the remaining balance is at least the reserve', plan.native.gasLimit > 21_000n && plan.estimatedRemaining >= reserve, { g: plan.native.gasLimit, r: plan.estimatedRemaining });
  const r = await W.executeSweep(client, plan, sender(eoa));
  const after = await client.getBalance({ address: proxy }); const left = await client.getBalance({ address: eoa.address });
  check('S1b', 'executed: confirmed, complete, verified by balance change', r.complete && r.steps.length === 1 && r.steps[0].status === 'confirmed', r);
  check('S1c', 'the proxy received exactly the planned amount; the EOA kept at least the reserve', after - before === plan.native.amount && left >= reserve, { got: after - before, want: plan.native.amount, left });
  const r2 = await W.executeSweep(client, await W.planSweep(client, eoa.address, proxy, [], { kind: 'reserve', reserve }, f), sender(eoa));
  check('S1d', 'a second run sends nothing (retry-safe: recomputed from the current balance)', r2.steps.every((s) => s.status === 'skipped') && (await client.getBalance({ address: proxy })) === after, r2);
}
// ---- S2 drain mode: the EOA ends with (almost) nothing --------------------------------------------------------------------------
{
  const proxy = await newProxy(); const eoa = await newEoa(parseEther('1')); const f = await fees();
  const plan = await W.planSweep(client, eoa.address, proxy, [], { kind: 'drain' }, f);
  const r = await W.executeSweep(client, plan, sender(eoa));
  const left = await client.getBalance({ address: eoa.address });
  check('S2', `drain: confirmed; the EOA retains only the unused fee headroom (${left} wei, bound ${plan.native.maxCost})`, r.complete && r.steps[0].status === 'confirmed' && left < plan.native.maxCost, { r, left });
}
// ---- S3 the original bug: a fixed 21,000 gas limit reverts against the proxy and must never be reported as success ---------------
{
  const proxy = await newProxy(); const eoa = await newEoa(parseEther('1')); const f = await fees();
  const plan = await W.planSweep(client, eoa.address, proxy, [], { kind: 'reserve', reserve: parseEther('0.1') }, f);
  const before = await client.getBalance({ address: proxy });
  const r = await W.executeSweep(client, plan, sender(eoa, () => 21_000n));
  const s = r.steps[0];
  check('S3a', 'a reverted native transfer (21,000 gas to the proxy) is reported as REVERTED with the hash, never as sent/mined', s.status === 'reverted' && !!s.hash && /REVERTED/.test(s.detail) && !r.complete, r);
  check('S3b', 'the value did not move; the remaining balance is reported', (await client.getBalance({ address: proxy })) === before && r.nativeRemaining > parseEther('0.9'), r);
}
// ---- S4 tokens + NFTs + ERC-1155 + native to the proxy, all verified -------------------------------------------------------------
{
  const proxy = await newProxy(); const f = await fees(); const nids = ids(Number(uniq() % 10n ** 12n));
  const eoa = await newEoa(parseEther('1'), { tok: 777n, nftIds: nids, m1155: 5n });
  const items = [{ standard: 'erc20', token }, ...nids.map((id) => ({ standard: 'erc721', token: nft, id })), { standard: 'erc1155', token: multi, id: 1n }];
  const plan = await W.planSweep(client, eoa.address, proxy, items, { kind: 'reserve', reserve: parseEther('0.1') }, f);
  check('S4a', 'plan lists every asset with an estimated gas limit', plan.transfers.length === 4 && plan.transfers.every((t) => t.gas > 21_000n), plan.transfers.length);
  const r = await W.executeSweep(client, plan, sender(eoa));
  const tb = await client.readContract({ address: token, abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }], functionName: 'balanceOf', args: [proxy] });
  check('S4b', 'all steps confirmed, complete, nothing remaining on the EOA; the proxy holds the ERC-20', r.complete && r.steps.length === 5 && r.steps.every((s) => s.status === 'confirmed') && r.remaining.length === 0 && tb === 777n, r);
}
// ---- S5 partial success: one token transfer reverts, the rest proceeds; retry only attempts what remains; drain refuses to strand it ----
{
  const proxy = await newProxy(); const f = await fees(); const nids = ids(Number(uniq() % 10n ** 12n));
  const eoa = await newEoa(parseEther('1'), { tok: 55n, nftIds: nids });
  const items = [{ standard: 'erc20', token }, ...nids.map((id) => ({ standard: 'erc721', token: nft, id }))];
  const plan = await W.planSweep(client, eoa.address, proxy, items, { kind: 'drain' }, f);
  const r = await W.executeSweep(client, plan, sender(eoa, (tx) => (tx.data?.startsWith('0xa9059cbb') ? 30_000n : tx.gas))); // ERC-20 transfer runs out of gas
  const st = Object.fromEntries(r.steps.map((s) => [s.description.split(' ')[0] + (s.description.includes('#') ? '#' : ''), s.status]));
  check('S5a', 'partial success is explicit: the ERC-20 REVERTED, the NFTs confirmed, the DRAIN of native was withheld, and the ERC-20 is listed as remaining', r.steps.filter((s) => s.status === 'reverted').length === 1 && r.steps.filter((s) => s.status === 'confirmed').length === 2 && r.steps.at(-1).status === 'skipped' && /did not complete/.test(r.steps.at(-1).detail) && r.remaining.some((x) => x.startsWith('ERC-20')) && !r.complete, { r, st });
  const plan2 = await W.planSweep(client, eoa.address, proxy, items, { kind: 'drain' }, f);
  check('S5b', 'retry re-plans from the current state: only the ERC-20 is attempted, no NFT is re-sent', plan2.transfers.length === 1 && plan2.transfers[0].item.standard === 'erc20', plan2.transfers.length);
  const r2 = await W.executeSweep(client, plan2, sender(eoa));
  check('S5c', 'the retry completes (ERC-20 and then the native drain)', r2.complete && r2.steps.every((s) => s.status === 'confirmed') && r2.remaining.length === 0, r2);
}
// ---- S6 a receipt that succeeds without moving the asset is NOT reported as success ---------------------------------------------
{
  const proxy = await newProxy(); const f = await fees();
  const eoa = await newEoa(parseEther('1'), { tok: 9n });
  const plan = await W.planSweep(client, eoa.address, proxy, [{ standard: 'erc20', token }], { kind: 'reserve', reserve: parseEther('0.1') }, f);
  const w = createWalletClient({ account: eoa, chain: L.chain, transport: http(L.GETH) });
  const r = await W.executeSweep(client, plan, (tx) => (tx.data ? w.sendTransaction({ to: eoa.address, value: 0n, gas: 21_000n, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas }) : w.sendTransaction(tx))); // a harmless self-transfer stands in for a token that returned false
  check('S6', 'receipt success but the token did not move: reported not_effective, listed as remaining, sweep incomplete', r.steps[0].status === 'not_effective' && r.remaining.some((x) => x.startsWith('ERC-20')) && !r.complete, r);
}
// ---- S7 a recipient that rejects native currency: estimation fails closed, nothing is sent, and the sweep is INCOMPLETE (not "complete") ----------
{
  const eoa = await newEoa(parseEther('1')); const f = await fees(); const nonceBefore = await client.getTransactionCount({ address: eoa.address });
  const plan = await W.planSweep(client, eoa.address, reverter, [], { kind: 'drain' }, f);
  const r = await W.executeSweep(client, plan, sender(eoa));
  check('S7', 'recipient rejects plain transfers: structured outcome estimation_failed, nothing sent, step estimation_failed, result INCOMPLETE (a legitimate no-op would be complete)', plan.native.outcome === 'estimation_failed' && plan.native.amount === 0n && r.steps[0].status === 'estimation_failed' && r.complete === false && (await client.getTransactionCount({ address: eoa.address })) === nonceBefore, { plan: plan.native, r });
  const none = await newEoa(0n); const p0 = await W.planSweep(client, none.address, reverter, [], { kind: 'drain' }, f); const r0 = await W.executeSweep(client, p0, sender(none));
  check('S7b', 'legitimate no-ops are distinguished: an empty EOA is no_balance and the sweep is complete; a balance below the reserve is below_reserve', p0.native.outcome === 'no_balance' && r0.complete === true && (await W.planNative(client, none.address, reverter, 5n, { kind: 'reserve', reserve: 10n }, f)).outcome === 'below_reserve' && (await W.planNative(client, none.address, reverter, 30_000n, { kind: 'reserve', reserve: 0n }, f)).outcome === 'uneconomical');
}
// ---- S8 a send failure is an UNCERTAIN outcome: the sweep stops, nothing further is sent ---------------------------------------------------------
{
  const proxy = await newProxy(); const f = await fees(); const nids = ids(Number(uniq() % 10n ** 12n));
  const eoa = await newEoa(parseEther('1'), { nftIds: nids });
  const items = nids.map((id) => ({ standard: 'erc721', token: nft, id }));
  const plan = await W.planSweep(client, eoa.address, proxy, items, { kind: 'drain' }, f);
  let calls = 0; const r = await W.executeSweep(client, plan, async () => { calls++; throw new Error('fetch failed'); });
  check('S8', 'transport failure on send: UNKNOWN (not "not sent"), uncertain, NO further transaction is attempted (one send call only), later steps and native are skipped, incomplete', calls === 1 && r.steps[0].status === 'unknown' && /does NOT establish/.test(r.steps[0].detail) && r.uncertain && !r.complete && r.steps.slice(1).every((x) => x.status === 'skipped' && /uncertain/.test(x.detail)), r);
}
// ---- S9 planning-time asset failures block a drain; an RPC failure is told apart from an established revert --------------------------------------
{
  const f = await fees(); const dest = '0x0000000000000000000000000000000000000000'; // ERC-20 transfer to the zero address reverts; a native transfer to it works
  const eoa = await newEoa(parseEther('1'), { tok: 5n });
  const plan = await W.planSweep(client, eoa.address, dest, [{ standard: 'erc20', token }], { kind: 'drain' }, f);
  check('S9a', 'token estimation REVERTS at planning (kind reverts) while the native estimation succeeds', plan.skipped.length === 1 && plan.skipped[0].kind === 'reverts' && plan.native.outcome === 'send', plan);
  const before = await client.getBalance({ address: eoa.address });
  const r = await W.executeSweep(client, plan, sender(eoa));
  check('S9b', 'DRAIN is withheld because of the planning-time failure; the sweep is incomplete and the token is listed as remaining', r.steps.at(-1).status === 'skipped' && /NOT drained/.test(r.steps.at(-1).detail) && !r.complete && r.remaining.some((x) => x.startsWith('ERC-20') || /ERC-20/.test(x)) && (await client.getBalance({ address: eoa.address })) === before, r);
  const plan2 = await W.planSweep(client, eoa.address, dest, [{ standard: 'erc20', token }], { kind: 'reserve', reserve: parseEther('0.1') }, f);
  const r2 = await W.executeSweep(client, plan2, sender(eoa));
  check('S9c', 'in reserve mode the native part proceeds but the sweep is still INCOMPLETE because of the unplanned token', r2.steps.some((x) => x.status === 'confirmed' && /native/.test(x.description)) && !r2.complete, r2);
  const flaky = Object.assign(Object.create(client), { estimateGas: async (a) => { if (a.data) throw new Error('fetch failed'); return client.estimateGas(a); } });
  const plan3 = await W.planSweep(flaky, eoa.address, dest, [{ standard: 'erc20', token }], { kind: 'drain' }, f);
  check('S9d', 'an estimation RPC failure is kind estimation_unavailable (nothing established), not a revert', plan3.skipped[0].kind === 'estimation_unavailable' && /provider\/RPC/.test(plan3.skipped[0].reason), plan3.skipped);
}
// ---- S10 ERC-20 effect: exact vs partial (fee-on-transfer) vs unverifiable, from destination balances before/after ---------------------------------
{
  const f = await fees(); const abiBal = (c) => c;
  const run = async (mutate) => {
    const proxy = await newProxy(); const eoa = await newEoa(parseEther('1'), { tok: 10n });
    const plan = await W.planSweep(client, eoa.address, proxy, [{ standard: 'erc20', token }], { kind: 'reserve', reserve: parseEther('0.1') }, f);
    let n = 0; const view = Object.assign(Object.create(client), { readContract: async (a) => { const v = await client.readContract(a); return a.functionName === 'balanceOf' && a.args[0].toLowerCase() === proxy.toLowerCase() ? mutate(v, n++) : v; } });
    return W.executeSweep(view, plan, sender(eoa));
  };
  const exact = await run((v) => v);
  check('S10a', 'exact receipt: the amount received by the destination is reported', exact.steps[0].status === 'confirmed' && /exactly 10/.test(exact.steps[0].detail), exact.steps[0]);
  const part = await run((v, i) => (i === 0 ? v : v - 3n)); // the destination appears to receive 7 of 10 (fee-on-transfer behaviour)
  check('S10b', 'partial receipt is PARTIAL with the amounts, mentions fee-on-transfer/rebasing, and the sweep is incomplete', part.steps[0].status === 'partial' && /received 7 of 10/.test(part.steps[0].detail) && /fee-on-transfer/.test(part.steps[0].detail) && !part.complete, part.steps[0]);
  const nothing = await run((v, i) => (i === 0 ? v : 0n));
  check('S10c', 'the destination received nothing although the receipt succeeded: not_effective', nothing.steps[0].status === 'not_effective', nothing.steps[0]);
  const unv = await run((v, i) => { if (i > 0) throw new Error('rpc down'); return v; });
  check('S10d', 'destination balance unreadable after the transfer: UNVERIFIED (not "failed"), summary still produced, incomplete', unv.steps[0].status === 'unverified' && /NOT verified/.test(unv.steps[0].detail) && !unv.complete && Array.isArray(unv.remaining), unv.steps[0]);
}
// ---- S11 verification reads that fail after the native transaction was mined: unverified, with the summary --------------------------------------------
{
  const f = await fees(); const proxy = await newProxy(); const eoa = await newEoa(parseEther('1'));
  const plan = await W.planSweep(client, eoa.address, proxy, [], { kind: 'reserve', reserve: parseEther('0.1') }, f);
  const view = Object.assign(Object.create(client), { getBalance: async (a) => { if (a.blockNumber !== undefined) throw new Error('historical state unavailable'); return client.getBalance(a); } });
  const r = await W.executeSweep(view, plan, sender(eoa));
  check('S11', 'historical balance reads fail after the transfer was mined: native step UNVERIFIED with a hash, the transfer itself did happen, result incomplete, remaining balance still reported', r.steps[0].status === 'unverified' && !!r.steps[0].hash && !r.complete && typeof r.nativeRemaining === 'bigint' && (await client.getBalance({ address: proxy })) === plan.native.amount, r);
}
// ---- S12 a pending transaction of the EOA blocks the whole sweep ---------------------------------------------------------------------------------
{
  const f = await fees(); const proxy = await newProxy(); const eoa = await newEoa(parseEther('1'));
  const w = createWalletClient({ account: eoa, chain: L.chain, transport: http(L.GETH) });
  await w.sendTransaction({ to: proxy, value: 1n, gas: 60_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }); // below the base fee: stays pending
  const plan = await W.planSweep(client, eoa.address, proxy, [], { kind: 'reserve', reserve: parseEther('0.1') }, f);
  let calls = 0; const r = await W.executeSweep(client, plan, async () => { calls++; return '0x'; });
  check('S12', 'an earlier pending transaction of the EOA: the sweep refuses to start, sends nothing, is uncertain/incomplete', calls === 0 && r.uncertain && !r.complete && /pending transaction/.test(r.steps[0].detail), r);
}
// ---- S13 the pending-transaction check itself cannot be performed: fail closed ----------------------------------------------------------------------
{
  const f = await fees(); const proxy = await newProxy(); const eoa = await newEoa(parseEther('1'));
  const plan = await W.planSweep(client, eoa.address, proxy, [], { kind: 'reserve', reserve: parseEther('0.1') }, f);
  const view = Object.assign(Object.create(client), { getTransactionCount: async () => { throw new Error('rpc down'); } });
  let calls = 0; const r = await W.executeSweep(view, plan, async () => { calls++; return '0x'; });
  check('S13', 'nonce RPC reads fail: nothing is sent, the result is uncertain and incomplete, and the reason says the check could not be performed', calls === 0 && r.uncertain && !r.complete && r.steps[0].status === 'unknown' && /could not be performed/.test(r.steps[0].detail), r);
}
const failed = results.filter((r) => r.verdict === 'FAIL').length;
console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
mkdirSync(new URL('./reports/', import.meta.url), { recursive: true });
writeFileSync(new URL(`./reports/sweep-e2e-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ results }, null, 2));
process.exit(failed ? 1 : 0);
