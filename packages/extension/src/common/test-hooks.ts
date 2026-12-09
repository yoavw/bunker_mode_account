// TEST BUILD ONLY (build.mjs --test defines __BUNKER_TEST__; the production bundle contains none of this). Lets the browser tests (a) put a scripted fake Trezor
// behind WebUSB and (b) stop the signing window dead at a named point of the lifecycle, which the harness then kills like a crashed or closed context.
declare const __BUNKER_TEST__: boolean;
export const TEST = typeof __BUNKER_TEST__ !== 'undefined' && __BUNKER_TEST__;
export async function fakeTrezorFromUrl(q: URLSearchParams): Promise<unknown | undefined> {
  if (!TEST || q.get('fake') !== 'trezor') return undefined;
  const { createFakeTrezor } = await import('@bunker/signer-trezor/testing');
  const fake = createFakeTrezor({ initialSafety: (q.get('safety') as never) ?? 'Strict', disconnectOn: q.get('disconnectOn') ?? undefined, rejectApplySettings: q.get('rejectApply') ? [q.get('rejectApply') as never] : undefined });
  (globalThis as { __fakeTrezor?: unknown }).__fakeTrezor = fake;
  return fake.usbInterface;
}
/** hang forever at the named point after announcing it: the harness closes the page without letting it run any further code */
export async function crashPoint(q: URLSearchParams, name: string): Promise<void> {
  if (!TEST || q.get('crashAt') !== name) return;
  document.title = `CRASH:${name}`; document.body.dataset.crash = name;
  await new Promise(() => undefined);
}

/** simulate storage failures for ONE journal entry type (e.g. failAppend=sign.intent or failAppend=op.signed) */
export function applyStorageFaults(store: { append: (...a: never[]) => Promise<unknown> }, q: URLSearchParams, JournalWriteError: new (m: string, k: 'quota') => Error): void {
  const f = TEST ? q.get('failAppend') : null; if (!f) return;
  const real = store.append.bind(store) as (type: string, ...r: unknown[]) => Promise<unknown>;
  (store as unknown as { append: unknown }).append = async (type: string, ...rest: unknown[]) => { if (type === f) throw new JournalWriteError('storage is full (simulated)', 'quota'); return real(type, ...rest); };
}

/** TEST ONLY: crash points inside the direct-submission lifecycle (the outer transaction persisted / handed to the RPC / accepted) and before the outer transaction is persisted */
export function crashAroundSend<C extends { sendRawTransaction: (a: never) => Promise<unknown> }>(client: C, q: URLSearchParams): C {
  if (!TEST) return client;
  const real = client.sendRawTransaction.bind(client) as (a: never) => Promise<unknown>;
  return { ...client, sendRawTransaction: async (a: never) => { await crashPoint(q, 'before-send-raw'); const p = real(a); await crashPoint(q, 'during-send-raw'); const r = await p; await crashPoint(q, 'after-send-raw'); return r; } } as C;
}
export function crashBeforeAppend(store: { append: (...a: never[]) => Promise<unknown> }, q: URLSearchParams, type: string, point: string): void {
  if (!TEST || !q.get('crashAt')?.startsWith(point)) return;
  const real = store.append.bind(store) as (t: string, ...r: unknown[]) => Promise<unknown>;
  (store as unknown as { append: unknown }).append = async (t: string, ...rest: unknown[]) => { if (t === type) await crashPoint(q, point); return real(t, ...rest); };
}
/** TEST ONLY: another context writes to the journal between the signing window's fresh read and its signing intent (so the compare-and-append must fail) */
export function conflictBeforeIntent(store: { append: (...a: never[]) => Promise<unknown> }, q: URLSearchParams, other: () => Promise<void>): void {
  if (!TEST || !q.get('conflictOnIntent')) return;
  const real = store.append.bind(store) as (t: string, ...r: unknown[]) => Promise<unknown>;
  (store as unknown as { append: unknown }).append = async (t: string, ...rest: unknown[]) => { if (t === 'sign.intent') await other(); return real(t, ...rest); }; // on EVERY attempt: the window's own retries must also lose
}
