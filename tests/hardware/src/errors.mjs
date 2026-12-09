// Normalises SDK errors into a small set of categories and strips anything
// that could identify the user (addresses, hashes, home directories).
export function sanitizeText(s) {
  return String(s ?? '')
    .replace(/0x[0-9a-fA-F]{40,}/g, '0x<redacted>')
    .replace(/\b[0-9a-fA-F]{64,}\b/g, '<hex-redacted>')
    .replace(/\/home\/[^/\s]+/g, '~')
    .replace(/\/Users\/[^/\s]+/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, '~')
    .slice(0, 600);
}

const LEDGER_SW = {
  0x6985: ['user_rejected', 'conditions of use not satisfied (user rejected, or blocked)'],
  0x5515: ['device_locked', 'device locked'],
  0x6b0c: ['device_locked', 'device locked'],
  // 0x6d00/0x6e00 only say "this app does not implement this instruction/class".
  // That is NOT proof the Ethereum app is closed (an open Ethereum app on a
  // Nano S answers 0x6d00 to full EIP-712). The runner decides whether the app
  // is really gone by probing the device (see SUSPECT_FATAL + adapter.probe).
  0x6d00: ['instruction_not_supported', 'INS not supported by the running app/version'],
  0x6e00: ['class_not_supported', 'CLA not supported by the running app'],
  0x6e01: ['app_not_open', 'app not open'],
  0x6a80: ['path_or_data_rejected', 'invalid data (bad path, unsupported payload, or blind signing disabled)'],
  0x6a88: ['path_or_data_rejected', 'referenced data not found'],
  0x6982: ['path_or_data_rejected', 'security status not satisfied (OS path/permission check?)'],
  0x6700: ['path_or_data_rejected', 'incorrect length'],
  0x6804: ['device_locked', 'device locked'],
  0x6f00: ['sdk_error', 'technical problem'],
  0x6e02: ['unsupported_method', 'method not supported by this app version'],
};

// Categories that MIGHT mean the device/session is gone. The runner never aborts
// on these alone: it re-probes the device first and only aborts if the probe fails.
export const SUSPECT_FATAL = new Set(['app_not_open', 'device_locked', 'transport_unavailable', 'timeout', 'class_not_supported', 'instruction_not_supported', 'sdk_error', 'device_error', 'unknown']);
// Categories that describe the *method* (a legitimate result), mapped to status 'unsupported'.
export const UNSUPPORTED = new Set(['instruction_not_supported', 'class_not_supported', 'unsupported_method']);

export function classifyError(err) {
  const msg = sanitizeText(err?.message || err);
  const out = { category: 'unknown', message: msg };
  if (err?.name === 'DiagnosticTimeout') return { category: 'timeout', message: msg };
  if (err?.name === 'DiagnosticUnsupported') return { category: 'unsupported_method', message: msg };
  if (err?.name === 'HostDependencyError' || isHostDependencyError(err)) return { category: 'host_dependency', message: msg };
  const sw = err?.statusCode ?? err?.status;
  if (typeof sw === 'number') {
    out.statusCode = '0x' + sw.toString(16).padStart(4, '0');
    const m = LEDGER_SW[sw];
    if (m) { out.category = m[0]; out.message = `${m[1]}${msg ? ' | ' + msg : ''}`.slice(0, 300); }
    else out.category = 'device_error';
    return out;
  }
  const code = err?.code != null ? String(err.code) : '';
  if (code) out.sdkCode = sanitizeText(code);
  const hay = `${code} ${msg}`;
  if (/navigator\.(hid|usb)|WebHID|WebUSB.*(not|unavailable)/i.test(hay)) out.category = 'transport_unavailable';
  else if (/forbidden key path/i.test(hay)) out.category = 'path_forbidden';
  else if (/cancel|reject|denied|action.?cancelled|Method_Cancel|Failure_ActionCancelled/i.test(hay)) out.category = 'user_rejected';
  else if (/locked|pin|passphrase/i.test(hay)) out.category = 'device_locked';
  else if (/no .{0,20}device|not found|device_not_found|disconnected|unable to open|access denied|permission|transport_missing|transport is missing|bridge|ECONNREFUSED/i.test(hay)) out.category = 'transport_unavailable';
  else if (/not support|unsupported|unknown message|firmware.*(old|required|update)|Failure_UnexpectedMessage/i.test(hay)) out.category = 'unsupported_method';
  else if (/timeout|timed out/i.test(hay)) out.category = 'timeout';
  else if (/Failure_DataError|DataError|invalid path|path/i.test(hay)) out.category = 'path_or_data_rejected';
  return out;
}

export class DiagnosticTimeout extends Error { constructor(m) { super(m); this.name = 'DiagnosticTimeout'; } }
export class DiagnosticUnsupported extends Error { constructor(m) { super(m); this.name = 'DiagnosticUnsupported'; } }

export function withTimeout(promise, ms, label, onTimeout) {
  let t;
  const timer = new Promise((_, rej) => {
    t = setTimeout(() => { try { onTimeout?.(); } catch {} rej(new DiagnosticTimeout(`${label} timed out after ${ms} ms`)); }, ms);
  });
  return Promise.race([promise, timer]).finally(() => clearTimeout(t));
}

// Failure classes (what a maintainer needs to tell apart; never mix them up):
//   host_dependency  the HOST could not run (missing/old module, local verification unavailable): says nothing about the device
//   comm_failure     the device could not be reached or stopped answering
//   device_refused   the device understood and refused (user rejected, path forbidden, blind signing required, bad data)
//   unsupported      the device/app does not implement the operation
//   device_error     the device answered with an error we cannot classify further
export function failureClass(category) {
  if (category === 'host_dependency') return 'host_dependency';
  if (['transport_unavailable', 'device_unreachable', 'timeout', 'device_locked'].includes(category)) return 'comm_failure';
  if (UNSUPPORTED.has(category)) return 'unsupported';
  if (['user_rejected', 'path_forbidden', 'path_or_data_rejected', 'safety_declined', 'safety_change_rejected'].includes(category)) return 'device_refused';
  return 'device_error';
}

/** Host-side problems (missing modules etc.) must never be reported as device failures. */
export function isHostDependencyError(err) {
  const msg = String(err?.message ?? err);
  return err?.code === 'ERR_MODULE_NOT_FOUND' || err?.code === 'MODULE_NOT_FOUND' || /Cannot find (module|package)|No module named|ModuleNotFoundError|is not a function.*(recoverAddress|hashMessage)/i.test(msg);
}

/** Only a path warning is a path warning: passphrase entry, "Other", protect-call etc. are not. */
export const isPathWarningPrompt = (p) => /DerivationPath/i.test(String(p));

export class HostDependencyError extends Error { constructor(m) { super(m); this.name = 'HostDependencyError'; } }
