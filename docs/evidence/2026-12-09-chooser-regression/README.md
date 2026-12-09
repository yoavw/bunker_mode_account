# Physical regression of the hardware-authorization workflow in the updated production extension (user-performed)

**Provenance.** Recorded from the maintainer's report after testing the updated **production** extension build (the build containing the Authorize/Revoke controls described in `docs/EXTENSION.md` §16) with physical devices. Not automated, not observed by the assistant. Chrome version, operating system, device firmware and Ethereum app versions were **not supplied** and are not recorded here; no raw transcripts or addresses are attached.

* **Trezor (physical, WebUSB):** the existing WebUSB authorization was revoked with the new control; the device was reauthorized through the extension's own UI; a transaction was then signed and executed. The native device chooser appeared; the Developer Tools workaround was **not** needed.
* **Ledger (physical, WebHID):** the existing WebHID authorization was revoked with the new control; the device was reauthorized through the extension's own UI; a transaction was then signed and executed. The native device chooser appeared; the Developer Tools workaround was **not** needed.

**What this verifies:** the native WebUSB and WebHID choosers appear from the wallet page's Authorize controls, and a freshly authorized device is then usable by the signing window, on both devices.

**What it does not verify:** the **locked-Ledger retry** (a failed derivation returning the signing window to a retryable state) has **not** been independently retested; the cancel path of the chooser was not reported; browser direct submission and rejection/disconnection remain unexercised on hardware.

**Open UX issue found (not a defect of the mechanism):** initiating an operation without prior hardware authorization does not guide the user to authorize; the user must find and use the separate controls. This is unacceptable for the eventual user-facing wallet and is recorded as future wallet-UX work (`docs/ROADMAP.md`, milestone 3): authorization should happen on demand within the operation workflow, with a contextual authorization button and automatic resumption of the pending operation, preserving every hardware lock, safety check, signing review and explicit signature approval. The manual controls may remain as advanced functionality. It does not block the current publication candidate.
