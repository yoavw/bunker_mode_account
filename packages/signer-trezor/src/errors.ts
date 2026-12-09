export type TrezorErrorKind =
  | 'transport' | 'no_device' | 'user_cancelled' | 'forbidden_key_path' | 'device_failure'
  | 'unsupported' | 'safety_declined' | 'safety_change_rejected' | 'unexpected_message' | 'pin_required';

export class TrezorError extends Error {
  kind: TrezorErrorKind;
  code?: string;
  /** set when the cleanup after THIS error (a failed open) could not be completed cleanly: unexpected problems, never the vanished-device case */
  cleanup?: { deviceLost: boolean; issues: string[] };
  constructor(kind: TrezorErrorKind, message: string, code?: string) {
    super(message);
    this.name = 'TrezorError';
    this.kind = kind;
    if (code !== undefined) this.code = code;
  }
}

/** Maps a device `Failure` message to a TrezorError. */
export function failureToError(f: { code?: string | number | null; message?: string | null }): TrezorError {
  const code = String(f.code ?? 'Failure_Unknown');
  const message = f.message ?? code;
  if (/forbidden key path/i.test(message)) return new TrezorError('forbidden_key_path', message, code);
  if (/ActionCancelled|PinCancelled/i.test(code)) return new TrezorError('user_cancelled', message, code);
  if (/PinExpected|PinInvalid/i.test(code)) return new TrezorError('pin_required', message, code);
  return new TrezorError('device_failure', message, code);
}
