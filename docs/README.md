# Documentation index: current vs historical

**Current** (describes what the code does now; update with the code). The normative protocol specification is [`../PROJECT_SPEC.md`](../PROJECT_SPEC.md); the documents below elaborate it.
`SIGNATURE_FORMAT.md` (authentication format) · `KEY_DERIVATION.md` (derivation spec v2) · `SIMPLEACCOUNT_DIFF.md` · `STORAGE_LAYOUT.md` · `DEPLOYMENT.md` · `GAS_ESTIMATION.md` · `GAS_BENCHMARKS.md` · `BUNDLER_VALIDATION.md` · `THREAT_MODEL.md` · `RECOVERY.md` · `VERIFIER.md` · `OFFCHAIN_ARCHITECTURE.md` · `ADDRESS_RECORDS.md` · `WALLET.md` · `EXTENSION.md` · `INTEGRATORS.md` · `HARDWARE_COMPATIBILITY.md` · `ROADMAP.md` · `DEV_ENVIRONMENT.md` · `SOFTWARE_E2E.md` · `HARDWARE_E2E.md` · `HARDWARE_RETEST.md` · `FORMAL_VERIFICATION_PLAN.md` · `native/` (optional, experimental).

**Decision records and logs** (chronological; later entries win): `DECISIONS_PENDING.md` · `DESIGN.md` · `CHECKLIST.md`.

**Historical** (kept for evidence/rationale; may describe designs that were withdrawn): `PHASE0_FINDINGS.md` · `EXTENSION_PLAN.md` · `SIMPLIFICATION_REPORT.md` · `evidence/` (raw run outputs; user-performed physical results are labelled as such) · the *original* project specification (with its dated revisions) is **not** in this repository: it is retained only in the private development history. `../PROJECT_SPEC.md` is the single current normative specification; "spec §…" references in historical files point to that original.

**Local vs public deployments.** Every address, block number and account in these documents comes from a **local development chain** (geth `--dev`, chain id 1337) or a local test. **Nothing has been deployed to any public network or testnet.** The deterministic implementation/factory addresses in `DEPLOYMENT.md` are what the *CREATE2 deployer would produce* for this source revision; they are not claims that code exists there.
