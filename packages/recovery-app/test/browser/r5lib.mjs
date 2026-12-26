// Shared drivers of the R5b guided-view suites (the ordinary-user interface). Selectors are the stable ids of the page.
import assert from 'node:assert/strict';
import * as T from './r3lib.mjs';
const { L, R } = T;
export { T, L, R };
export const visible = (p, sel) => p.$eval(sel, (e) => e.offsetParent !== null).catch(() => false);
export const vtext = (p, sel) => p.$eval(sel, (e) => e.innerText);
export const waitVisible = (p, sel, timeout = 90000) => p.waitForFunction((s) => { const e = document.querySelector(s); return !!e && e.offsetParent !== null; }, { timeout, polling: 250 }, sel);
export const waitInner = (p, sel, re, timeout = 90000) => p.waitForFunction((s, r) => new RegExp(r).test(document.querySelector(s)?.innerText ?? ''), { timeout, polling: 250 }, sel, re.source);

/** stage 1: account, network, node; "Find my account" */
export async function find(p, account, o = {}) {
  await L.click(p, '#open-recover'); await waitVisible(p, '#account');
  await L.setValue(p, '#account', account); await L.setValue(p, '#chain', o.chain ?? '1337'); await L.setValue(p, '#rpc1', o.rpc);
  await L.click(p, '#find-account'); await p.waitForSelector('#account-status', { timeout: 90000 });
  return p.$eval('#account-status', (e) => e.dataset.kind);
}
/** stage 2 with a typed private key; choose it as the signing key */
export async function access(p, K) {
  await L.click(p, '#g-continue-1'); await waitVisible(p, '#m-key');
  await p.$eval('#m-key', (e) => { e.open = true; }); await L.setValue(p, '#pk', K.pk); await L.clickText(p, 'Use this key (read its address only)'); await L.waitText(p, '#m-key', /controls 0x/);
  await waitVisible(p, `#auth-${R.st(K.address)}-private-key`); await L.click(p, `#auth-${R.st(K.address)}-private-key`);
}
/** stage 3: pasted replacement, retirements, build, continue to the review */
export async function choose(p, rep, retire = []) {
  await L.clickText(p, 'Continue: choose the replacement'); await waitVisible(p, `${R.REP}`);
  await R.pasteReplacement(p, rep);
  for (const r of retire) await L.click(p, `#ret-${R.st(r)}`);
  await L.clickText(p, 'Build and check the plan'); await L.waitText(p, '#key-lists', /Stay active/, 60000);
  await p.waitForFunction(() => /The plan passed the planner|The plan was refused|Something went wrong/.test(document.querySelector('[data-stage="3"]').textContent), { timeout: 90000 });
  assert.match(await L.text(p, '[data-stage="3"]'), /The plan passed the planner/);
  await L.clickText(p, 'Continue: review the plan'); await waitVisible(p, '#effects');
}
export async function signLocal(p, pk) {
  await L.clickText(p, 'Continue to signing'); await waitVisible(p, '#sign-button'); await L.setValue(p, '#sign-pk', pk); await L.click(p, '#sign-button');
  await L.waitText(p, '#sign-outcome', /Signed\.|Uncertain|refused|Declined/, 90000); return L.text(p, '#sign-outcome');
}

