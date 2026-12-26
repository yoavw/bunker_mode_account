// Authority discovery (decision D12, R0 sections 8.2 and 13). The contract keeps NO enumerable set of active authorities, so discovery is
//   (1) enumeration: KeyAuthorized / KeyRetired / ERC-1967 Upgraded logs of the ACCOUNT in chunked, adaptive eth_getLogs ranges from the account creation block
//       (factory AccountCreated log, or a user-supplied block; archive access is not assumed: a range the provider cannot serve is recorded as FAILED), then
//   (2) confirmation: keys(address) for every address ever mentioned, ALL at ONE pinned block.
// The result NEVER claims completeness unconditionally and NO field can make a successful scan look like proof that no unknown authority exists:
//   * `unknownAuthoritiesPossible` is ALWAYS true (a log scan cannot prove the absence of authorities it did not see),
//   * `observedGaps` lists what was OBSERVED to be missing (failed ranges, uncovered ranges, endpoint disagreements); `conditions` lists what any result
//     ASSUMES even when no gap was observed (log completeness of the RPC, implementation history/semantics, canonicality, EVM event semantics),
//   * `completeness` is 'incomplete' (a gap or problem was observed) or 'conditional' (none observed, still conditional on `conditions`): there is no other value,
//   * after discovery the pinned block is re-read from every configured endpoint and compared with the hash recorded at pin time: `canonicality` is
//     'verified-at-time' (same hash NOW: not finality), 'reorged' (a different hash: the result is unusable for decisions) or 'unresolved' (the re-check failed:
//     an open verification condition, never an implicit success).
// Labels (derivation paths, descriptor hints) only widen what is examined and attach names; they never narrow it and never prove non-exposure.
import type { Address, Hex } from 'viem';
import { addressTopic, decodeAccountCreated, decodeKeyEvent, decodeKeyState, decodeUpgradedEvent, encodeKeys, TOPICS } from './abi.ts';
import { RecoveryError } from './errors.ts';
import { sameAddress } from './hex.ts';
import { classifyImplementation } from './implementation.ts';
import type { ClassifyOptions, ImplementationReport } from './implementation.ts';
import { ChainReader, RpcError } from './rpc.ts';
import { isStateUnavailableMessage, retryIfImplementationStateUnavailable, throwIfStateUnavailable, withSnapshot } from './snapshot.ts';
import type { Disagreement, LogEntry, SecondaryFailure } from './rpc.ts';
import { enumerateRange, bunkerPathString } from './authority.ts';
import type { BunkerKeyId, DerivationRange } from './authority.ts';

export interface BlockRange { from: bigint; to: bigint }
export interface FailedRange extends BlockRange { error: string; purpose: 'account-logs' | 'creation-search' }
export type KeyState = 0 | 1 | 2;
export interface DerivedLabel { id: BunkerKeyId; path: string }
export interface AuthorityRecord {
  address: Address;
  /** keys(address) at the pinned block; null = unreadable */
  state: KeyState | null; stateError?: string;
  inLogs: boolean; authorizedAtBlock?: bigint; retiredAtBlock?: bigint;
  sources: ('log' | 'hint' | 'derivation-scan')[];
  paths: DerivedLabel[];
  /** set when the logs and the state disagree, or an active authority is absent from the logs */
  contradiction?: string;
}
export interface UpgradeEvidence { block: bigint; logIndex: number; implementation: Address; transactionHash: Hex; role: 'initial' | 'upgrade' | 'unclassified' }
export interface ImplementationChangeEvidence {
  upgradedEvents: UpgradeEvidence[];
  creationImplementation: Address | null;      // from the factory AccountCreated log
  currentImplementation: Address | null;       // ERC-1967 slot at the pinned block
  /** an upgrade event beyond the initial one, or current != creation implementation, or an Upgraded event that cannot be classified */
  upgradeEvidence: boolean;
  initialEventSeen: boolean;
}
export interface DiscoveryOptions {
  account: Address; factory?: Address;
  /** user-supplied block to start from (e.g. from a descriptor or a block explorer): used instead of the factory log */
  fromBlock?: bigint;
  /** where to start looking for the factory AccountCreated log (default 0) */
  creationSearchFrom?: bigint;
  /** the block all keys() reads are pinned to: a number, or a tag resolved ONCE to a number (default 'latest') */
  pin?: bigint | 'latest' | 'safe' | 'finalized';
  classify?: ClassifyOptions;
  /** getLogs chunking: `initial` default = the whole range in one request; halved on any error down to `min` (default 16 blocks); at most `maxRequests` (default 2000) */
  chunk?: { initial?: bigint; min?: bigint; maxRequests?: number };
  /** addresses to examine in addition to the logs (descriptor authority records, expected-address lists): labels/hints only */
  hints?: readonly { address: Address; source: string }[];
  /** bounded derivation scan: `derive` returns the ADDRESS of a path (hardware/mnemonic callback); never secrets */
  derivation?: { derive: (id: BunkerKeyId) => Promise<Address | null> | Address | null; range: DerivationRange; max?: number };
  /** R4b: an earlier result of THIS account: its log scan is continued INCREMENTALLY from its pinned block (if that block is still canonical; otherwise everything is scanned again) and the states are re-read at a fresh block */
  resume?: DiscoveryResult;
}
export type Canonicality = 'verified-at-time' | 'reorged' | 'unresolved';
export interface ObservedGaps {
  failedRanges: FailedRange[];
  /** parts of [creation block, pinned block] not covered by a successful log read (a superset of the failed ranges of the account scan) */
  uncoveredRanges: BlockRange[];
  rpcDisagreements: Disagreement[];
}
export interface Condition { id: 'rpc-log-completeness' | 'implementation-history' | 'canonicality' | 'evm-event-semantics' | 'scope' | 'scan-start' | 'other'; text: string }
export interface DiscoveryResult {
  account: Address; pinnedBlock: { number: bigint; hash: Hex; requested: string; /** legacy view of `canonicality`: true = verified-at-time, false = reorged, null = unresolved */ hashStillCanonical: boolean | null };
  /** re-validation of the pinned block after discovery (see the header); `detail` says what each endpoint answered */
  canonicality: Canonicality; canonicalityDetail: { primary: string; secondary?: string };
  /** false unless canonicality is 'verified-at-time': a reorged or unverified pin must not drive any decision */
  usableForDecisions: boolean;
  implementation: ImplementationReport;
  creation: { block: bigint; source: 'user' | 'factory-log' | 'assumed-genesis'; implementation: Address | null };
  authorities: AuthorityRecord[];
  coveredRanges: BlockRange[]; failedRanges: FailedRange[];
  implementationChangeEvidence: ImplementationChangeEvidence;
  derivation?: { scanned: number; skipped: number; notInLogs: Address[] };
  /** `outcome`: `not-configured` (no second endpoint), `agreed`, `unavailable` (the second endpoint failed to answer a cross-check: NOT a disagreement) or `disagreement` (it ANSWERED differently: conflicting chain observations are never silently overridden). */
  crossCheck: { enabled: boolean; /** optional only for results built by older callers/fixtures: `crossOutcome()` derives it */ outcome?: 'not-configured' | 'agreed' | 'unavailable' | 'disagreement'; disagreements: Disagreement[]; secondaryFailures: SecondaryFailure[] };
  /** what was OBSERVED to be missing; empty lists do NOT mean completeness */
  observedGaps: ObservedGaps;
  /** the assumptions every result depends on (also when no gap was observed) */
  conditions: Condition[];
  /** the texts of `conditions` (kept for display) */
  assumptions: string[]; incompleteReasons: string[];
  /** ALWAYS true: a log scan never proves that no unknown authority exists */
  unknownAuthoritiesPossible: true;
  completeness: 'incomplete' | 'conditional';
  statement: string; requests: number;
}

const STANDARD_CONDITIONS: Condition[] = [
  { id: 'rpc-log-completeness', text: 'the RPC endpoint(s) returned ALL matching logs for every range reported as covered (log completeness cannot be proven; a pruned or truncating provider is not detectable except through cross-checking a second endpoint)' },
  { id: 'implementation-history', text: 'the recognized implementation interpreted authorization state for the whole history (an earlier implementation may have changed state without the expected events or with other semantics)' },
  { id: 'canonicality', text: 'the pinned block is part of the canonical chain: it was re-read after discovery, but a latest-block pin is not final and a later reorganization can change the result' },
  { id: 'evm-event-semantics', text: 'the EVM emitted KeyAuthorized/KeyRetired/Upgraded only for the matching state changes, as the recognized implementation specifies (a different implementation, delegatecall or proxy behaviour could change state without the expected events)' },
  { id: 'scope', text: 'keys(address)==0 proves nothing about off-chain disclosure or earlier signatures; an address never mentioned by a log and not examined is not covered by this result' },
];
const sub = (from: bigint, to: bigint, cov: BlockRange[]): BlockRange[] => {
  const out: BlockRange[] = []; let a = from;
  for (const r of mergeRanges(cov)) { if (r.to < a) continue; if (r.from > to) break; if (r.from > a) out.push({ from: a, to: r.from - 1n }); a = r.to + 1n; if (a > to) break; }
  if (a <= to) out.push({ from: a, to });
  return out;
};
const mergeRanges = (rs: BlockRange[]): BlockRange[] => {
  const s = [...rs].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0)); const out: BlockRange[] = [];
  for (const r of s) { const l = out[out.length - 1]; if (l && r.from <= l.to + 1n) { if (r.to > l.to) l.to = r.to; } else out.push({ ...r }); }
  return out;
};

class Budget { used = 0; constructor(readonly max: number) {} take(): boolean { return ++this.used <= this.max; } }

/** adaptive, chunked log scan of [from, to]: halves the chunk on ANY error until `min`, then records the sub-range as failed; the reduced chunk size is kept. */
export async function scanLogRanges(reader: ChainReader, base: { address: Address; topics: (Hex | Hex[] | null)[] }, from: bigint, to: bigint, purpose: FailedRange['purpose'],
  cfg: { initial?: bigint; min: bigint; budget: Budget }): Promise<{ logs: LogEntry[]; covered: BlockRange[]; failed: FailedRange[] }> {
  const logs: LogEntry[] = []; const covered: BlockRange[] = []; const failed: FailedRange[] = [];
  let chunk = cfg.initial === undefined ? to - from + 1n : cfg.initial < 1n ? 1n : cfg.initial; let a = from;
  while (a <= to) {
    const end = a + chunk - 1n > to ? to : a + chunk - 1n;
    if (!cfg.budget.take()) { failed.push({ from: a, to, error: 'request budget exhausted', purpose }); break; }
    try {
      const got = await reader.getLogs({ ...base, fromBlock: a, toBlock: end });
      for (const l of got) if (l.blockNumber < a || l.blockNumber > end || !sameAddress(l.address, base.address) || l.removed) throw new RpcError('invalid-response', 'a log outside the requested range or address (or a removed log) was returned');
      logs.push(...got); covered.push({ from: a, to: end }); a = end + 1n;
    } catch (e) {
      const span = end - a + 1n;
      if (span > cfg.min) { chunk = span / 2n < cfg.min ? cfg.min : span / 2n; continue; }
      failed.push({ from: a, to: end, error: e instanceof Error ? e.message.slice(0, 200) : 'error', purpose }); a = end + 1n;
    }
  }
  return { logs, covered: mergeRanges(covered), failed };
}

export async function discoverAuthorities(reader: ChainReader, o: DiscoveryOptions): Promise<DiscoveryResult> {
  const budget = new Budget(o.chunk?.maxRequests ?? 2000);
  const cfg = { ...(o.chunk?.initial !== undefined ? { initial: o.chunk.initial } : {}), min: o.chunk?.min ?? 16n, budget };
  const requested = typeof o.pin === 'bigint' ? `block ${o.pin}` : (o.pin ?? 'latest');
  // R4b: EVENT ENUMERATION and STATE VERIFICATION are separate. The logs are scanned up to a head; the states are then verified at a FRESH block after an incremental scan of what happened meanwhile.
  // Only an explicit block number (or the safe/finalized tags) fixes the verification block; the default (`latest`) always verifies at a fresh snapshot, so a long scan on a node that keeps only recent state works.
  const floating = o.pin === undefined || o.pin === 'latest';
  const head0 = await reader.getBlock(o.pin ?? 'latest');
  let pinned = head0.number; let pinBlock = head0;
  const resume = o.resume && o.resume.account.toLowerCase() === o.account.toLowerCase() && o.resume.creation.block <= head0.number
    && (await reader.getBlock(o.resume.pinnedBlock.number).then((b) => b.hash.toLowerCase() === o.resume!.pinnedBlock.hash.toLowerCase(), () => false)) ? o.resume : undefined;
  const conditions: Condition[] = [...STANDARD_CONDITIONS]; const reasons: string[] = []; const failedRanges: FailedRange[] = [];

  // ---- creation block --------------------------------------------------------------------------------------------------------------
  let creation: DiscoveryResult['creation'];
  if (resume) { creation = resume.creation; for (const c of resume.conditions) if (!conditions.some((x) => x.id === c.id && x.text === c.text)) conditions.push(c); failedRanges.push(...resume.failedRanges); }
  else if (o.fromBlock !== undefined) {
    if (o.fromBlock > pinned) throw new RecoveryError('bad-range', 'fromBlock is after the pinned block');
    creation = { block: o.fromBlock, source: 'user', implementation: null };
    conditions.push({ id: 'scan-start', text: `the scan starts at the user-supplied block ${o.fromBlock}: events before it are not covered` });
  } else if (o.factory) {
    const s = await scanLogRanges(reader, { address: o.factory, topics: [TOPICS.AccountCreated, addressTopic(o.account)] }, o.creationSearchFrom ?? 0n, pinned, 'creation-search', cfg);
    failedRanges.push(...s.failed);
    const created = s.logs.map((l) => ({ l, d: decodeAccountCreated(l) })).filter((x) => x.d && sameAddress(x.d.account, o.account)).sort((x, y) => (x.l.blockNumber < y.l.blockNumber ? -1 : x.l.blockNumber > y.l.blockNumber ? 1 : x.l.logIndex - y.l.logIndex));
    if (created.length > 0) {
      creation = { block: created[0]!.l.blockNumber, source: 'factory-log', implementation: created[0]!.d!.implementation };
      if (created.length > 1) conditions.push({ id: 'other', text: 'the factory emitted AccountCreated for this account more than once (unexpected); the earliest is used' });
    } else {
      creation = { block: o.creationSearchFrom ?? 0n, source: 'assumed-genesis', implementation: null };
      reasons.push(s.failed.length ? 'the factory log search failed for part of the range, so the account creation block is unknown' : 'the factory emitted no AccountCreated log for this account: the creation block and initial implementation are not established (wrong factory, or another deployment path)');
    }
  } else {
    creation = { block: 0n, source: 'assumed-genesis', implementation: null };
    conditions.push({ id: 'scan-start', text: 'no factory and no from-block were given: the whole chain history is scanned from block 0 and the initial implementation is taken from the first Upgraded event' });
  }
  if (failedRanges.length) reasons.push(`${failedRanges.length} log range(s) could not be fetched`);

  // ---- account logs: ingestion shared by the first scan and every incremental scan ----------------------------------------------------------------
  const topic0 = [TOPICS.KeyAuthorized, TOPICS.KeyRetired, TOPICS.Upgraded];
  const seenLog = new Set<string>(); const byAddr = new Map<string, AuthorityRecord>(); const upgraded: UpgradeEvidence[] = [];
  const touch = (a: Address, src: AuthorityRecord['sources'][number]): AuthorityRecord => {
    const k = a.toLowerCase(); let r = byAddr.get(k);
    if (!r) { r = { address: a, state: null, inLogs: false, sources: [], paths: [] }; byAddr.set(k, r); }
    if (!r.sources.includes(src)) r.sources.push(src);
    return r;
  };
  let covered: BlockRange[] = []; const scanFailed: FailedRange[] = [];
  if (resume) {
    for (const r of resume.authorities) { const n = touch(r.address, r.sources[0] ?? 'log'); n.sources = [...r.sources]; n.inLogs = r.inLogs; n.paths = [...r.paths]; if (r.authorizedAtBlock !== undefined) n.authorizedAtBlock = r.authorizedAtBlock; if (r.retiredAtBlock !== undefined) n.retiredAtBlock = r.retiredAtBlock; }
    for (const u of resume.implementationChangeEvidence.upgradedEvents) upgraded.push({ ...u });
    covered = mergeRanges(resume.coveredRanges); scanFailed.push(...resume.failedRanges.filter((f) => f.purpose === 'account-logs'));
  }
  const ingest = (logs: LogEntry[]): void => {
    const sorted = [...logs].sort((x, y) => (x.blockNumber < y.blockNumber ? -1 : x.blockNumber > y.blockNumber ? 1 : x.logIndex - y.logIndex));
    for (const l of sorted) {
      const id = `${l.blockHash}/${l.logIndex}`; if (seenLog.has(id)) continue; seenLog.add(id);
      const t0 = l.topics[0]?.toLowerCase();
      if (t0 === TOPICS.Upgraded) { const impl = decodeUpgradedEvent(l); if (impl) upgraded.push({ block: l.blockNumber, logIndex: l.logIndex, implementation: impl, transactionHash: l.transactionHash, role: 'unclassified' }); else reasons.push('a malformed Upgraded log was returned'); continue; }
      const ev = decodeKeyEvent(l);
      if (!ev) { reasons.push('a malformed key event log was returned'); continue; }
      const r = touch(ev.key, 'log'); r.inLogs = true;
      if (ev.kind === 'authorized' && r.authorizedAtBlock === undefined) r.authorizedAtBlock = l.blockNumber;
      if (ev.kind === 'retired') r.retiredAtBlock = l.blockNumber;
    }
  };
  let scannedTo = resume ? resume.pinnedBlock.number : creation.block - 1n;
  const scanUpTo = async (to: bigint): Promise<void> => {
    if (to <= scannedTo) return;
    const from = scannedTo + 1n; const s = await scanLogRanges(reader, { address: o.account, topics: [topic0] }, from, to, 'account-logs', cfg);
    ingest(s.logs); covered = mergeRanges([...covered, ...s.covered]); scanFailed.push(...s.failed); scannedTo = to;
  };
  await scanUpTo(pinned);

  // ---- hints and derivation scan (labels; reading their keys() is part of the verification below) -----------------------------------------------------
  for (const h of o.hints ?? []) touch(h.address, 'hint');
  let derivationSummary: DiscoveryResult['derivation'];
  if (o.derivation) {
    let scanned = 0, skipped = 0;
    for (const id of enumerateRange(o.derivation.range, o.derivation.max)) {
      const a = await o.derivation.derive(id);
      if (!a) { skipped++; continue; }
      scanned++;
      const r = touch(a, 'derivation-scan'); r.paths.push({ id, path: bunkerPathString(id) });
    }
    derivationSummary = { scanned, skipped, notInLogs: [] };
  }

  // ---- authoritative states at a FRESH snapshot (R4b) -------------------------------------------------------------------------------------------------
  // The events are scanned up to the fresh block first (incrementally, the part that happened since the long scan began), then keys() of every address are read at THAT block. When the node no longer serves
  // the state of the block (non-archive), the snapshot is discarded and a newer one is taken (bounded); nothing is read "at latest" outside the snapshot.
  let implementation!: ImplementationReport; let results!: Awaited<ReturnType<ChainReader['callMany']>>; let records: AuthorityRecord[] = []; let stateRetries: string[] = [];
  const verifyAt = async (): Promise<void> => {
    records = [...byAddr.values()];
    implementation = await classifyImplementation(reader, o.account, pinned, o.classify);
    if (floating) retryIfImplementationStateUnavailable(implementation);
    results = await reader.callMany(records.map((r) => ({ to: o.account, data: encodeKeys(r.address) })), pinned);
    if (floating) throwIfStateUnavailable(results);
  };
  if (floating) {
    const run = await withSnapshot(reader, async (snap) => {
      if (snap.number < scannedTo) { pinned = scannedTo; pinBlock = await reader.getBlock(scannedTo); }   // a lagging node: verify at the block already scanned
      else { await scanUpTo(snap.number); pinned = snap.number; pinBlock = { ...head0, number: snap.number, hash: snap.hash }; }
      await verifyAt();
    }, { recheckCanonical: false, attempts: 5 });
    stateRetries = run.discarded.map((d) => `block ${d.block}: ${d.raw.slice(0, 160)}`);
  } else await verifyAt();
  if (stateRetries.length) conditions.push({ id: 'other', text: `the node no longer served the state of ${stateRetries.length} earlier snapshot block(s) (a node that keeps only recent state); the state was read again at a fresh block` });
  failedRanges.push(...scanFailed.filter((f) => !failedRanges.some((x) => x.from === f.from && x.to === f.to && x.purpose === f.purpose)));
  if (scanFailed.length) reasons.push(`${scanFailed.length} account log range(s) could not be fetched`);
  if (implementation.classification !== 'trusted-current') reasons.push(`the current implementation is classified "${implementation.classification}": key states cannot be interpreted with the Bunker rules`);
  const wanted = creation.block <= pinned ? [{ from: creation.block, to: pinned }] : [];
  const fullyCovered = wanted.length === 0 || (covered.length === 1 && covered[0]!.from === creation.block && covered[0]!.to >= pinned);
  if (!fullyCovered && scanFailed.length === 0) reasons.push('the covered ranges do not span the whole history');
  // classify the Upgraded events: the earliest one at the creation point is the proxy constructor's initial event
  let initialEventSeen = false;
  if (upgraded.length) {
    const first = upgraded[0]!;
    const isInitial = creation.source === 'factory-log' ? first.block === creation.block : creation.source === 'user' ? first.block === creation.block : true;
    for (const u of upgraded) u.role = 'unclassified';
    if (isInitial) { first.role = 'initial'; initialEventSeen = true; for (const u of upgraded.slice(1)) u.role = 'upgrade'; }
  }
  const upgradeEvents = upgraded.filter((u) => u.role !== 'initial');
  const currentImplementation = implementation.implementation;
  const initialImpl = upgraded.find((u) => u.role === 'initial')?.implementation ?? null;
  let upgradeEvidence = upgradeEvents.length > 0;
  if (creation.implementation && currentImplementation && !sameAddress(creation.implementation, currentImplementation)) upgradeEvidence = true;
  if (initialImpl && creation.implementation && !sameAddress(initialImpl, creation.implementation)) upgradeEvidence = true;
  if (initialImpl && currentImplementation && !sameAddress(initialImpl, currentImplementation)) upgradeEvidence = true;
  if (upgradeEvidence) reasons.push('there is evidence that the implementation changed during the account history (Upgraded events or an implementation different from the one at creation): earlier or later implementations may have followed other rules');
  if (!initialEventSeen && fullyCovered && scanFailed.length === 0 && creation.block <= pinned) conditions.push({ id: 'other', text: 'no initial Upgraded event was seen in the covered range: either the proxy was created before the scan start or the provider omitted it' });
  records.forEach((r, i) => {
    const res = results[i]!;
    if (!res.ok) { r.state = null; r.stateError = res.error.message.slice(0, 160); return; }
    const st = decodeKeyState(res.value);
    if (st === null) { r.state = null; r.stateError = 'keys() returned an unexpected value'; } else r.state = st;
  });
  const unreadable = records.filter((r) => r.state === null);
  if (unreadable.length) reasons.push(`keys() could not be read for ${unreadable.length} address(es)${unreadable.some((r) => r.stateError && isStateUnavailableMessage(r.stateError)) ? ' (the node does not serve the state of that block: historical state unavailable, not an unknown implementation)' : ''}`);
  for (const r of records) {
    if (r.state === null) continue;
    if (r.inLogs && r.retiredAtBlock !== undefined && r.state !== 2) r.contradiction = 'logged as retired but keys() is not 2';
    else if (r.inLogs && r.authorizedAtBlock !== undefined && r.retiredAtBlock === undefined && r.state === 0) r.contradiction = 'logged as authorized but keys() is 0';
    else if (!r.inLogs && r.state !== 0) r.contradiction = r.state === 1 ? 'ACTIVE but absent from the fetched logs: the log history is incomplete or a different implementation was involved' : 'retired but absent from the fetched logs: the log history is incomplete or a different implementation was involved';
    if (r.contradiction) reasons.push(`${r.address}: ${r.contradiction}`);
  }
  if (derivationSummary) derivationSummary.notInLogs = records.filter((r) => !r.inLogs && r.sources.includes('derivation-scan')).map((r) => r.address);
  // re-validate the pinned block: re-read it from EVERY configured endpoint and compare with the hash recorded at pin time
  const recheck = await reader.blockHashEach(pinned);
  const same = (h: Hex) => h.toLowerCase() === pinBlock.hash.toLowerCase();
  const word = (r: { ok: true; hash: Hex } | { ok: false; error: string }) => (r.ok ? (same(r.hash) ? 'same hash' : `DIFFERENT hash ${r.hash}`) : `re-check failed: ${r.error}`);
  const rechecks = [recheck.primary, ...(recheck.secondary ? [recheck.secondary] : [])];
  const hashDisagrees = !!recheck.secondary && recheck.primary.ok && recheck.secondary.ok && !same(recheck.primary.hash) !== !same(recheck.secondary.hash);
  const secondaryUnavailable = reader.hasSecondary && (reader.secondaryFailures.length > 0 || (!!recheck.secondary && !recheck.secondary.ok));
  const crossOut: NonNullable<DiscoveryResult['crossCheck']['outcome']> = !reader.hasSecondary ? 'not-configured' : reader.disagreements.length > 0 || hashDisagrees ? 'disagreement' : secondaryUnavailable ? 'unavailable' : 'agreed';
  // a configured second endpoint that fails a cross-check (unavailable OR disagreeing) leaves the result `unresolved` at best (R3 review section 1)
  const canonicality: Canonicality = rechecks.some((r) => r.ok && !same(r.hash)) ? 'reorged' : rechecks.every((r) => r.ok) && crossOut !== 'disagreement' && crossOut !== 'unavailable' ? 'verified-at-time' : 'unresolved';
  if (canonicality === 'reorged') reasons.push('the pinned block was reorganized away during discovery: this result must not be used for decisions');
  if (canonicality === 'unresolved') reasons.push(crossOut === 'disagreement' ? 'the second endpoint ANSWERED DIFFERENTLY from the primary: canonicality is UNRESOLVED (conflicting observations are never silently overridden)' : crossOut === 'unavailable' ? 'the second endpoint could not complete its cross-check (unavailable, not a disagreement): canonicality is UNRESOLVED; the independent cross-check was not completed' : 'the pinned block could not be re-read after discovery, so its canonicality is UNRESOLVED (not assumed)');
  if (reader.disagreements.length) reasons.push(`the second endpoint disagreed on ${reader.disagreements.length} read(s)`);
  const hashStillCanonical = canonicality === 'verified-at-time' ? true : canonicality === 'reorged' ? false : null;

  records.sort((x, y) => (x.state === y.state ? x.address.localeCompare(y.address) : (x.state ?? 9) - (y.state ?? 9)));
  const incomplete = reasons.length > 0;
  return {
    account: o.account, pinnedBlock: { number: pinned, hash: pinBlock.hash, requested, hashStillCanonical },
    canonicality, canonicalityDetail: { primary: word(recheck.primary), ...(recheck.secondary ? { secondary: word(recheck.secondary) } : {}) }, usableForDecisions: canonicality === 'verified-at-time',
    implementation, creation, authorities: records, coveredRanges: covered, failedRanges,
    implementationChangeEvidence: { upgradedEvents: upgraded, creationImplementation: creation.implementation, currentImplementation, upgradeEvidence, initialEventSeen },
    ...(derivationSummary ? { derivation: derivationSummary } : {}),
    crossCheck: { enabled: reader.hasSecondary, outcome: crossOut, disagreements: [...reader.disagreements], secondaryFailures: [...reader.secondaryFailures] },
    observedGaps: { failedRanges: [...failedRanges], uncoveredRanges: wanted.length ? sub(wanted[0]!.from, wanted[0]!.to, covered) : [], rpcDisagreements: [...reader.disagreements] },
    conditions, assumptions: conditions.map((c) => c.text), incompleteReasons: reasons, unknownAuthoritiesPossible: true,
    completeness: incomplete ? 'incomplete' : 'conditional',
    statement: incomplete
      ? 'INCOMPLETE: authorities that are not listed may exist. This result must not be used to claim that the account is secured or that listed authorities are the only ones.'
      : 'CONDITIONAL on log completeness and the other listed conditions: no gap, no upgrade evidence and a recognized implementation were observed, but unknown authorities remain possible, this does not prove that no other authority exists and it says nothing about exposure of any key.',
    requests: reader.requestCount,
  };
}

/** Bounded scan of derived addresses without any chain access (labelling helper, also used by discoverAuthorities). Returns addresses only. */
export async function scanDerivation(derive: (id: BunkerKeyId) => Promise<Address | null> | Address | null, range: DerivationRange, max?: number): Promise<{ matches: { id: BunkerKeyId; path: string; address: Address }[]; skipped: BunkerKeyId[] }> {
  const matches: { id: BunkerKeyId; path: string; address: Address }[] = []; const skipped: BunkerKeyId[] = [];
  for (const id of enumerateRange(range, max)) { const a = await derive(id); if (a) matches.push({ id, path: bunkerPathString(id), address: a }); else skipped.push(id); }
  return { matches, skipped };
}
export { Budget };

/** the cross-check outcome of a discovery result (derived for results that predate the explicit field) */
export function crossOutcome(d: Pick<DiscoveryResult, 'crossCheck'>): 'not-configured' | 'agreed' | 'unavailable' | 'disagreement' {
  const c = d.crossCheck; if (c.outcome) return c.outcome;
  return !c.enabled ? 'not-configured' : c.disagreements.length ? 'disagreement' : c.secondaryFailures.length ? 'unavailable' : 'agreed';
}
