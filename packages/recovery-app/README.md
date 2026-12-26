# @bunker/recovery-app

The standalone, stateless Bunker Mode recovery page: one self-contained file, `dist/recovery.html`. User guide: [`docs/recovery/USER_GUIDE.md`](../../docs/recovery/USER_GUIDE.md). Physical-device test procedure: [`docs/recovery/PHYSICAL_TEST_PROCEDURE.md`](../../docs/recovery/PHYSICAL_TEST_PROCEDURE.md). Dependency graph, gates and CSP: [`docs/recovery/DEPENDENCIES.md`](../../docs/recovery/DEPENDENCIES.md).

## Build

From the **repository root**:

```bash
npm ci --include=dev
npm run build:recovery        # writes packages/recovery-app/dist/recovery.html and prints its SHA-256
```

`npm run build:recovery` rebuilds the workspace packages the page bundles (`@bunker/core`, `signer-trezor`, `wallet`, `verifier`, `recovery-core`) before bundling; building only inside `packages/recovery-app` (for example `tsc` or `build:self`) bundles whatever stale `dist` of those packages is on disk and can fail or produce a page that does not match the source.

The build runs the artifact gates and a deterministic double build. The test build (`npm run build:test -w @bunker/recovery-app`, `dist-test/`) contains a test hook and must never be used for real recovery.
