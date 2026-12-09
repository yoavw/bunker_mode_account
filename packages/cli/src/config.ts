// Configuration and state directory. Nothing here is secret: the config holds addresses, URLs and parameters (never keys, seeds or xpubs).
// The journal (journal.jsonl) is security-sensitive (pending signatures) and lives in the 0700 state directory with a 0600 file.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Address } from 'viem';
import type { GasSchedule } from '@bunker/core';

export interface Config {
  version: 1;
  chainId: number;
  rpcUrl: string;
  /** optional; direct submission and recovery never need it */
  bundlerUrl?: string;
  entryPoint: Address;
  /** REQUIRED gas schedule of the chain; there is no default */
  schedule: GasSchedule;
  factory: Address;
  implementation?: Address;
  /** known bunker implementations (addresses). Key states are interpreted only under one of them; default: the factory's ACCOUNT_IMPLEMENTATION, read once. Add the second supported implementation here if you use it. */
  implementations?: Address[];
  salt: `0x${string}`;
  family: number;
  index: number;
  signer: 'ledger' | 'trezor' | 'software';
  /** per-chain fee policy (decision U3): maxFeePerGas = baseFeeMultiplier × baseFee + priority */
  fees?: { baseFeeMultiplier?: number; maxPriorityFeePerGas?: string; maxFeePerGasCap?: string };
  /** `finalized` block tag, or an explicit confirmation depth for chains that do not expose it (labelled as a heuristic) */
  finality?: { depth?: number };
  account?: Address;
  /** hash of an early block, recorded at init: detects a dev chain that was reset and re-created with the same chain id (genesis is identical, later blocks are not) */
  chainFingerprint?: { block: string; hash: string };
  /** derived addresses are public; cached so discovery does not need the device each time (a device is always used to SIGN) */
  addresses?: Record<string, Address>;
  /** public addresses derived IN ADVANCE (`bunker keys prederive`), bound to this wallet's identity. Separate from `addresses` on purpose: never reserved, never authorised, never evidence about signing. */
  prederived?: import('@bunker/wallet').PrederivedStore;
}

export const stateDir = (): string => process.env.BUNKER_HOME ?? join(homedir(), '.bunker');
export const paths = () => ({ dir: stateDir(), config: join(stateDir(), 'config.json'), journal: join(stateDir(), 'journal.jsonl'), eoa: join(stateDir(), 'submission-eoa.json') });

export function ensureDir(): void { const d = stateDir(); mkdirSync(d, { recursive: true, mode: 0o700 }); try { chmodSync(d, 0o700); } catch { /* not ours */ } }
export function loadConfig(): Config {
  const p = paths().config;
  if (!existsSync(p)) throw new Error(`no configuration at ${p}: run \`bunker init\` first`);
  return JSON.parse(readFileSync(p, 'utf8')) as Config;
}
export function saveConfig(c: Config): void { ensureDir(); writeFileSync(paths().config, JSON.stringify(c, null, 2), { mode: 0o600 }); }
