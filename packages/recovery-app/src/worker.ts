// Heavy keystore key derivation in a Web Worker built from an inline Blob (the CSP allows worker-src blob:). The worker source is the bundled kdf-worker.ts,
// injected at build time. If a worker cannot be created the caller falls back to inline computation and says so.
import type { WorkerFactory, WorkerLike } from '@bunker/recovery-core';
import kdfWorkerSource from 'virtual:kdf-worker-source';

export function workerSupported(): boolean { return typeof Worker === 'function' && typeof Blob === 'function' && typeof URL.createObjectURL === 'function'; }
export const workerFactory: WorkerFactory = () => {
  const url = URL.createObjectURL(new Blob([kdfWorkerSource], { type: 'text/javascript' }));
  let w: Worker;
  try { w = new Worker(url); } finally { setTimeout(() => URL.revokeObjectURL(url), 5_000); }
  return w as unknown as WorkerLike;
};
