// Exact amount formatting (R5a). A funding RECOMMENDATION must never be lower than what is needed: every function here either prints the wei amount EXACTLY or rounds UP (ceil) to a stated number of
// decimals. Nothing here uses floating point (a Number cannot hold 18 decimals), and nothing rounds to nearest or down. The observed defect this replaces: a required 0.000352760004938640 ETH was displayed
// as "0.000352" (truncated), so a user following the recommendation would have sent too little.
const WEI_PER_ETH = 10n ** 18n;
const assertWei = (wei: bigint): void => { if (typeof wei !== 'bigint' || wei < 0n) throw new RangeError('a wei amount must be a non-negative bigint'); };

/** the EXACT decimal ETH amount of `wei` (all 18 decimals, trailing zeros removed, at least one decimal digit is not forced: 10^18 wei is "1") */
export function formatEtherExact(wei: bigint): string {
  assertWei(wei);
  const whole = wei / WEI_PER_ETH; const frac = (wei % WEI_PER_ETH).toString().padStart(18, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}
/** `wei` in ETH rounded UP (never down) to `decimals` decimals (0 to 18); the result is >= the exact amount. 352760004938640 wei with 6 decimals is "0.000353", never "0.000352". */
export function formatEtherCeil(wei: bigint, decimals: number): string {
  assertWei(wei);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new RangeError('decimals must be an integer from 0 to 18');
  const unit = 10n ** BigInt(18 - decimals); const up = (wei + unit - 1n) / unit; const scale = 10n ** BigInt(decimals);
  const whole = up / scale; const frac = decimals === 0 ? '' : (up % scale).toString().padStart(decimals, '0');
  return decimals === 0 ? `${whole}` : `${whole}.${frac}`;
}
export interface FundingRecommendation {
  /** the exact amount still needed, in wei (0 when the balance suffices) */ shortfallWei: bigint;
  /** the amount to send, in wei: the shortfall rounded UP to the display precision, so that sending EXACTLY the displayed amount is enough */ recommendedWei: bigint;
  /** the exact shortfall in ETH (all decimals) and the recommendation in ETH (rounded up to `displayDecimals`) */ exactEth: string; recommendedEth: string; displayDecimals: number;
}
/**
 * The minimum funding to recommend: `required - balance`, rounded UP to `displayDecimals` (default 6) so that the DISPLAYED amount is always sufficient (recommendedWei >= shortfallWei, and it is a whole multiple of
 * the display unit). Show `exactEth` as well wherever the precision matters.
 */
export function recommendFunding(required: bigint, balance: bigint, displayDecimals = 6): FundingRecommendation {
  assertWei(required); assertWei(balance);
  if (!Number.isInteger(displayDecimals) || displayDecimals < 0 || displayDecimals > 18) throw new RangeError('displayDecimals must be an integer from 0 to 18');
  const shortfallWei = required > balance ? required - balance : 0n; const unit = 10n ** BigInt(18 - displayDecimals);
  const recommendedWei = ((shortfallWei + unit - 1n) / unit) * unit;
  return { shortfallWei, recommendedWei, exactEth: formatEtherExact(shortfallWei), recommendedEth: formatEtherCeil(shortfallWei, displayDecimals), displayDecimals };
}
