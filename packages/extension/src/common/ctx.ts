// What every extension context (service worker, app page, signing window) needs to talk to the SHARED wallet core: configuration, the journal (IndexedDB, strict durability required),
// the address book, the chain client, and the cross-context locks. No wallet logic lives here.
//
// ONE IMMUTABLE WALLET IDENTITY PER INSTALLATION (milestone 1). `identity` (chain id + genesis hash, EntryPoint, factory, derivation family/index, signer kind, the pinned implementation
// allowlist) is written once, when the wallet is initialised, together with the identity of its journal. Only operational settings (RPC and bundler endpoints, fee policy, finality
// depth, gas schedule) can change afterwards, and a new RPC must serve the very chain the wallet is bound to (chain id AND genesis hash). Every configuration write is an atomic
// read-modify-write (kvUpdate), so a stale window can never overwrite a newer configuration with its old snapshot.
import { createPublicClient, defineChain, http, type Address, type Hex } from 'viem';
import * as W from '@bunker/wallet';
import { SCHEDULE_PRAGUE, SCHEDULE_EIP8037, ENTRYPOINT_V09, type GasSchedule } from '@bunker/core';
import { kvDelete, kvGet, kvUpdate } from './db.ts';

export type SignerKind = 'software' | 'trezor' | 'ledger';
export interface ExtConfig {
  version: 2;
  /** incremented by every write; a stale writer can detect that the configuration changed */
  rev: number;
  // ---- operational (changeable; the RPC must be the bound chain)
  rpcUrl: string; bundlerUrl?: string; schedule: 'prague' | 'eip8037'; finalityDepth?: number; priorityFeeGwei?: number;
  /** recorded path → address associations (public) */
  addresses: Record<string, Address>;
  // ---- the form before initialisation (never trusted for anything)
  draft?: { chainId: number; factory: Address; family: number; index: number; signer: SignerKind; implementations: Address[] };
  // ---- identity: immutable once set
  identity?: W.WalletBinding; walletId?: string; journalId?: string;
  /** written BEFORE the journal is created, so that an interrupted initialisation can be resumed instead of leaving an orphan journal */
  pendingInit?: { identity: W.WalletBinding; journalId: string };
  /** set once, when the account is deployed (and recorded in the journal as `account.bound`) */
  account?: Address;
  /** written BEFORE the deployment transaction is sent: an interruption between deployment and recording the account is resumable */
  pendingDeploy?: { account: Address; salt: Hex; rot: Address; emg: Address; /** `emg` is an EXTERNALLY supplied emergency authority (public address only, no derivation) */ emgExternal?: boolean; emgLabel?: string };
  /** the ordered initial key list passed to createAccount (recorded when the account is bound): with an external emergency address the account is not recomputable from the seed alone */
  initialKeys?: Address[];
  /** recovery keys generated in this extension: ONLY the address and non-secret metadata (never a secret). An address may be authorised only when `backupVerified` is true. */
  recoveryKeys?: Array<{ address: Address; label?: string; createdAt: string; backupVerified: boolean; verifiedAt?: string }>;
}
export const SCHEDULES: Record<string, GasSchedule> = { prague: SCHEDULE_PRAGUE, eip8037: SCHEDULE_EIP8037 };
/** the software signer is for local development chains only (the same rule as the CLI) */
export const DEV_CHAIN_IDS = new Set([1337, 31337, 1338]);
export const DEFAULT_ENTRYPOINT = ENTRYPOINT_V09;
export const BLANK_CONFIG: ExtConfig = { version: 2, rev: 0, rpcUrl: '', schedule: 'prague', addresses: {} };

export const loadConfig = async (): Promise<ExtConfig | undefined> => {
  const c = await kvGet<ExtConfig | { version: 1 }>('config');
  if (c && c.version !== 2) throw new Error('the stored configuration is from the pre-release format (version 1) and cannot be bound to a journal identity: reset this extension profile (development builds only)');
  return c as ExtConfig | undefined;
};
/** the identity, or an error: nothing that needs a bound wallet works before initialisation */
export const needIdentity = (c: ExtConfig | undefined): W.WalletBinding => { if (!c?.identity || !c.journalId) throw new Error('the wallet is not initialised yet: set the identity in the wallet page first'); return c.identity; };
/** atomic update of the latest stored configuration; the mutator may throw to refuse */
export async function updateConfig(mutate: (c: ExtConfig) => void): Promise<ExtConfig> {
  return kvUpdate<ExtConfig>('config', (cur) => { const next: ExtConfig = structuredClone(cur ?? BLANK_CONFIG); mutate(next); next.rev = (cur?.rev ?? 0) + 1; return next; });
}
/** the address-record callback of the shared orchestrator: merges into the LATEST configuration (never writes back a stale snapshot) */
export const recordAddresses = (c: ExtConfig) => async (): Promise<void> => { const mine = { ...c.addresses }; await updateConfig((n) => { n.addresses = { ...n.addresses, ...mine }; }); };

export const clientOf = (c: { rpcUrl: string }, chainId: number): W.Client => createPublicClient({ chain: defineChain({ id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: 'native', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [c.rpcUrl] } } }), transport: http(c.rpcUrl) }) as W.Client;
/** a client for the configured RPC, verified to serve THIS wallet's chain (chain id and genesis hash) before anything is read from it or written because of it */
export async function verifiedClient(c: ExtConfig): Promise<W.Client> {
  const id = needIdentity(c); if (!c.rpcUrl) throw new Error('no RPC endpoint is configured');
  const client = clientOf(c, id.chainId);
  await W.assertChainAnchor(client, { chainId: id.chainId, genesisHash: id.genesisHash });
  return client;
}
export const feesOf = (c: ExtConfig): W.FeePolicy => ({ maxPriorityFeePerGas: BigInt(Math.round((c.priorityFeeGwei ?? 1) * 1e9)) });
export const finalityOf = (c: ExtConfig): W.Finality => (c.finalityDepth ? { kind: 'depth', depth: BigInt(c.finalityDepth) } : { kind: 'tag' });
/** The pinned allowlist from initialisation. An implementation never becomes trusted because a factory reports it: only the user's explicit pin at initialisation (compared with the factory then) does that. */
export const policyOf = (c: ExtConfig): W.ImplementationPolicy => { const id = needIdentity(c); if (!id.implementations.length) throw new Error('no implementation is pinned: refusing to interpret key states'); return { addresses: id.implementations }; };
export function bookOf(c: ExtConfig, j: W.ExposureJournal): W.AddressBook { const led = j.ledger(); return new W.AddressBook({ recorded: c.addresses, journal: W.journalAssociations(led), external: Object.fromEntries([...led.authorities.values()].map((a) => [a.address.toLowerCase(), a.label])) }); }
export const locks = (): W.LockPort => W.webLocks();
export const short = (h: string): string => `${h.slice(0, 10)}…${h.slice(-6)}`;

// ------------------------------------------------------------------ the journal
const JOURNAL_DB = 'bunker-journal';
/** The head witness: the furthest journal head this installation has seen, kept in the extension's configuration database (a different database from the journal). It only advances. */
export const witnessFor = (journalId: string): W.HeadWitness => ({
  load: () => kvGet<{ length: number; lastHash: string }>(`witness:${journalId}`),
  advance: async (h) => { await kvUpdate<{ length: number; lastHash: string }>(`witness:${journalId}`, (cur) => (cur && cur.length >= h.length ? cur : h)); },
});
/** The journal cannot be trusted as the record of this wallet's signing history. Nothing may be signed; see docs/EXTENSION.md "Recovery-required". */
export class RecoveryRequired extends Error {
  constructor(readonly reason: 'missing' | 'identity' | 'rollback' | 'corrupt', readonly detail: string) { super(`RECOVERY REQUIRED (${reason}): ${detail}`); this.name = 'RecoveryRequired'; }
}
/** The existing wallet's journal. Never creates it; any sign that it is not the journal this wallet is bound to is RecoveryRequired. */
export async function openJournal(cfg?: ExtConfig): Promise<W.ExposureJournal> {
  const c = cfg ?? (await loadConfig());
  if (!c?.journalId) throw new Error('the wallet is not initialised yet: there is no journal');
  try {
    // `require: 'strict'`: a storage backend that does not confirm strict durability never gets a device request (W.signPrepared checks it, before AND after the intent)
    const store = await W.IdbStore.open(globalThis.indexedDB, JOURNAL_DB, { mode: 'open', journalId: c.journalId, witness: witnessFor(c.journalId), nonEmpty: true });
    return new W.ExposureJournal(store, { require: 'strict', requireWitness: true }); // a degraded head witness (rollback protection) also refuses signing: see journal-idb.ts
  } catch (e) {
    if (e instanceof W.JournalMissing) throw new RecoveryRequired('missing', e.message);
    if (e instanceof W.JournalIdentityMismatch) throw new RecoveryRequired('identity', e.message);
    if (e instanceof W.JournalRollback) throw new RecoveryRequired('rollback', e.message);
    if (e instanceof W.JournalCorrupt) throw new RecoveryRequired('corrupt', e.message);
    throw e; // storage unavailable, quota, … : not a recovery state, but nothing can be signed either
  }
}
export const isRecovery = (e: unknown): e is RecoveryRequired => e instanceof RecoveryRequired;
/** a content+identity validator for every import into THIS wallet's journal (a valid hash chain proves consistency, not ownership) */
export const validatorFor = (c: ExtConfig) => (entries: readonly W.JournalEntry[]): void => W.validateJournalContent(entries, { identity: needIdentity(c), journalId: c.journalId, account: c.account, requireInit: true });

export async function dropWitness(journalId: string): Promise<void> { await kvDelete(`witness:${journalId}`); }
export { W };
export type { Address, Hex };
