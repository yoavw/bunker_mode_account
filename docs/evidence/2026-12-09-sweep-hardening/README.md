# 2026-12-09: second review of a1fc935 (sweep robustness, recovery)
Software keys, dev chain + Rundler v0.11.0, one machine; the dev chain was reset before the hardware-procedure rehearsal (it needs a fresh chain: its deterministic account would otherwise be "already deployed").
sweep-e2e 27 PASS (S7–S12 new/extended) · cli-e2e 33 · recovery-e2e 11 (R9 new) · wallet-e2e 33 · mempool-e2e 12 · software procedure rehearsal 76 PASS/2 skipped · hardware procedure with the software signer 22 PASS/1 skipped. Contracts unchanged (forge not re-run; no contract file changed).
