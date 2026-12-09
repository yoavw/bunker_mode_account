// Trezor adapter on @bunker/signer-trezor: @trezor/transport-common + @trezor/protobuf (MIT) over
// WebUSB (browser) or node-usb. No @trezor/connect, no Trezor Suite/Bridge, no vendor-hosted code.
//
// Safety checks are only changed when `safetyWorkflow` is enabled AND the user gives explicit
// consent AND the device is in Strict mode; the previous level is restored at the end.
import { TrezorSession, withRelaxedPathChecks, TrezorError } from '@bunker/signer-trezor';
import { formatPath } from '../paths.mjs';
import { DiagnosticUnsupported } from '../errors.mjs';

function toError(e) {
  // keep the Trezor error kind visible to classifyError via code/message
  if (e instanceof TrezorError) {
    const out = new Error(e.message); out.code = e.code ?? e.kind; out.kind = e.kind; out.safety = e.safety;
    if (e.kind === 'forbidden_key_path') out.message = `Forbidden key path (${e.message})`;
    if (e.kind === 'no_device') out.message = `No device found: ${e.message}`;
    if (e.kind === 'user_cancelled') out.message = `Failure_ActionCancelled: ${e.message}`;
    return out;
  }
  return e;
}
const wrap = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { throw toError(e); } };

export function makeTrezorDirectAdapter({ createTransport, hostCheck, transportName, environment, safetyWorkflow = false, requestConsent = null, notify = () => {} }) {
  let session; let pending = []; let phases = null;
  const drain = () => { const p = pending; pending = []; return p; };
  const adapter = {
    isMock: false, family: 'trezor', transportName, environment, promptSource: 'protocol',
    hostCheck,
    conditions: () => ({ safetyChecks: session?.safetyLevel() ?? 'unknown' }),
    // known in advance: never ask the human to confirm an operation this backend cannot perform
    cannotRun: (t) => (t.kind === 'sign' && t.mode === 'typed' ? 'full structured EIP-712 (EthereumSignTypedData) is not implemented in the JS Trezor backend; run the Python backend: python/trezor_diagnostics.py --suite focus' : null),
    open: wrap(async () => {
      const transport = await createTransport();
      session = await TrezorSession.open(transport, { ui: { onButtonRequest: (c) => pending.push(c) } });
    }),
    info: wrap(async () => {
      const f = await session.refreshFeatures();
      // label, device_id, session ids: identifying, deliberately omitted
      return {
        model: f.internal_model ?? f.model, vendor: f.vendor,
        firmware: `${f.major_version}.${f.minor_version}.${f.patch_version}`,
        safetyChecks: session.safetyLevel() ?? 'unknown', pinProtection: f.pin_protection, passphraseProtection: f.passphrase_protection,
        unlocked: f.unlocked, bootloaderMode: !!f.bootloader_mode, initialized: f.initialized,
        safetyWorkflowRequested: !!safetyWorkflow,
      };
    }),
    probe: wrap(async () => { await session.refreshFeatures(); }),
    getAddress: wrap(async (path) => { drain(); const address = await session.ethereumGetAddress(path); return { address, prompts: drain() }; }),
    signPersonal: wrap(async (path, bytes) => { drain(); const s = await session.ethereumSignMessage(path, bytes); return { r: s.r, s: s.s, v: s.v, prompts: drain() }; }),
    signTyped: async () => { throw new DiagnosticUnsupported('full EIP-712 struct protocol is not implemented in the direct Trezor backend (use the python trezorlib diagnostics for that format)'); },
    signTypedHashed: wrap(async (path, _d, domainSeparator, messageHash) => { drain(); const s = await session.ethereumSignTypedHash(path, domainSeparator, messageHash); return { r: s.r, s: s.s, v: s.v, prompts: drain() }; }),
    async close() { await session?.close(); },
  };
  if (safetyWorkflow) {
    adapter.relaxedSession = async (fn) => {
      if (!requestConsent) throw toError(new TrezorError('safety_declined', 'no consent channel available (non-interactive run); nothing was changed'));
      // protocol-level button requests per phase of the workflow (automatic capture, not the user's presses)
      phases = { apply: [], restore: [] }; let phase = null;
      const wrapNotify = (e) => {
        if (e.kind === 'requesting_temporary_prompt') { drain(); phase = 'apply'; }
        else if (e.kind === 'temporary_prompt_active') { phases.apply = drain(); phase = null; }
        else if (e.kind === 'restoring_strict') { drain(); phase = 'restore'; }
        else if (e.kind === 'restored' || e.kind === 'restore_failed') { phases.restore = drain(); phase = null; }
        notify(e);
      };
      try {
        const { safety } = await withRelaxedPathChecks(session, { requestConsent, notify: wrapNotify }, fn);
        return { ...safety, ...(safety.changed ? { buttonRequests: { applyPrompt: phases.apply, restore: phases.restore } } : {}) };
      } catch (e) { throw toError(e); }
    };
  }
  return adapter;
}
