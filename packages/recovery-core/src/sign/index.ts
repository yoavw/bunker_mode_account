// @bunker/recovery-core/sign: the DESIGNATED signing modules (explicit allowlist, see scripts/check-boundary.mjs). Nothing here sends anything anywhere except the explicit
// `personal_sign` to the user's own wallet provider; R2 submits nothing.
export * from './flow.ts';
export * from './local.ts';
export * from './eip1193.ts';
export * from './hardware.ts';
export * from './offline.ts';
export * from './resume.ts';
export { dummySignature, assertDummySignature, isRegisteredDummy, RealSignatureDisclosureError } from './dummy.ts';
