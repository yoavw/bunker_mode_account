// R6b real-Chromium evidence: (A) session restoration and orphaned reservations (physical finding of run 5), (B) external-wallet connection robustness is in r6bwallet.test.mjs.
// The exact sequence of the finding: build a plan and put it up for signing (its replacement is RESERVED), export the SESSION FILE, reload the page, import the file (opening-screen resume AND the Advanced import).
// Before the fix the opening screen refused the file ("not a recovery operation file") and the Advanced import left a reservation with no plan the user could see or discard. Own geth, own Chromium; headless;
// every page has ALL persistent storage APIs trapped. No physical device, no real wallet.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as T from './r3lib.mjs';
import { visible, vtext, waitVisible } from './r5lib.mjs';
import * as G from './r5lib.mjs';
const { L, R } = T;

let fx, B, genesis, spyRpc; const RUN = Date.now().toString(36);
before(async () => { fx = await L.deployFixtures(); genesis = await L.genesisHash(); spyRpc = T.startProxy(T.SPY_RPC_PORT, L.GETH); B = await new L.Browser().start(); await L.sleep(800); });
after(async () => { spyRpc?.close(); await B?.stop(); });
const gpage = async () => { const p = await T.newPage(B); await p.gotoGuided(L.FILE_URL); return p; };
const sessionOf = async (p) => (await L.blobs(p)).filter((b) => b.text.includes('"bunker-recovery-session/1"')).pop()?.text;
const clean = async (p) => { assert.deepEqual(p.rec.errors, [], 'console/page errors'); assert.deepEqual(await T.storageTouches(p), [], 'storage APIs touched'); };

/** the account of the finding: a plan is built and put up for signing (reserved), the session file exported, the page closed */
async function produce(label) {
  const K = R.key(`r6b/${RUN}/${label}/auth`), Comp = R.key(`r6b/${RUN}/${label}/comp`), Other = R.key(`r6b/${RUN}/${label}/other`), Rep = R.key(`r6b/${RUN}/${label}/rep`);
  const account = await R.newAccount(fx, `r6b${RUN}${label}`, [K.address, Comp.address, Other.address]);
  const p = await gpage();
  assert.equal(await G.find(p, account, { rpc: spyRpc.url }), 'verified'); await G.access(p, K); await G.choose(p, Rep.address, [Comp.address]);
  await L.clickText(p, 'Continue to signing'); await waitVisible(p, '#sign-button');   // the replacement is reserved here
  await L.stage(p, 5); await L.clickText(p, 'Download session file');
  const session = await sessionOf(p); assert.ok(session, 'a session file was offered'); await clean(p); await p.close();
  const rec = JSON.parse(session).plans; assert.equal(rec.length, 1); assert.equal(rec[0].status, 'reserved'); assert.equal(rec[0].replacement.toLowerCase(), Rep.address.toLowerCase());
  return { K, Comp, Other, Rep, account, session };
}
const planPassed = (p) => p.waitForFunction(() => /The plan passed the planner|The plan was refused|Something went wrong/.test(document.querySelector('[data-stage="3"]')?.textContent ?? ''), { timeout: 90000 });

describe('(A) session restoration and orphaned reservations', () => {
  test('opening-screen resume: a SESSION file is recognised, restored, shows the unfinished plan; discarding an unsigned plan releases its reservation', { timeout: 400000 }, async () => {
    const x = await produce('open');
    const p = await gpage(); await L.click(p, '#open-resume'); await waitVisible(p, '#g-resume-file');
    await (await p.$('#g-resume-file')).uploadFile(B.writeShared('session.json', x.session)); await L.click(p, '#g-resume-read'); await waitVisible(p, '#g-resume-claims');
    assert.match(await vtext(p, '#g-resume-kind'), /session file/i); assert.doesNotMatch(await vtext(p, '#g-resume-claims'), /not a recovery operation file/);
    await L.setValue(p, '#g-resume-rpc', spyRpc.url); await L.click(p, '#g-resume-go');
    await waitVisible(p, '[data-stage="3"] .unfinished-plans', 120000);
    const panel = await vtext(p, '[data-stage="3"] .unfinished-plans');
    assert.match(panel, /Prepared/i); assert.ok(panel.toLowerCase().includes(x.Rep.address.toLowerCase()), 'the new key is shown'); assert.ok(panel.toLowerCase().includes(x.K.address.toLowerCase()), 'the signing key is shown');
    assert.match(panel, /never (been )?(put in front of|asked)|no signature/i);
    await p.evaluate(() => document.querySelector('[data-stage="3"] .unfinished-plans [data-act="discard"]').click());
    await p.waitForFunction(() => !document.querySelector('[data-stage="3"] .unfinished-plans [data-act="discard"]'), { timeout: 30000 });
    assert.match(await vtext(p, '[data-stage="3"] .unfinished-plans-out'), /free again|released/i);
    await clean(p); await p.close();
  });
  test('Advanced import of the session file: the reservation has an accessible plan, the old replacement cannot be reused until it is discarded, then it can', { timeout: 500000 }, async () => {
    const x = await produce('adv');
    const p = await T.newPage(B); await p.goto(L.FILE_URL);
    // the account is checked WITHOUT a factory, exactly as the guided page that exported the session did (a different chain binding would make the file foreign)
    await L.checkAccount(p, { account: x.account, rpc: spyRpc.url });
    await L.goto(p, 5); await (await p.$('#session-file')).uploadFile(B.writeShared('session.json', x.session)); await L.clickText(p, 'Import session file'); await L.waitText(p, '#advanced-view', /Session file read/);
    // the plan is visible where the user looks for it
    await L.goto(p, 9); await p.waitForSelector('#step-h-8', { visible: true });
    await waitVisible(p, 'section[aria-labelledby="step-h-8"] .unfinished-plans');
    assert.doesNotMatch(await vtext(p, 'section[aria-labelledby="step-h-8"]'), /^$/);
    const panel = await vtext(p, 'section[aria-labelledby="step-h-8"] .unfinished-plans'); assert.ok(panel.toLowerCase().includes(x.Rep.address.toLowerCase()));
    // building again with the same replacement is refused while the reservation exists
    await L.goto(p, 3); await L.setValue(p, '#pk', x.K.pk); await L.clickText(p, 'Use this key (read its address only)'); await L.waitText(p, '#m-key', /controls 0x/);
    await L.goto(p, 4); await L.clickText(p, 'Discover authorities (reads'); await L.waitText(p, 'section[aria-labelledby="step-h-3"]', /Authorities examined at block/);
    await R.chooseAction(p); await R.chooseAuthenticator(p, x.K.address, 'private-key'); await L.goto(p, 8); await R.pasteReplacement(p, x.Rep.address); for (const r of [x.Comp.address]) await L.click(p, `#ret-${R.st(r)}`);
    assert.match(await R.build(p), /reserved/i);
    // the step-8 view offers the same panel, discard releases
    await waitVisible(p, 'section[aria-labelledby="step-h-7"] .unfinished-plans');
    await p.evaluate(() => document.querySelector('section[aria-labelledby="step-h-7"] .unfinished-plans [data-act="discard"]').click());
    await p.waitForFunction(() => !document.querySelector('section[aria-labelledby="step-h-7"] .unfinished-plans [data-act="discard"]'), { timeout: 30000 });
    await R.pasteReplacement(p, x.Rep.address); assert.match(await R.build(p), /The plan passed the planner/);
    await clean(p); await p.close();
  });
});
