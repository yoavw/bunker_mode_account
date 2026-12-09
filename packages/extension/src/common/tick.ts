// Observation (read-only chain checks that append OBSERVATIONS to the journal): runs in the service worker on a timer and in the wallet page on demand. It never signs, never
// holds a signer, and never needs the submission EOA. Observations are facts about the chain AT A BLOCK; concurrent writers cannot conflict (IndexedDB serialises the appends, each chains
// onto the true head) and the ledger ignores an observation older than one already recorded for the same subject, so a stale reader cannot undo a newer one.
// Chain identity first: the configured RPC must serve THIS wallet's chain (chain id and genesis hash); otherwise nothing is read for the journal and nothing is written.
import { W, finalityOf, loadConfig, openJournal, policyOf, verifiedClient, isRecovery } from './ctx.ts';

export interface TickResult { unresolved: number; exposed: number; notes: string[]; state: 'ok' | 'unconfigured' | 'recovery-required' | 'wrong-chain' | 'error' }
export async function reconcileTick(): Promise<TickResult> {
  const cfg = await loadConfig();
  if (!cfg?.identity || !cfg.account) return { unresolved: 0, exposed: 0, notes: ['not configured'], state: 'unconfigured' };
  let journal: W.ExposureJournal;
  try { journal = await openJournal(cfg); } catch (e) { return { unresolved: 0, exposed: 0, notes: [(e as Error).message], state: isRecovery(e) ? 'recovery-required' : 'error' }; }
  const notes: string[] = [];
  try {
    let client: W.Client;
    try { client = await verifiedClient(cfg); } catch (e) { return { unresolved: 0, exposed: 0, notes: [`not this wallet's chain, or unreachable: ${(e as Error).message.split('\n')[0]}`], state: e instanceof W.ChainIdentityMismatch ? 'wrong-chain' : 'error' }; }
    const policy = policyOf(cfg);
    await journal.sync();
    for (const o of journal.ledger().unresolved) { try { await W.reconcile(client, journal, o.userOpHash, finalityOf(cfg), policy); } catch (e) { notes.push(`${o.userOpHash}: ${(e as Error).message.split('\n')[0]}`); } }
    try { notes.push(...(await W.reconcileAllKeys(client, journal, policy, finalityOf(cfg)))); } catch (e) { notes.push(`keys: ${(e as Error).message.split('\n')[0]}`); }
    await journal.sync();
    const led = journal.ledger();
    return { unresolved: led.unresolved.length, exposed: W.pendingExposure(led).length, notes, state: 'ok' };
  } finally { journal.store.close(); }
}
