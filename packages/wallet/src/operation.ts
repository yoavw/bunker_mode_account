// The shared "what will the next operation be" logic: discovery of key states over the address book, choice of the signing key, selection and LIVE derivation of the
// replacement key, and prepare(). Used by BOTH shells (the CLI and the browser extension) so that none of it is implemented twice. It performs no prompting and prints nothing:
// the shells decide how to warn, confirm and display. No signature is requested here.
import type { Address } from 'viem';
import { Role, bunkerPathString, type BunkerKeyId, type Call, type GasSchedule } from '@bunker/core';
import { readKeyState, type Client } from './chain.ts';
import { discoverKeys, nextKeyIndex, type Discovery } from './discovery.ts';
import { AddressMismatch, type AddressBook } from './addressbook.ts';
import { prepare, PrepareError, type PreparedOperation } from './prepare.ts';
import type { ExposureJournal, KeyExposure } from './exposure.ts';
import type { ImplementationPolicy } from './implementation.ts';
import type { FeePolicy } from './estimate/index.ts';

const PATH_RE = /^m\/44'\/60'\/(\d+)'\/9999'\/(\d+)'\/(\d+)'\/(\d+)'\/(\d+)'$/;
type Derive = (id: BunkerKeyId) => Promise<Address>;

/**
 * Key discovery. `derive`: null = read-only (only addresses already known locally are checked, no device); a function = a path with no local association is derived LIVE on the
 * device (once per process, see AddressBook.derive). `forceLive` re-derives every path even if known (`--rederive`). `probeBeyondKnown` 'if-no-active' (ordinary operations) stops
 * probing past the last known index once an active key is known.
 */
export async function discoverWithBook(i: { client: Client; account: Address; chainId: number; family: number; index: number; book: AddressBook; derive: Derive | null; roles?: readonly number[]; forceLive?: boolean; onMismatch?: (e: AddressMismatch) => void; gap?: number }): Promise<Discovery> {
  return discoverKeys({
    client: i.client, account: i.account, chainId: i.chainId, family: i.family, index: i.index, gap: i.gap ?? 1, roles: i.roles, probeBeyondKnown: i.forceLive ? 'always' : 'if-no-active',
    // rotation walks the key index upwards, so the scan slides (gap rule) and also always checks every index this wallet already knows
    knownKeyIndices: (role) => Object.keys(i.book.known()).flatMap((p) => { const m = p.match(PATH_RE); return m && Number(m[1]) === i.family && Number(m[2]) === i.chainId && Number(m[3]) === i.index && Number(m[4]) === role ? [Number(m[5])] : []; }),
    deriveAddress: async (id) => {
      if (!i.forceLive) { const k = i.book.lookup(id); if (k) return k.address; }
      if (!i.derive) return null; // read-only discovery
      try { return await i.book.derive(id, i.derive); }
      catch (e) { if (e instanceof AddressMismatch && i.onMismatch) { i.onMismatch(e); return null; } throw e; }
    },
    eventsFromBlock: 0n,
  });
}

export class NoActiveKeyError extends Error {
  constructor(readonly role: number) { super(`no active ${role === Role.rotating ? 'rotating' : 'emergency'} key among the keys this wallet knows (and the next index). The local records may be STALE (another installation or the recovery tool advanced the account, or an index was skipped): search the device with a re-derivation (CLI: \`bunker keys list --rederive\`, add --scan-gap N to look further); for an exposed or lost key use the emergency/recovery flow`); this.name = 'NoActiveKeyError'; }
}

export interface PlanInput {
  client: Client; journal: ExposureJournal; book: AddressBook;
  /** the device: derive an address (live). Every NEW authorisation goes through it. */
  derive: Derive;
  /** called after a live derivation wrote a record (the shell persists its address records) */
  onRecord?: () => void | Promise<void>;
  account: Address; chainId: number; family: number; index: number; entryPoint?: Address; schedule: GasSchedule; implementations: ImplementationPolicy; fees?: FeePolicy;
  bundlerUrl?: string; lane?: bigint; gas?: { callGasLimit?: bigint; preVerificationGas?: bigint };
  role: number; signerKey?: number;
  /**
   * EXTERNAL SIGNING: the user names the authority that will authenticate this operation (it must be ACTIVE on chain). It need not be derivable by this wallet; the replacement is still derived
   * live through `derive`. The Signer is never asked to sign for it (signPrepared refuses a plan whose signer has no path); the plan is exported and the signature imported instead.
   */
  signerAddress?: Address;
  /** known external authorities (lower-case address → label) for labelling */
  knownExternal?: Readonly<Record<string, string | undefined>>;
  /** the application calls; may derive more keys through `derive` (e.g. `keys add`) */
  calls: (ctx: { nextIdx: number; derive: Derive; discovery: Discovery }) => Promise<Call[]>;
  /** the chosen signing key, BEFORE the replacement is derived: the shell may warn or refuse (e.g. an unresolved exposed key) by throwing */
  onChosen?: (info: { chosen: { id?: BunkerKeyId; address: Address }; exposure: KeyExposure | undefined; ledger: ReturnType<ExposureJournal['ledger']> }) => void | Promise<void>;
  /** the calls, BEFORE prepare (e.g. refuse a transfer to the submission EOA) */
  onCalls?: (calls: Call[]) => void | Promise<void>;
}
export interface Plan { prepared: PreparedOperation; chosen: { id?: BunkerKeyId; address: Address }; nextId: BunkerKeyId; nextAddr: Address; discovery: Discovery }

export async function prepareNextOperation(i: PlanInput): Promise<Plan> {
  await i.journal.sync();
  // EVERY new authorisation (replacement key, key added by `keys add`) is derived live on the device; one derivation per path per process, however many places ask for it
  const derive: Derive = async (id) => { const a = await i.book.derive(id, i.derive); await i.onRecord?.(); return a; };
  const d = await discoverWithBook({ client: i.client, account: i.account, chainId: i.chainId, family: i.family, index: i.index, book: i.book, derive: i.derive, roles: [i.role] });
  await i.onRecord?.();
  const active = d.keys.filter((k) => k.id.role === i.role && k.state === 1).sort((a, b) => a.id.key - b.id.key);
  const led = i.journal.ledger();
  let chosen: { id?: BunkerKeyId; address: Address };
  if (i.signerAddress) {
    // an explicitly named authority: derived keys of this wallet keep their path, anything else is path-less; its state is the authoritative keys() answer
    const want = i.signerAddress.toLowerCase(); const dk = d.keys.find((k) => k.address.toLowerCase() === want);
    const st = dk ? dk.state : await readKeyState(i.client, i.account, i.signerAddress);
    if (st !== 1) throw new PrepareError([`the named signing authority ${i.signerAddress} is not active on this account (on-chain state ${String(st)})`]);
    chosen = dk ? { id: dk.id, address: dk.address } : { address: i.signerAddress };
  } else {
    const chosenKey = i.signerKey !== undefined ? active.find((k) => k.id.key === i.signerKey) : active[0];
    if (!chosenKey) throw new NoActiveKeyError(i.role);
    chosen = { id: chosenKey.id, address: chosenKey.address };
  }
  await i.onChosen?.({ chosen, exposure: led.keys.get(chosen.address.toLowerCase()), ledger: led });
  const idx = nextKeyIndex(d, i.role, led);
  const nextId: BunkerKeyId = { family: i.family, chainId: i.chainId, index: i.index, role: i.role as 0 | 1, key: idx };
  const nextAddr = await derive(nextId); // ALWAYS live on the device in this session, never taken from a record
  const calls = await i.calls({ nextIdx: idx, derive, discovery: d });
  await i.onCalls?.(calls);
  // every address this wallet has derived counts as controlled, so the lock-out check sees the emergency key even though only one role was scanned
  const controlled = [...new Set([...d.keys.map((k) => k.address), nextAddr, ...Object.values(i.book.known()), ...i.book.liveAddresses()])];
  const prepared = await prepare({
    client: i.client, journal: i.journal, account: i.account, chainId: i.chainId, entryPoint: i.entryPoint, schedule: i.schedule, implementations: i.implementations,
    signer: chosen, next: { id: nextId, address: nextAddr }, controlled, calls, lane: i.lane ?? 0n, fees: i.fees, gas: i.gas, bundlerUrl: i.bundlerUrl,
    knownKeys: i.book.all(), provenanceOf: (a) => i.book.ofAddress(a)?.provenance, knownExternal: { ...i.book.externals(), ...i.knownExternal },
  });
  return { prepared, chosen, nextId, nextAddr, discovery: d };
}
export { bunkerPathString };
