// Worker entry: runs ONE key derivation per message. It receives the password and KDF parameters, returns the derived key, and has no other capability.
import { handleKdfMessage } from '@bunker/recovery-core';
import type { KdfWorkerRequest } from '@bunker/recovery-core';

const scope = self as unknown as { onmessage: ((e: { data: KdfWorkerRequest }) => void) | null; postMessage(m: unknown): void };
scope.onmessage = (e) => { scope.postMessage(handleKdfMessage(e.data)); };
