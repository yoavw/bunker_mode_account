// Signer backends in the browser. The ADAPTERS (Ledger/Trezor → W.Signer) are the shared ones from @bunker/signers-hw; only the transports are browser-specific.
// Hardware is opened only from the signing window (a visible extension page) and only if it was ALREADY authorized from the wallet page (hwauth.ts); this window never shows a device chooser. A device is asked for addresses and
// signatures only; no seed, key or xpub is ever requested.
import { getAddress, type Address } from 'viem';
import * as W from '@bunker/wallet';
import { createLedgerSigner, createTrezorSigner } from '@bunker/signers-hw';
import { openSecret, VaultError, type VaultRecord } from '@bunker/wallet';
import { kvGet } from './db.ts';
import { clearMarker, markRelaxationRequested, markRestoreUnconfirmed } from './hwsession.ts';

export interface DeviceUi {
  notice(text: string): void;
  /** the Trezor safety-check relaxation: must return true only on the user's explicit consent */
  consent(info: { title: string; reasons: string[]; sideEffects: string[]; restorePlan: string }): Promise<boolean>;
}
export class DeviceNotAuthorized extends Error { constructor(m: string) { super(m); this.name = 'DeviceNotAuthorized'; } }
export interface Opened { signer: W.Signer; /** releases the device; for a Trezor restores Strict (read back). Never throws; returns human-readable lines. */ release(): Promise<string[]> }

export async function openSoftware(password: string): Promise<Opened> {
  const rec = await kvGet<{ rec: VaultRecord }>('vault:mnemonic');
  if (!rec) throw new Error('no software signer has been created in this extension');
  const mnemonic = new TextDecoder().decode(await openSecret(password, rec.rec));
  return { signer: new W.SoftwareSeedSigner(mnemonic), release: async () => [] };
}

export async function openTrezor(ui: DeviceUi, testUsb?: unknown): Promise<Opened> {
  const { TrezorSession, RelaxedSession, DEFAULT_CONSENT, RESTORE_ADVICE } = await import('@bunker/signer-trezor');
  const { openAuthorizedWebUsbTransport } = await import('@bunker/signer-trezor/browser');
  const transport = await openAuthorizedWebUsbTransport(testUsb as never); // never shows a chooser: authorization is a separate action on the wallet page
  const session = await TrezorSession.open(transport, { ui: { onButtonRequest: (c: string) => ui.notice(`TREZOR asks for confirmation (${c}); follow the device screen.`) }, onCleanupIssue: (r) => ui.notice(`WARNING: cleaning up after the failed Trezor open had problems: ${r.issues.join('; ')}`) });
  let relaxed: Awaited<ReturnType<typeof RelaxedSession.begin>>;
  try {
    relaxed = await RelaxedSession.begin(session, {
      // the persistent marker is written BEFORE the relaxation can be applied; if it cannot be written the relaxation is refused
      requestConsent: async (info: { title: string; reasons: string[]; sideEffects: string[]; restorePlan: string }) => { if (!(await ui.consent(info))) return false; try { await markRelaxationRequested('trezor'); } catch { ui.notice('the safety-session marker could not be saved: the relaxation is NOT applied'); return false; } return true; },
      notify: (e: { kind: string }) => ui.notice(`[trezor safety] ${e.kind}`),
    }, DEFAULT_CONSENT);
  } catch (e) { await session.close().catch(() => undefined); const k = (e as { kind?: string }).kind; if (k === 'safety_declined' || k === 'safety_change_rejected') await clearMarker().catch(() => undefined); /* nothing was changed */ else await markRestoreUnconfirmed('trezor', `opening failed after consent: ${(e as Error).message}`).catch(() => undefined); throw e; } // (conservative: a marker written before the failure stays)
  const signer = createTrezorSigner(session, { notice: (t) => ui.notice(t) });
  return {
    signer,
    release: async () => {
      const lines: string[] = [];
      try {
        const out = await relaxed.end();
        if (!out.changed || out.restored) await clearMarker().catch(() => lines.push('WARNING: the safety-session marker could not be cleared; the next hardware session will ask you to acknowledge it'));
        else await markRestoreUnconfirmed('trezor', `restoration not confirmed: ${out.restoreError ?? 'unknown'}`).catch(() => undefined);
        if (out.changed) lines.push(out.restored ? 'Trezor safety checks restored to Strict (read back from the device).' : `WARNING: the Trezor safety checks were NOT confirmed restored (${out.restoreError ?? 'unknown'}). The device may still be in temporary Prompt mode. ${RESTORE_ADVICE}`);
      } catch (e) { await markRestoreUnconfirmed('trezor', `restoring failed: ${(e as Error).message}`).catch(() => undefined); lines.push(`WARNING: restoring the Trezor safety checks failed (${(e as Error).message}). ${RESTORE_ADVICE}`); }
      try { const r = await session.close(); if (r.issues.length) lines.push(`WARNING: cleaning up the Trezor session had problems: ${r.issues.join('; ')}`); } catch (e) { lines.push(`WARNING: closing the Trezor session failed (${(e as Error).message})`); }
      return lines;
    },
  };
}

export async function openLedger(ui: DeviceUi): Promise<Opened> {
  const [{ default: TransportWebHID }, { default: Eth }] = await Promise.all([import('@ledgerhq/hw-transport-webhid'), import('@ledgerhq/hw-app-eth')]);
  // never shows a chooser: authorization is a separate action on the wallet page (the chooser is not reliably shown from this popup-type window)
  const transport = await TransportWebHID.openConnected();
  if (!transport) throw new DeviceNotAuthorized('no Ledger has been authorized for this extension (or it is not connected): authorize it from the wallet page, then connect again');
  // no network lookups for clear-signing metadata
  const eth = new Eth(transport, 'w0w', { calServiceURL: null, nftExplorerBaseURL: null, pluginBaseURL: null, cryptoassetsBaseURL: null } as never);
  return { signer: createLedgerSigner(eth as never, { notice: (t) => ui.notice(t) }), release: async () => { try { await transport.close(); } catch { /* already gone */ } return []; } };
}
export { VaultError, getAddress };
export type { Address };
