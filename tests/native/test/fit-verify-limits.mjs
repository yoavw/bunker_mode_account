#!/usr/bin/env node
// Checks the VERIFY gas MODEL against the latest measurement report and derives the supported limits (docs/native/NATIVE_FEASIBILITY.md §Derivation of the limits).
//   V(f, B) = F0 + f*(Pf + Hd + R_word) + b*B + q*B^2                      worst-case model (every coefficient rounded UP from the measured marginal cost; no retire term: the rotation frame has fixed 68-byte arguments)
//   admitted if  V(f, B) + DRIFT_FIXED + DRIFT_PER_FRAME*f  <= MAX_VERIFY_GAS      (reserve = the drift observed between two reviewed implementations of the same VERIFY logic)
import { readdirSync, readFileSync } from 'node:fs';
const MAX_VERIFY_GAS = 100_000;
const M = { F0: 47_500, Pf: 8_150, Hd: 900, Rword: 22, b: 0.7, q: 4e-6, driftFixed: 3_600, driftFrame: 400 };
const V = (f, B) => M.F0 + f * (M.Pf + M.Hd + M.Rword) + M.b * B + M.q * B * B;
const dir = new URL('../reports/', import.meta.url);
const file = readdirSync(dir).filter((x) => x.startsWith('verify-gas-')).sort().pop();
const rep = JSON.parse(readFileSync(new URL(file, dir), 'utf8'));
let worstSlackToModel = Infinity, ok = true;
console.log(`report ${file}`);
for (const r of rep.rows) {
  const model = Math.round(V(r.appFrames, r.totalAppBytes));
  if (r.verifyExecUsed == null) { console.log(`refused  f=${r.appFrames} B=${r.totalAppBytes}: model ${model} ${model > MAX_VERIFY_GAS ? '> limit (consistent)' : '<= limit (INCONSISTENT)'}`); if (model <= MAX_VERIFY_GAS - 3000) ok = false; continue; }
  const slack = model - r.verifyExecUsed; worstSlackToModel = Math.min(worstSlackToModel, slack); if (slack < 0) ok = false;
  console.log(`f=${r.appFrames} B=${r.totalAppBytes} ${r.kind}: measured ${r.verifyExecUsed} model ${model} slack ${slack}`);
}
console.log('model dominates every included measurement:', ok, '(smallest slack', worstSlackToModel, ')');
const admitted = (f, B) => V(f, B) + M.driftFixed + M.driftFrame * f <= MAX_VERIFY_GAS;
for (let f = 0; f <= 8; f++) { let B = 0; while (admitted(f, B + 1)) B++; console.log(`frames ${f}: max application bytes admitted by the formula ${admitted(f, 0) ? B : 'none'}`); }
console.log('shipped limits check: f=4, B=4096 admitted =', admitted(4, 4096), ' V =', Math.round(V(4, 4096)), ' V+reserve =', Math.round(V(4, 4096) + M.driftFixed + M.driftFrame * 4));
process.exit(ok ? 0 : 1);
