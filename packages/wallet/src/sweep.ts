// Sweeping assets off the submission EOA. NOT atomic: every transfer is its own transaction, so the result reports each step and what remains.
// Rules: never assume a native transfer costs 21,000 gas (a smart-contract recipient such as the bunker proxy costs more: estimate it with the real
// sender, recipient and value); every receipt status is checked; and a successful receipt is not taken as proof the transfer happened (token and NFT
// balances are re-read; the native balance change is compared with value + fee). Planning is recomputed from current balances on every run, so a
// retry after partial completion only ever attempts what is still there. Discovery is NOT exhaustive: only the listed assets and native are considered.
import { encodeFunctionData, formatEther, parseAbi } from 'viem';
import type { Address, Hex } from 'viem';
import type { Client } from './chain.ts';

const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)']);
const erc721 = parseAbi(['function ownerOf(uint256) view returns (address)', 'function safeTransferFrom(address,address,uint256)']);
const erc1155 = parseAbi(['function balanceOf(address,uint256) view returns (uint256)', 'function safeTransferFrom(address,address,uint256,uint256,bytes)']);
export type SweepItem = { standard: 'erc20'; token: Address } | { standard: 'erc721'; token: Address; id: bigint } | { standard: 'erc1155'; token: Address; id: bigint };
/** `reserve`: keep at least this much native currency on the EOA after the sweep (ordinary maintenance). `drain`: send everything that can be sent (retiring or replacing the EOA). */
export type SweepMode = { kind: 'reserve'; reserve: bigint } | { kind: 'drain' };
export interface SweepFees { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
export interface PlannedTransfer { item: SweepItem; description: string; to: Address; data: Hex; gas: bigint; /** balance of the asset on the EOA at planning time (ERC-20/1155 units; 1 for an NFT) */ before: bigint }
/** Why a native plan has no transfer. `no_balance`, `below_reserve` and `uneconomical` are legitimate no-ops; `estimation_failed` and `no_convergence` mean the requested native transfer COULD NOT be made and make the sweep incomplete. */
export type NativeOutcome = 'send' | 'no_balance' | 'below_reserve' | 'uneconomical' | 'estimation_failed' | 'no_convergence';
export const NATIVE_FAILURES: readonly NativeOutcome[] = ['estimation_failed', 'no_convergence'];
export interface NativePlan { outcome: NativeOutcome; balance: bigint; amount: bigint; gasLimit: bigint; maxCost: bigint; remainingAfter: bigint; note?: string }
export interface SweepPlan {
  eoa: Address; destination: Address; mode: SweepMode; fees: SweepFees;
  /** native balance of the EOA at planning time */
  eoaBalance: bigint;
  transfers: PlannedTransfer[];
  /** assets that could not be planned. `reverts`: the estimation was answered with a revert (an established application failure); `estimation_unavailable`: the estimation request itself failed (RPC/provider problem: nothing is established about the transfer). Both block a drain and make the sweep incomplete. */
  skipped: { description: string; kind: 'reverts' | 'estimation_unavailable'; reason: string }[];
  /** the native transfer as it would be computed NOW; it is recomputed from the live balance after the token transfers */
  native: NativePlan;
  /** worst-case gas cost of all token transfers (limit × maxFeePerGas) */
  tokenMaxCost: bigint;
  /** estimated native balance left on the EOA when everything succeeds, using worst-case gas (the real figure is at least this much) */
  estimatedRemaining: bigint;
  note: string;
}
/** confirmed: receipt ok AND the effect verified (exact amount). partial: some but not all arrived. not_effective: receipt ok but the asset demonstrably did not move.
 *  unverified: receipt ok but the verification reads failed (nothing is established about the effect). reverted: receipt failed. unknown: the outcome of the transaction itself is uncertain (send error or no receipt);
 *  the sweep STOPS there. estimation_failed: the native transfer could not be planned. skipped: not attempted (legitimate no-op, or blocked by an earlier failure). */
export type StepStatus = 'confirmed' | 'partial' | 'reverted' | 'not_effective' | 'unverified' | 'unknown' | 'estimation_failed' | 'skipped';
export interface SweepStep { description: string; status: StepStatus; hash?: Hex; detail: string; /** a skipped step that is a legitimate no-op (does not make the sweep incomplete) */ legit?: boolean }
export interface SweepResult { steps: SweepStep[]; complete: boolean; /** true when a transaction's outcome is uncertain: it may still be pending or mined; reconcile before any retry */ uncertain: boolean; remaining: string[]; /** null: the balance could not be read */ nativeRemaining: bigint | null; note: string }
export type SendTx = (tx: { to: Address; data?: Hex; value?: bigint; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }) => Promise<Hex>;

const margin = (g: bigint): bigint => (g * 130n) / 100n + 10_000n;
const NATIVE_MARGIN = (g: bigint): bigint => (g * 125n) / 100n + 5_000n;

/** The native transfer, computed against a live balance. The amount depends on the gas cost and the gas estimate depends on the amount: iterate with a monotonically
 *  growing gas limit until the estimate at the final amount fits inside the limit that was subtracted. Fails closed (amount 0) if it does not converge. */
export async function planNative(client: Client, eoa: Address, destination: Address, balance: bigint, mode: SweepMode, fees: SweepFees): Promise<NativePlan> {
  const floor = mode.kind === 'reserve' ? mode.reserve : 0n;
  const none = (outcome: NativeOutcome, note: string): NativePlan => ({ outcome, balance, amount: 0n, gasLimit: 0n, maxCost: 0n, remainingAfter: balance, note });
  if (balance === 0n) return none('no_balance', 'no native balance');
  if (balance <= floor) return none('below_reserve', 'the balance does not exceed the operational reserve: nothing to sweep');
  let limit = 21_000n;
  for (let i = 0; i < 5; i++) {
    const cost = limit * fees.maxFeePerGas;
    if (balance <= floor + cost) return none('uneconomical', `not enough native currency above ${mode.kind === 'reserve' ? 'the reserve plus ' : ''}the gas of the transfer (${limit} gas × ${fees.maxFeePerGas} wei): nothing sent`);
    const amount = balance - floor - cost;
    let est: bigint;
    try { est = await client.estimateGas({ account: eoa, to: destination, value: amount }); }
    catch (e) { return none('estimation_failed', `gas estimation for the native transfer to ${destination} failed (the recipient may reject plain transfers, or the RPC failed): ${(e as Error).message.split('\n')[0]}`); }
    const need = NATIVE_MARGIN(est);
    if (need <= limit) return { outcome: 'send', balance, amount, gasLimit: limit, maxCost: cost, remainingAfter: balance - amount - cost };
    limit = need;
  }
  return none('no_convergence', 'the native gas estimate did not converge; nothing will be sent');
}

export async function planSweep(client: Client, eoa: Address, destination: Address, items: readonly SweepItem[], mode: SweepMode, fees: SweepFees): Promise<SweepPlan> {
  const transfers: PlannedTransfer[] = []; const skipped: SweepPlan['skipped'] = [];
  const add = async (item: SweepItem, description: string, to: Address, data: Hex, before: bigint) => {
    try { const g = await client.estimateGas({ account: eoa, to, data }); transfers.push({ item, description, to, data, gas: margin(g), before }); }
    catch (e) {
      const m = `${(e as { shortMessage?: string }).shortMessage ?? ''} ${(e as Error).message} ${(e as { details?: string }).details ?? ''}`; const line = (e as Error).message.split('\n')[0];
      if (/revert|out of gas/i.test(m)) skipped.push({ description, kind: 'reverts', reason: `the gas estimation REVERTED, so the transfer would fail (an established application failure): ${line}` });
      else skipped.push({ description, kind: 'estimation_unavailable', reason: `the gas estimation request failed (provider/RPC problem; nothing is established about the transfer itself): ${line}` });
    }
  };
  for (const it of items) {
    if (it.standard === 'erc20') {
      const bal = await client.readContract({ address: it.token, abi: erc20, functionName: 'balanceOf', args: [eoa] });
      if (bal > 0n) await add(it, `ERC-20 ${it.token}: ${bal}`, it.token, encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [destination, bal] }), bal);
    } else if (it.standard === 'erc721') {
      const owner = await client.readContract({ address: it.token, abi: erc721, functionName: 'ownerOf', args: [it.id] });
      if (owner.toLowerCase() === eoa.toLowerCase()) await add(it, `ERC-721 ${it.token} #${it.id}`, it.token, encodeFunctionData({ abi: erc721, functionName: 'safeTransferFrom', args: [eoa, destination, it.id] }), 1n);
    } else {
      const bal = await client.readContract({ address: it.token, abi: erc1155, functionName: 'balanceOf', args: [eoa, it.id] });
      if (bal > 0n) await add(it, `ERC-1155 ${it.token} id ${it.id}: ${bal}`, it.token, encodeFunctionData({ abi: erc1155, functionName: 'safeTransferFrom', args: [eoa, destination, it.id, bal, '0x'] }), bal);
    }
  }
  const tokenMaxCost = transfers.reduce((a, t) => a + t.gas * fees.maxFeePerGas, 0n);
  const balance = await client.getBalance({ address: eoa });
  // the native transfer is previewed against the balance that will be left after the token transfers have paid for their gas (worst case)
  const native = await planNative(client, eoa, destination, balance > tokenMaxCost ? balance - tokenMaxCost : 0n, mode, fees);
  return { eoa, destination, mode, fees, eoaBalance: balance, transfers, skipped, native, tokenMaxCost, estimatedRemaining: native.remainingAfter, note: 'asset discovery is not exhaustive: only the listed token contracts/ids and native currency were checked; other assets may remain on the address' };
}

type Read<T> = { ok: true; v: T } | { ok: false; e: string };
async function tryRead<T>(f: () => Promise<T>): Promise<Read<T>> { try { return { ok: true, v: await f() }; } catch (e) { return { ok: false, e: (e as Error).message.split('\n')[0] ?? 'read failed' }; } }
const owner = (c: Client, token: Address, id: bigint) => tryRead(() => c.readContract({ address: token, abi: erc721, functionName: 'ownerOf', args: [id] }));
const bal20 = (c: Client, token: Address, who: Address) => tryRead(() => c.readContract({ address: token, abi: erc20, functionName: 'balanceOf', args: [who] }));
const bal1155 = (c: Client, token: Address, id: bigint, who: Address) => tryRead(() => c.readContract({ address: token, abi: erc1155, functionName: 'balanceOf', args: [who, id] }));
const nativeBal = (c: Client, who: Address, blockNumber?: bigint) => tryRead(() => c.getBalance({ address: who, ...(blockNumber !== undefined ? { blockNumber } : {}) }));

/**
 * Executes the plan. Never throws for a failed step: each step reports its own status, and `complete` is true only if every step is verified (or a legitimate no-op).
 * Conservative rules:
 *  - a send error or a missing receipt is an UNCERTAIN outcome (the transaction may have been broadcast or may still be mined): the sweep STOPS, nothing further is sent,
 *    and the result says to reconcile (look at the EOA's transactions) before retrying;
 *  - the sweep refuses to START while the EOA has pending transactions;
 *  - verification reads that fail after a transaction was mined give `unverified` (nothing established), never `not_effective` (demonstrated failure);
 *  - planning-time failures (assets that could not be estimated, a native transfer that could not be planned) make the result incomplete and block a drain.
 */
export async function executeSweep(client: Client, plan: SweepPlan, send: SendTx, onStep?: (s: SweepStep) => void): Promise<SweepResult> {
  const steps: SweepStep[] = [];
  const push = (s: SweepStep) => { steps.push(s); onStep?.(s); };
  const receiptOf = async (hash: Hex) => client.waitForTransactionReceipt({ hash, timeout: 120_000 });
  // refuse to start on top of pending transactions of the EOA (an earlier uncertain sweep transaction may still be mined)
  const nonces = await tryRead(async () => ({ latest: await client.getTransactionCount({ address: plan.eoa, blockTag: 'latest' }), pending: await client.getTransactionCount({ address: plan.eoa, blockTag: 'pending' }) }));
  if (!nonces.ok) {
    push({ description: 'sweep', status: 'unknown', detail: `the check for pending transactions of the submission EOA could not be performed (${nonces.e}): nothing was sent. Fix the RPC connection and run the sweep again` });
    return result(plan, steps, true, await remainingOf(client, plan));
  }
  if (nonces.v.pending > nonces.v.latest) {
    push({ description: 'sweep', status: 'unknown', detail: `the submission EOA has ${nonces.v.pending - nonces.v.latest} pending transaction(s) (an earlier sweep transaction may still be mined): nothing was sent. Wait for them, or inspect the EOA's transactions, then run the sweep again` });
    return result(plan, steps, true, await remainingOf(client, plan));
  }
  let uncertain = false;
  for (const t of plan.transfers) {
    if (uncertain) { push({ description: t.description, status: 'skipped', detail: 'not attempted: an earlier transaction has an uncertain outcome' }); continue; }
    const it = t.item;
    // destination balance BEFORE (ERC-20/1155), to report what actually arrived
    const destBefore = it.standard === 'erc20' ? await bal20(client, it.token, plan.destination) : it.standard === 'erc1155' ? await bal1155(client, it.token, it.id, plan.destination) : null;
    let hash: Hex | undefined;
    try { hash = await send({ to: t.to, data: t.data, gas: t.gas, ...plan.fees }); }
    catch (e) { uncertain = true; push({ description: t.description, status: 'unknown', detail: `sending failed (${(e as Error).message.split('\n')[0]}). That does NOT establish that no transaction was broadcast: it may still be mined. Nothing further will be sent; check the EOA's transactions, then run the sweep again` }); continue; }
    let rc; try { rc = await receiptOf(hash); } catch (e) { uncertain = true; push({ description: t.description, status: 'unknown', hash, detail: `no receipt (${(e as Error).message.split('\n')[0]}). The transaction may still be mined later. Nothing further will be sent; wait, check ${hash}, then run the sweep again` }); continue; }
    if (rc.status !== 'success') { push({ description: t.description, status: 'reverted', hash, detail: `the transaction REVERTED (gas used ${rc.gasUsed}); nothing was transferred and its fee was spent` }); continue; }
    // a successful receipt alone is not proof: read the effect
    if (it.standard === 'erc721') {
      const o = await owner(client, it.token, it.id);
      if (!o.ok) push({ description: t.description, status: 'unverified', hash, detail: `receipt ok, but ownerOf could not be read (${o.e}): the transfer is NOT verified` });
      else if (o.v.toLowerCase() === plan.destination.toLowerCase()) push({ description: t.description, status: 'confirmed', hash, detail: `owner is now ${plan.destination}` });
      else push({ description: t.description, status: 'not_effective', hash, detail: `receipt ok but ownerOf is ${o.v}, not the destination` });
      continue;
    }
    const srcAfter = it.standard === 'erc20' ? await bal20(client, it.token, plan.eoa) : await bal1155(client, it.token, it.id, plan.eoa);
    const dstAfter = it.standard === 'erc20' ? await bal20(client, it.token, plan.destination) : await bal1155(client, it.token, it.id, plan.destination);
    if (!srcAfter.ok || !dstAfter.ok || !destBefore || !destBefore.ok) {
      push({ description: t.description, status: 'unverified', hash, detail: `receipt ok, but the balances could not all be read (${[srcAfter, dstAfter, destBefore].map((r) => (r && !r.ok ? r.e : '')).filter(Boolean).join('; ')}): the transfer is NOT verified${srcAfter.ok ? ` (source balance now ${srcAfter.v})` : ''}` });
      continue;
    }
    const received = dstAfter.v - destBefore.v; const left = srcAfter.v;
    const caveat = ' (the destination balance can also change for unrelated reasons; a fee-on-transfer or rebasing token delivers less than it takes)';
    if (left === 0n && received === t.before) push({ description: t.description, status: 'confirmed', hash, detail: `exact: the EOA's balance is 0 and the destination received exactly ${received}` });
    else if (received > 0n && received < t.before) push({ description: t.description, status: 'partial', hash, detail: `PARTIAL: the destination received ${received} of ${t.before}; the EOA still holds ${left}${caveat}` });
    else if (received === 0n) push({ description: t.description, status: 'not_effective', hash, detail: `receipt ok but the destination received nothing (EOA balance ${left}): the token did not transfer (a false return?)` });
    else push({ description: t.description, status: 'partial', hash, detail: `UNEXPECTED amount: the destination balance rose by ${received} while the planned amount was ${t.before} (EOA now ${left})${caveat}` });
  }

  // native: recomputed from the CURRENT balance (token transfers spent gas). Skipped entirely after an uncertain outcome.
  const failedAsset = plan.skipped.length > 0 || steps.some((s) => s.status !== 'confirmed' && s.status !== 'skipped');
  if (uncertain) push({ description: 'native currency', status: 'skipped', detail: 'not attempted: an earlier transaction has an uncertain outcome' });
  else {
    const live = await nativeBal(client, plan.eoa);
    if (!live.ok) push({ description: 'native currency', status: 'unverified', detail: `the native balance could not be read (${live.e}): nothing was sent` });
    else {
      const np = await planNative(client, plan.eoa, plan.destination, live.v, plan.mode, plan.fees);
      if (plan.mode.kind === 'drain' && failedAsset) push({ description: 'native currency', status: 'skipped', detail: 'NOT drained: a token/NFT transfer did not complete or could not be planned, and draining would leave no gas to retry it. Fix or retry those first (or sweep with the reserve)' });
      else if (np.outcome !== 'send') {
        if (NATIVE_FAILURES.includes(np.outcome)) push({ description: 'native currency', status: 'estimation_failed', detail: `the requested native transfer could NOT be made: ${np.note}` });
        else push({ description: 'native currency', status: 'skipped', detail: `nothing to send: ${np.note}`, legit: true });
      } else {
        const d = `native ${formatEther(np.amount)} (gas limit ${np.gasLimit}, ${plan.mode.kind === 'drain' ? 'full drain' : 'reserve kept'})`;
        let hash: Hex | undefined;
        try { hash = await send({ to: plan.destination, value: np.amount, gas: np.gasLimit, ...plan.fees }); }
        catch (e) { uncertain = true; push({ description: d, status: 'unknown', detail: `sending failed (${(e as Error).message.split('\n')[0]}). That does NOT establish that no transaction was broadcast. Check the EOA's transactions before running the sweep again` }); }
        if (hash) {
          let rc; try { rc = await receiptOf(hash); } catch (e) { uncertain = true; push({ description: d, status: 'unknown', hash, detail: `no receipt (${(e as Error).message.split('\n')[0]}). The transaction may still be mined later; check ${hash} before running the sweep again` }); }
          if (rc) {
            if (rc.status !== 'success') push({ description: d, status: 'reverted', hash, detail: `the native transfer REVERTED (gas used ${rc.gasUsed} of limit ${np.gasLimit}); the value stays on the EOA and the fee was spent` });
            else {
              const b1 = await nativeBal(client, plan.eoa, rc.blockNumber); const b0 = await nativeBal(client, plan.eoa, rc.blockNumber - 1n);
              const d1 = await nativeBal(client, plan.destination, rc.blockNumber); const d0 = await nativeBal(client, plan.destination, rc.blockNumber - 1n);
              if (!b1.ok || !b0.ok) push({ description: d, status: 'unverified', hash, detail: `receipt ok, but the balance change could not be verified (${(!b1.ok ? b1 : b0 as { e: string }).e}): NOT verified` });
              else {
                const spent = b0.v - b1.v; const expected = np.amount + rc.gasUsed * rc.effectiveGasPrice;
                const dest = d0.ok && d1.ok ? `; the destination balance rose by ${d1.v - d0.v}` : '; the destination balance could not be read';
                if (spent === expected) push({ description: d, status: 'confirmed', hash, detail: `the EOA's balance fell by ${formatEther(spent)} = value + fee (gas used ${rc.gasUsed})${dest}` });
                else push({ description: d, status: 'unverified', hash, detail: `receipt ok but the EOA balance changed by ${spent}, not the expected ${expected} (another transaction in the same block?): NOT verified${dest}` });
              }
            }
          }
        }
      }
    }
  }
  return result(plan, steps, uncertain, await remainingOf(client, plan));
}

async function remainingOf(client: Client, plan: SweepPlan): Promise<{ remaining: string[]; native: bigint | null }> {
  const remaining: string[] = [];
  for (const t of plan.transfers) {
    const it = t.item;
    if (it.standard === 'erc20') { const b = await bal20(client, it.token, plan.eoa); if (!b.ok) remaining.push(`ERC-20 ${it.token}: balance could not be read (${b.e})`); else if (b.v > 0n) remaining.push(`ERC-20 ${it.token}: ${b.v}`); }
    else if (it.standard === 'erc721') { const o = await owner(client, it.token, it.id); if (!o.ok) remaining.push(`ERC-721 ${it.token} #${it.id}: owner could not be read (${o.e})`); else if (o.v.toLowerCase() === plan.eoa.toLowerCase()) remaining.push(`ERC-721 ${it.token} #${it.id}`); }
    else { const b = await bal1155(client, it.token, it.id, plan.eoa); if (!b.ok) remaining.push(`ERC-1155 ${it.token} id ${it.id}: balance could not be read (${b.e})`); else if (b.v > 0n) remaining.push(`ERC-1155 ${it.token} id ${it.id}: ${b.v}`); }
  }
  for (const k of plan.skipped) remaining.push(`${k.description} (not attempted: ${k.reason})`);
  const n = await nativeBal(client, plan.eoa);
  return { remaining, native: n.ok ? n.v : null };
}
function result(plan: SweepPlan, steps: SweepStep[], uncertain: boolean, r: { remaining: string[]; native: bigint | null }): SweepResult {
  const ok = steps.every((s) => s.status === 'confirmed' || (s.status === 'skipped' && s.legit === true));
  return { steps, uncertain, remaining: r.remaining, nativeRemaining: r.native, note: plan.note, complete: !uncertain && plan.skipped.length === 0 && ok };
}
