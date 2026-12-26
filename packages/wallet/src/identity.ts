// The identity of one wallet installation and the validation of a journal against it. A valid hash chain proves only that a journal is internally consistent: it says nothing about
// whose journal it is or whether it is authentic. Identity is therefore checked separately, field by field.
import { sha256, toBytes, isAddress, isHex, type Address, type Hex } from 'viem';
import type { Client } from './chain.ts';
import { canonical, type JournalEntry } from './journal.ts';
import { opHash } from './userop.ts';
import { JOURNAL_FORMAT } from './exposure.ts';

/**
 * What a wallet installation IS (immutable once the wallet is initialised). The chain is identified by its id AND its genesis hash (two development chains, or a chain reset, can share a chain id).
 * `implementations` is the explicit allowlist of account implementations the user pinned at initialisation: an implementation is never trusted because a factory reports it afterwards.
 * The account address is bound later, once, when the account is deployed (an `account.bound` journal entry).
 */
export interface WalletBinding { v: 1; chainId: number; genesisHash: Hex; entryPoint: Address; factory: Address; family: number; index: number; signer: string; implementations: Address[] }
export const walletIdOf = (i: WalletBinding): string => sha256(toBytes(canonical({ ...i, implementations: i.implementations.map((a) => a.toLowerCase()).sort(), factory: i.factory.toLowerCase(), entryPoint: i.entryPoint.toLowerCase() })), 'hex').slice(2);

export class ChainIdentityMismatch extends Error { constructor(m: string) { super(m); this.name = 'ChainIdentityMismatch'; } }
/** The chain as the RPC actually reports it (not as a form says). */
export async function readChainAnchor(client: Client): Promise<{ chainId: number; genesisHash: Hex }> {
  const chainId = await client.getChainId();
  const g = await client.getBlock({ blockNumber: 0n });
  if (!g?.hash) throw new Error('the RPC did not return a genesis block hash');
  return { chainId, genesisHash: g.hash };
}
/** Refuse to use an RPC that is not the chain this wallet is bound to. */
export async function assertChainAnchor(client: Client, expected: { chainId: number; genesisHash: Hex }): Promise<void> {
  const a = await readChainAnchor(client);
  if (a.chainId !== expected.chainId) throw new ChainIdentityMismatch(`the RPC reports chain id ${a.chainId}, this wallet is bound to chain ${expected.chainId}`);
  if (a.genesisHash.toLowerCase() !== expected.genesisHash.toLowerCase()) throw new ChainIdentityMismatch(`the RPC's genesis block ${a.genesisHash} is not this wallet's chain (${expected.genesisHash}): a different network, or a chain that was reset, uses the same chain id`);
}

export const journalInitData = (identity: WalletBinding, journalId: string) => ({ v: 1, journalId, walletId: walletIdOf(identity), identity });

export class JournalInvalid extends Error { constructor(readonly reasons: string[]) { super(`the journal is not valid for this wallet: ${reasons.slice(0, 6).join('; ')}${reasons.length > 6 ? `; … (${reasons.length} problems)` : ''}`); this.name = 'JournalInvalid'; } }

const addr = (x: unknown): boolean => typeof x === 'string' && isAddress(x, { strict: false });
const hex = (x: unknown, bytes?: number): boolean => typeof x === 'string' && isHex(x) && (bytes === undefined || x.length === 2 + bytes * 2);
const int = (x: unknown): boolean => typeof x === 'number' && Number.isInteger(x) && x >= 0;
const big = (x: unknown): boolean => typeof x === 'bigint' && x >= 0n;
const bool = (x: unknown): boolean => typeof x === 'boolean';
const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const FIELD_BIG = ['nonce', 'callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'maxFeePerGas', 'maxPriorityFeePerGas'];
const fieldsOk = (f: unknown): boolean => obj(f) && addr(f.sender) && hex(f.callData) && FIELD_BIG.every((k) => big(f[k])) && (f.factory === undefined || (addr(f.factory) && hex(f.factoryData)));

type Check = (d: Record<string, unknown>) => string | undefined;
const need = (...c: Array<[string, (x: unknown) => boolean]>): Check => (d) => { for (const [k, f] of c) if (!f(d[k])) return `field "${k}" is missing or malformed`; return undefined; };
const opt = (f: (x: unknown) => boolean) => (x: unknown) => x === undefined || f(x);
const SCHEMA: Record<string, Check> = {
  'journal.init': need(['journalId', (x) => typeof x === 'string' && x.length >= 16], ['walletId', (x) => hex(`0x${x as string}`, 32)], ['identity', obj]),
  'account.bound': need(['account', addr]),
  // an id-less reservation (`external: true`, journal format 2) carries no derivation fields; a derived one must carry all of them
  'key.reserved': (d) => (d.external === true ? need(['address', addr], ['forOp', opt((x) => hex(x, 32))])(d) : need(['address', addr], ['role', int], ['family', int], ['index', int], ['key', int], ['chainId', int], ['forOp', opt((x) => hex(x, 32))])(d)),
  'key.released': need(['address', addr]),
  'op.prepared': need(['userOpHash', (x) => hex(x, 32)], ['sender', addr], ['nonce', big], ['chainId', int], ['signer', addr], ['next', addr], ['fields', fieldsOk], ['entryPoint', addr]),
  'sign.intent': need(['userOpHash', (x) => hex(x, 32)], ['signer', addr]),
  'sign.cancelled': need(['userOpHash', (x) => hex(x, 32)], ['signer', addr]),
  'sign.error': need(['userOpHash', (x) => hex(x, 32)]),
  'sign.unusable': need(['userOpHash', (x) => hex(x, 32)], ['signer', addr], ['recovered', opt(addr)]),
  'op.signed': need(['userOpHash', (x) => hex(x, 32)], ['signer', addr], ['signature', (x) => hex(x) && (x as string).length >= 2 + 65 * 2], ['fields', fieldsOk]),
  'op.abandoned': need(['userOpHash', (x) => hex(x, 32)]),
  'submit.attempt': need(['userOpHash', (x) => hex(x, 32)], ['channel', (x) => typeof x === 'string'], ['txHash', opt((x) => hex(x, 32))], ['outerNonce', opt(int)], ['raw', opt((x) => hex(x))], ['from', opt(addr)], ['to', opt(addr)], ['chainId', opt(int)], ['endpoint', opt((x) => typeof x === 'string')]),
  'submit.result': need(['userOpHash', (x) => hex(x, 32)], ['channel', (x) => typeof x === 'string'], ['ok', bool]),
  'eoa.tx.attempt': need(['txHash', (x) => hex(x, 32)], ['from', addr], ['nonce', int], ['chainId', int], ['purpose', (x) => typeof x === 'string'], ['to', addr], ['raw', opt((x) => hex(x))], ['value', opt(big)], ['dataHash', opt((x) => hex(x, 32))], ['endpoint', opt((x) => typeof x === 'string')]),
  'eoa.tx.resend': need(['txHash', (x) => hex(x, 32)], ['endpoint', opt((x) => typeof x === 'string')]),
  'eoa.tx.result': need(['txHash', (x) => hex(x, 32)], ['ok', bool], ['endpoint', opt((x) => typeof x === 'string')]),
  'chain.included': need(['userOpHash', (x) => hex(x, 32)], ['block', big], ['success', bool]),
  'chain.bundle_reverted': need(['userOpHash', (x) => hex(x, 32)]),
  'chain.reorged': need(['userOpHash', (x) => hex(x, 32)]),
  'key.retired_observed': need(['address', addr], ['block', opt(big)]),
  'key.retired_final': need(['address', addr]),
  'key.retirement_reverted': need(['address', addr], ['block', opt(big)]),
  'account.implementation': need(['account', opt(addr)], ['recognized', bool]),
  // ---- journal format 2 (additive; see JOURNAL_FORMAT in exposure.ts)
  'journal.format': need(['v', (x) => int(x) && (x as number) >= 2]),
  'authority.registered': need(['address', addr], ['origin', (x) => x === 'external' || x === 'recovery-key' || x === 'discovered'], ['label', opt((x) => typeof x === 'string' && x.length <= 64)], ['account', opt(addr)], ['forOp', opt((x) => hex(x, 32))], ['backupVerified', opt(bool)], ['note', opt((x) => typeof x === 'string' && x.length <= 256)]),
  'export.recorded': need(['kind', (x) => x === 'keystore' || x === 'raw'], ['source', (x) => x === 'software-derived' || x === 'recovery-key'], ['address', addr], ['account', opt(addr)], ['role', opt((x) => typeof x === 'string')], ['path', opt((x) => typeof x === 'string')], ['verified', bool]),
};
/** every entry type of journal FORMAT 1 (the set an implementation from before the recovery-preparation work understands); format-2 additions are listed in `FORMAT2_TYPES` */
export const FORMAT2_TYPES: ReadonlySet<string> = new Set(['journal.format', 'authority.registered', 'export.recorded']);
export const JOURNAL_V1_TYPES: readonly string[] = Object.keys(SCHEMA).filter((t) => !FORMAT2_TYPES.has(t));

/**
 * Validate the CONTENT of a journal (the hash chain is checked separately by verifyChain): every entry type must be one this version understands with well-formed fields, every operation's
 * hash must be the EntryPoint hash of its own fields, and everything that names a chain, EntryPoint or account must match this wallet. Unknown entry types are refused (an importer must
 * not carry events it cannot interpret). A journal that fails is refused entirely; nothing is partially imported.
 */
export function validateJournalContent(entries: readonly JournalEntry[], expect: { identity?: WalletBinding; journalId?: string; account?: Address; requireInit?: boolean; /** simulate an OLDER implementation (compatibility tests, downgrade tooling): only these record types are understood */ acceptTypes?: ReadonlySet<string> }): void {
  const bad: string[] = [];
  const walletId = expect.identity ? walletIdOf(expect.identity) : undefined;
  let account = expect.account?.toLowerCase();
  const opHashes = new Set<string>();
  let fmt = 1;
  entries.forEach((e, i) => {
    const at = `entry ${i} (${e.type})`;
    const check = SCHEMA[e.type];
    if (!check || (expect.acceptTypes && !expect.acceptTypes.has(e.type))) { bad.push(`${at}: unknown entry type`); return; }
    const d = e.data;
    if (!obj(d)) { bad.push(`${at}: no data`); return; }
    const m = check(d); if (m) { bad.push(`${at}: ${m}`); return; }
    if (e.type === 'journal.format') { if ((d.v as number) > JOURNAL_FORMAT) { bad.push(`${at}: journal format ${String(d.v)} is newer than this implementation understands (${JOURNAL_FORMAT})`); return; } fmt = Math.max(fmt, d.v as number); }
    else if (FORMAT2_TYPES.has(e.type) || (e.type === 'key.reserved' && d.external === true)) { if (fmt < 2) bad.push(`${at}: a format-2 record without a preceding journal.format marker`); }
    if (e.type === 'journal.init') {
      if (i !== 0) bad.push(`${at}: an init entry that is not the first entry`);
      if (expect.journalId && d.journalId !== expect.journalId) bad.push(`${at}: journal identity ${String(d.journalId)} is not this wallet's journal (${expect.journalId})`);
      if (walletId && d.walletId !== walletId) bad.push(`${at}: the journal belongs to a different wallet (chain, genesis, EntryPoint, factory, derivation or signer differ)`);
      else if (obj(d.identity) && d.walletId !== walletIdOf(d.identity as unknown as WalletBinding)) bad.push(`${at}: the init entry's wallet id does not match its own identity`);
    }
    if (e.type === 'account.bound') { const a = String(d.account).toLowerCase(); if (account && a !== account) bad.push(`${at}: account ${d.account} is not this wallet's account`); account ??= a; }
    if (expect.identity) {
      const id = expect.identity;
      if (e.type === 'op.prepared') {
        if (d.chainId !== id.chainId) bad.push(`${at}: chain ${String(d.chainId)}, this wallet is on ${id.chainId}`);
        if (String(d.entryPoint).toLowerCase() !== id.entryPoint.toLowerCase()) bad.push(`${at}: EntryPoint ${String(d.entryPoint)} is not ${id.entryPoint}`);
        if (account && String(d.sender).toLowerCase() !== account) bad.push(`${at}: sender ${String(d.sender)} is not this wallet's account`);
        try { if (opHash(d.fields as never, id.chainId, id.entryPoint).toLowerCase() !== String(d.userOpHash).toLowerCase()) bad.push(`${at}: the operation hash is not the hash of its own fields`); } catch { bad.push(`${at}: the operation fields cannot be hashed`); }
        opHashes.add(String(d.userOpHash).toLowerCase());
      }
      if (e.type === 'key.reserved' && d.external !== true && (d.chainId !== id.chainId || d.family !== id.family || d.index !== id.index)) bad.push(`${at}: reservation for chain ${String(d.chainId)} family ${String(d.family)} index ${String(d.index)}, this wallet is chain ${id.chainId} family ${id.family} index ${id.index}`);
      if (e.type === 'submit.attempt' && d.chainId !== undefined && d.chainId !== id.chainId) bad.push(`${at}: outer transaction for chain ${String(d.chainId)}`);
      if (e.type === 'eoa.tx.attempt' && d.chainId !== id.chainId) bad.push(`${at}: transaction for chain ${String(d.chainId)}`);
    }
    if (e.type === 'op.signed' && expect.identity) { try { if (opHash(d.fields as never, expect.identity.chainId, expect.identity.entryPoint).toLowerCase() !== String(d.userOpHash).toLowerCase()) bad.push(`${at}: the signed operation's hash is not the hash of its fields`); } catch { bad.push(`${at}: the signed operation's fields cannot be hashed`); } }
  });
  for (const e of entries) { const d = e.data as Record<string, unknown> | undefined; if (d && ['sign.intent', 'op.signed', 'submit.attempt'].includes(e.type) && !opHashes.has(String(d.userOpHash).toLowerCase()) && expect.identity) bad.push(`entry ${e.seq} (${e.type}): refers to an operation that was never prepared in this journal`); }
  if (expect.requireInit && entries[0]?.type !== 'journal.init') bad.push('the journal does not start with an init entry: it is not a journal of an extension wallet');
  if (bad.length) throw new JournalInvalid(bad);
}
