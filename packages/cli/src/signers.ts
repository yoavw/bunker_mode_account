// Signer backends for the CLI. Hardware signers never export seeds, private keys or xpubs; they return addresses and signatures only.
// The software seed signer exists for the dev chain and tests: it keeps the seed in this process, gives none of the protection of a hardware
// wallet, and needs an explicit flag.
import { createRequire } from 'node:module';
import { hexToBytes, getAddress, type Address, type Hex } from 'viem';
import { bunkerPath, bunkerPathString, formatPath, type BunkerKeyId } from '@bunker/core';
import { SignerCancelled, SoftwareSeedSigner, type RawSignature, type Signer } from '@bunker/wallet';
import { say, ask, warn } from './io.ts';
import { createLedgerSigner, createTrezorSigner } from '@bunker/signers-hw';
import type { Config } from './config.ts';

export interface OpenedSigner { signer: Signer; close(): Promise<void> }
const strip = (h: string): string => (h.startsWith('0x') ? h.slice(2) : h);
const hex = (h: string): Hex => (`0x${strip(h)}`) as Hex;

async function openLedger(): Promise<OpenedSigner> {
  const require = createRequire(import.meta.url);
  // the @ledgerhq ESM builds use extensionless imports Node ESM rejects: load the CommonJS builds
  const Eth = require('@ledgerhq/hw-app-eth').default;
  const TransportNodeHid = require('@ledgerhq/hw-transport-node-hid').default;
  const devices = await TransportNodeHid.list();
  if (!devices.length) throw new Error('No Ledger found over USB HID (cable, unlock, open the Ethereum app, udev rules)');
  const transport = await TransportNodeHid.open(devices[0]);
  // no network lookups for clear-signing metadata
  const eth = new Eth(transport, 'w0w', { calServiceURL: null, nftExplorerBaseURL: null, pluginBaseURL: null, cryptoassetsBaseURL: null });
  const signer: Signer = createLedgerSigner(eth, { notice: (t) => say(`  ${t}`) }); // shared with the browser extension (@bunker/signers-hw)
  return { signer, close: async () => { try { await transport.close(); } catch { /* already gone */ } } };
}

async function openTrezor(): Promise<OpenedSigner> {
  const { TrezorSession, RelaxedSession, TrezorError, DEFAULT_CONSENT, RESTORE_ADVICE } = await import('@bunker/signer-trezor');
  const { createNodeUsbTransport } = await import('@bunker/signer-trezor/node');
  const transport = await createNodeUsbTransport();
  let session: Awaited<ReturnType<typeof TrezorSession.open>>;
  try { session = await TrezorSession.open(transport, { ui: { onButtonRequest: (c: string) => say(`  TREZOR asks for confirmation (${c}); follow the device screen.`) }, onCleanupIssue: (r: { issues: string[] }) => warn(`  WARNING: cleaning up after the failed Trezor open had problems: ${r.issues.join('; ')}.`) }); }
  catch (e) { try { await (transport as unknown as { close?: () => Promise<void> }).close?.(); } catch { /* ignore */ } throw e; }
  // never throws (the application boundary); an UNEXPECTED failure with a device that is still connected is reported, a vanished device is not an issue
  const closeSession = async () => { try { const r = await session.close(); if (r.issues.length) warn(`  WARNING: cleaning up the Trezor session had problems: ${r.issues.join('; ')}. The signature and the journal are unaffected. If the device seems stuck, unplug and replug it.`); } catch (e) { warn(`  WARNING: cleaning up the Trezor session failed (${(e as Error).message}). The signature and the journal are unaffected.`); } };
  let relaxed: Awaited<ReturnType<typeof RelaxedSession.begin>>;
  try {
    relaxed = await RelaxedSession.begin(session, {
      requestConsent: async (info: { title: string; reasons: string[]; sideEffects: string[]; restorePlan: string }) => {
        say(`\n${info.title}`); info.reasons.forEach((r) => say(`  - ${r}`)); say('Side effects:'); info.sideEffects.forEach((r) => say(`  - ${r}`)); say(info.restorePlan);
        return (await ask('Type "relax" to switch the Trezor temporarily to Prompt mode, anything else to cancel: ')) === 'relax';
      },
      notify: (e: { kind: string }) => say(`  [trezor safety] ${e.kind}`),
    }, DEFAULT_CONSENT);
  } catch (e) {
    await closeSession();
    const kind = (e as { kind?: string }).kind;
    if (kind !== 'safety_declined' && kind !== 'safety_change_rejected') {
      // the change may or may not have reached the device: do not assume either
      warn(`The Trezor safety-check change failed (${(e as Error).message}). It may or may not have been applied. Check Settings > Safety checks in Trezor Suite, and unplug and replug the device. ${RESTORE_ADVICE}`);
    } else say('No change was made to the Trezor safety checks.');
    throw e;
  }
  const signer: Signer = createTrezorSigner(session, { notice: (t) => say(`  ${t}`) });
  return {
    signer,
    close: async () => {
      // always try to restore a setting THIS session changed; a pre-existing Prompt setting is left as the user had it (RelaxedSession never touches it)
      const out = await relaxed.end();
      if (out.changed) {
        if (out.restored) say('  Trezor safety checks restored to Strict (read back from the device).');
        else warn(`  WARNING: the Trezor safety checks were NOT confirmed restored (${out.restoreError ?? 'unknown'}). The device may still be in temporary Prompt mode. ${RESTORE_ADVICE}`);
      }
      await closeSession();
    },
  };
}

/** Counts and announces device calls so the person at the device knows what is coming and can compare afterwards (addresses and signature requests; never key material). */
function counted(o: OpenedSigner): OpenedSigner {
  let derived = 0; let signatures = 0; let closed = false;
  const s = o.signer;
  return {
    signer: {
      kind: s.kind,
      getAddress: async (id) => { derived++; return s.getAddress(id); },
      personalSignDigest: async (id, h) => { signatures++; say(`  >>> SIGNATURE REQUEST #${signatures} (${bunkerPathString(id)}): look at the device now`); return s.personalSignDigest(id, h); },
    },
    // idempotent: callers close early (right after the last hardware interaction) and again in `finally`
    close: async () => { if (closed) return; closed = true; try { await o.close(); } finally { warn(`  [device summary for this command: ${derived} address derivation(s), ${signatures} signature request(s)]`); } },
  };
}

export async function openSigner(cfg: Pick<Config, 'signer'> & { chainId?: number }, flags: { insecureSoftwareSeed?: boolean }): Promise<OpenedSigner> { return counted(await openRaw(cfg, flags)); }
/** The software seed signer works only on local development chains: a mnemonic pasted by mistake cannot be used against a production network. */
export const DEV_CHAIN_IDS = new Set([1337, 31337, 1338]);
/** The checks every use of the software seed signer must pass (explicit flag, development chain only, a mnemonic in the environment). Returns the mnemonic. */
function softwareMnemonic(cfg: Pick<Config, 'signer'> & { chainId?: number }, flags: { insecureSoftwareSeed?: boolean }): string {
  if (!flags.insecureSoftwareSeed && process.env.BUNKER_INSECURE_SOFTWARE_SEED !== '1') throw new Error('the software seed signer keeps the seed in this process and offers none of the protection of a hardware wallet: pass --insecure-software-seed to use it (dev chain and tests only)');
  if (cfg.chainId !== undefined && !DEV_CHAIN_IDS.has(cfg.chainId)) throw new Error(`the software seed signer is for local development chains only (chain ids ${[...DEV_CHAIN_IDS].join(', ')}); this configuration is for chain ${cfg.chainId}`);
  const m = process.env.BUNKER_TEST_MNEMONIC;
  if (!m) throw new Error('set BUNKER_TEST_MNEMONIC (a TEST mnemonic) to use the software signer');
  return m;
}
/**
 * The software seed signer ITSELF (not the counting wrapper), for the explicit key-export command only. Same restrictions as every use of it: configuration says "software", an explicit flag,
 * a development chain. A hardware configuration can never reach this function's result.
 */
export function openSoftwareForExport(cfg: Pick<Config, 'signer'> & { chainId?: number }, flags: { insecureSoftwareSeed?: boolean }): SoftwareSeedSigner {
  if (cfg.signer !== 'software') throw new Error(`this wallet is configured for a ${cfg.signer} signer: a hardware device never exports a private key, seed, extended public key or chain code, and this command offers no way around that. Only the software TEST signer on a development chain can export a derived key`);
  return new SoftwareSeedSigner(softwareMnemonic(cfg, flags));
}
async function openRaw(cfg: Pick<Config, 'signer'> & { chainId?: number }, flags: { insecureSoftwareSeed?: boolean }): Promise<OpenedSigner> {
  if (cfg.signer === 'ledger') return openLedger();
  if (cfg.signer === 'trezor') return openTrezor();
  const m = softwareMnemonic(cfg, flags);
  const sw = new SoftwareSeedSigner(m);
  // TEST-ONLY fault injection (software signer only; there is no such hook on the hardware paths): rehearses device failure modes.
  //   reject        the user refuses on the device (definitive: no signature exists)
  //   disconnect    transport failure during signing (outcome unknown)
  //   wrongkey      the device ANSWERS with a valid signature from a different key (wrong seed/passphrase/device)
  //   wrongpath     the device signs with ANOTHER key of the same seed (the next index) while being asked for the requested path
  //   close-fails   the session teardown / safety restoration throws after signing
  const fault = process.env.BUNKER_TEST_FAULT;
  const wrong = fault === 'wrongkey' ? new SoftwareSeedSigner('legal winner thank year wave sausage worth useful legal winner thank yellow') : undefined;
  const signer: Signer = fault ? {
    kind: 'software', getAddress: (id) => sw.getAddress(id),
    personalSignDigest: async (id, h) => {
      if (fault === 'reject') throw new SignerCancelled('rejected (simulated)');
      if (fault === 'disconnect') throw Object.assign(new Error('device disconnected during signing (simulated)'), { name: 'TransportError' });
      if (wrong) return wrong.personalSignDigest(id, h);
      if (fault === 'wrongpath') return sw.personalSignDigest({ ...id, key: id.key + 1 }, h);
      return sw.personalSignDigest(id, h);
    },
  } : sw;
  return { signer, close: async () => { if (fault === 'close-fails') throw new Error('session teardown failed (simulated)'); } };
}
export type { Address };
