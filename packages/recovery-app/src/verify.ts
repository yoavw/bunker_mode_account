// Step 2: verify what the user pointed at. Every read is pinned to ONE block number. The descriptor (if any) contributes claims that are checked, never trust.
import { KNOWN, SnapshotRetry, builtInTrust, classifyImplementation, isStateUnavailableMessage, retryIfImplementationStateUnavailable, verifyChainIdentity, verifyDescriptorOnChain, sameAddress, withSnapshot } from '@bunker/recovery-core';
import type { ChainReader, Check, RecoveryDescriptor, TrustEntry } from '@bunker/recovery-core';
import type { Address, Hex } from 'viem';
import type { PinnedInfo, VerifiedAccount } from './state.ts';

export interface VerifyInput {
  account: Address; chainId?: bigint; chainIdFromDescriptor?: boolean; /** R5b: the chain id came from a saved operation file the user is resuming (a claim of the file, checked against the node and its genesis hash) */ chainIdFromFile?: boolean; genesis?: Hex; factory?: Address; pin: 'latest' | 'safe' | 'finalized' | bigint;
  family?: number; index?: number; fromBlock?: bigint;
  descriptor?: RecoveryDescriptor; imported: readonly TrustEntry[]; reader: ChainReader;
}

/** the checks that compare what the user typed with what the descriptor claims (a descriptor can only be wrong or right, it never adds trust) */
export function localChecks(i: Pick<VerifyInput, 'account' | 'chainId' | 'factory' | 'genesis' | 'descriptor'>): Check[] {
  const out: Check[] = []; const d = i.descriptor;
  if (!d) return out;
  out.push(sameAddress(d.account, i.account)
    ? { id: 'descriptor-account', status: 'pass', detail: 'the account in the file equals the account you are checking' }
    : { id: 'descriptor-account', status: 'fail', detail: `the file describes account ${d.account}, but you are checking ${i.account}: this file does not belong to this account` });
  if (d.chain && i.chainId !== undefined && BigInt(d.chain.chainId) !== i.chainId) out.push({ id: 'descriptor-vs-input-chain', status: 'fail', detail: `the file claims chain ${d.chain.chainId}, you entered chain ${i.chainId}` });
  if (d.factory && i.factory && !sameAddress(d.factory, i.factory)) out.push({ id: 'descriptor-vs-input-factory', status: 'fail', detail: `the file names factory ${d.factory}, you entered ${i.factory}` });
  if (d.chain?.genesisHash && i.genesis && d.chain.genesisHash.toLowerCase() !== i.genesis.toLowerCase()) out.push({ id: 'descriptor-vs-input-genesis', status: 'fail', detail: 'the genesis hash in the file differs from the one you entered' });
  return out;
}

export function verdictOf(v: { identity: { checks: Check[] }; implementation: { classification: string }; descriptorChecks: Check[]; localChecks: Check[]; crossCheck: { disagreements: unknown[] } }): VerifiedAccount['verdict'] {
  const all = [...v.identity.checks, ...v.descriptorChecks, ...v.localChecks];
  if (all.some((c) => c.status === 'fail' || c.status === 'error') || v.implementation.classification === 'untrusted' || v.implementation.classification === 'not-a-proxy' || v.crossCheck.disagreements.length > 0) return 'problem';
  if (all.some((c) => c.status === 'unverified') || v.implementation.classification !== 'trusted-current') return 'incomplete';
  return 'consistent';
}

export async function runVerification(i: VerifyInput): Promise<VerifiedAccount> {
  const { reader } = i;
  // resolve the pin ONCE to a number (also the first contact with the node: a transport failure surfaces here, with the CORS advice)
  const chainReported = await reader.chainId();
  const chainId = i.chainId ?? chainReported;
  const chainIdSource: VerifiedAccount['chainIdSource'] = i.chainId === undefined ? 'endpoint' : i.chainIdFromDescriptor ? 'descriptor' : i.chainIdFromFile ? 'file' : 'user';
  // ONE group of related state reads (identity, implementation, descriptor claims) at one block. A tag (latest/safe/finalized) gets a FRESH snapshot and is retried on a newer block when the node no longer serves
  // the state (R4b); only a block number typed by the user is fixed. The block is NOT kept for later stages: every later stage takes its own snapshot.
  const group = async (n: bigint) => {
    const identity = await verifyChainIdentity(reader, { expectedChainId: chainId, ...(i.genesis ? { genesisHash: i.genesis } : {}), ...(i.factory ? { factory: i.factory } : {}), block: n, classify: { imported: i.imported } });
    const implementation = await classifyImplementation(reader, i.account, n, { imported: i.imported, builtIn: builtInTrust() });
    const descriptorChecks = i.descriptor ? (await verifyDescriptorOnChain(reader, i.descriptor, n)).checks : [];
    if (typeof i.pin !== 'bigint') {
      retryIfImplementationStateUnavailable(implementation);
      const bad = [...identity.checks, ...descriptorChecks].find((c) => (c.status === 'error' || c.status === 'fail') && isStateUnavailableMessage(c.detail)); if (bad) throw new SnapshotRetry('state unavailable', bad.detail);
    }
    return { identity, implementation, descriptorChecks };
  };
  let pinBlock: { number: bigint; hash: Hex }; let g: Awaited<ReturnType<typeof group>>;
  if (typeof i.pin === 'bigint') { pinBlock = await reader.getBlock(i.pin); g = await group(pinBlock.number); }
  else { const run = await withSnapshot(reader, (snap) => group(snap.number), { tag: i.pin, recheckCanonical: false }); pinBlock = run.snapshot; g = run.value; }
  const pin: PinnedInfo = { number: pinBlock.number, hash: pinBlock.hash, requested: typeof i.pin === 'bigint' ? `block ${i.pin}` : i.pin };
  const { identity, implementation, descriptorChecks } = g;
  if (chainIdSource === 'endpoint') for (const c of identity.checks) if (c.id === 'chain-id' && c.status === 'pass') { c.status = 'unverified'; c.detail = `the endpoint reports chain id ${chainReported}; you did not state which chain you expect, so this only repeats what the endpoint says`; }
  if (chainIdSource === 'file') for (const c of identity.checks) if (c.id === 'chain-id' && c.status === 'pass') c.detail += ' (the expected value came from the saved operation file, not from you; the file\'s genesis hash is checked as well)';
  if (chainIdSource === 'descriptor') for (const c of identity.checks) if (c.id === 'chain-id' && c.status === 'pass') c.detail += ' (the expected value came from the descriptor file, not from you)';
  let observedGenesis: Hex | undefined; try { observedGenesis = (await reader.getBlock(0n)).hash; } catch { observedGenesis = undefined; }
  const lc = localChecks(i);
  const crossCheck = { enabled: reader.hasSecondary, disagreements: reader.disagreements.map((d) => ({ method: d.method, detail: `${d.detail}: first node says ${d.primary}, second node says ${d.secondary}` })), secondaryFailures: reader.secondaryFailures.map((f) => ({ method: f.method, message: f.message })) };
  const base = { identity, implementation, descriptorChecks, localChecks: lc, crossCheck };
  return {
    account: i.account, chainId, chainIdSource, ...(i.genesis ? { genesis: i.genesis } : {}), ...(observedGenesis ? { observedGenesis } : {}), ...(i.factory ? { factory: i.factory } : {}), entryPoint: KNOWN.entryPoint,
    ...(i.family !== undefined ? { family: i.family } : {}), ...(i.index !== undefined ? { index: i.index } : {}), ...(i.fromBlock !== undefined ? { fromBlock: i.fromBlock } : {}),
    pin, endpointLabel: reader.primary.label, ...(reader.secondary ? { secondaryLabel: reader.secondary.label } : {}), ...base, trust: [...builtInTrust(), ...i.imported],
    verdict: verdictOf(base), reader,
  };
}

/** what each check means and what it does NOT mean, in plain words */
export const CHECK_TEXT: Record<string, { title: string; means: string; notMeans: string }> = {
  'chain-id': { title: 'Network (chain id)', means: 'The node reports the chain you expect.', notMeans: 'A dishonest node can report any chain id. Compare a second endpoint, or the genesis hash below.' },
  'genesis-hash': { title: 'Network (genesis block)', means: 'The first block of the node\'s chain has the hash you supplied.', notMeans: 'It does not prove the node is currently following the real network.' },
  'entrypoint-code': { title: 'EntryPoint v0.9', means: 'The contract at the standard EntryPoint address has exactly the code of the official EntryPoint v0.9.0.', notMeans: 'It does not check any other EntryPoint address, and says nothing about your account.' },
  'factory-code': { title: 'Account factory', means: 'The factory contract has exactly the code of the known Bunker Mode factory build.', notMeans: 'It does not prove that the factory created your account (the log search of the key lookup looks for that).' },
  'factory-implementation': { title: 'Factory\'s account implementation', means: 'The implementation this factory deploys new accounts with is a known/trusted build.', notMeans: 'It says nothing about the implementation of accounts created earlier.' },
  'descriptor-account': { title: 'File matches this account', means: 'The account in your descriptor file is the one you are checking.', notMeans: 'The file is a claim; it never makes anything trusted.' },
  'descriptor-chain-id': { title: 'File: chain id', means: 'The chain id claimed in the file equals the node\'s.', notMeans: 'A claim only.' },
  'descriptor-genesis': { title: 'File: genesis hash', means: 'The genesis hash claimed in the file matches.', notMeans: 'A claim only.' },
  'descriptor-entrypoint': { title: 'File: EntryPoint', means: 'The file names the standard EntryPoint v0.9 address.', notMeans: 'A claim only.' },
  'descriptor-counterfactual': { title: 'File: account address from its recipe', means: 'The factory computes this account\'s address from the initial keys and salt written in the file.', notMeans: 'It does not tell which of those keys are still active.' },
  'descriptor-implementation': { title: 'File: implementation address', means: 'The factory deploys accounts with the implementation address the file claims.', notMeans: 'Trust comes only from the code check, never from an address.' },
  'descriptor-code-hash': { title: 'File: code hash', means: 'The raw code hash claimed in the file matches the code at the implementation address.', notMeans: 'Still only a claim: trust comes from the built-in list.' },
};
export const checkTitle = (id: string): string => CHECK_TEXT[id]?.title ?? id;
