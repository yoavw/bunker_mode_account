// Pure formatting helpers (no DOM), unit-tested.
import { formatEtherCeil, formatEtherExact } from '@bunker/recovery-core';
import type { Address } from 'viem';

/** the wallet's own announced name for the submit action; a generic label when it is unknown */
export const submitWalletName = (label: string): string => (label.trim() === '' || /did not identify itself/.test(label) ? 'my wallet' : label.trim());
export const shortAddress = (a: string): string => (a.length > 14 ? `${a.slice(0, 8)}...${a.slice(-6)}` : a);
export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
export function stateWord(s: 0 | 1 | 2 | null): string {
  return s === 1 ? 'Active' : s === 2 ? 'Retired' : s === 0 ? 'Not authorized' : 'Could not be read';
}
/** `1` -> chain name hints only for well known ids; unknown ids are just numbers (never a trust signal) */
export function chainLabel(id: bigint | number): string {
  const n = BigInt(id);
  const known: Record<string, string> = { '1': 'Ethereum mainnet', '10': 'OP Mainnet', '137': 'Polygon', '8453': 'Base', '42161': 'Arbitrum One', '11155111': 'Sepolia (test network)', '1337': 'local development chain' };
  return known[n.toString()] ? `${n} (${known[n.toString()]})` : n.toString();
}
export function parseUint(text: string, what: string, max = 0x7fff_ffff): number {
  const s = text.trim();
  if (!/^\d{1,10}$/.test(s)) throw new Error(`${what} must be a whole number`);
  const n = Number(s);
  if (n > max) throw new Error(`${what} is too large`);
  return n;
}
export function parseOptionalBlock(text: string): bigint | undefined {
  const s = text.trim();
  if (s === '') return undefined;
  if (!/^\d{1,18}$/.test(s)) throw new Error('a block number must be a whole number');
  return BigInt(s);
}
export const sameAddr = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
export const addrKey = (a: Address | string): string => a.toLowerCase();
export function formatBytes(n: number): string { return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1024 / 1024).toFixed(1)} MiB`; }

/** R5b: amounts of ETH are shown EXACT (all non-zero decimals) or rounded UP, never down: the formatters are recovery-core's (R5a), used unchanged */
export const ethExact = (wei: bigint): string => formatEtherExact(wei);
export const ethRoundedUp = (wei: bigint, decimals = 6): string => formatEtherCeil(wei, decimals);
/** the figure for the user: rounded up, with the exact amount when rounding changed it */
export function ethAmount(wei: bigint, decimals = 6): string {
  const up = ethRoundedUp(wei, decimals), exact = ethExact(wei);
  return up.replace(/0+$/, '').replace(/\.$/, '') === exact ? `${exact} ETH` : `${up} ETH (exactly ${exact} ETH)`;
}
