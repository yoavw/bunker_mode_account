# Browser feasibility probes for a saved single-file recovery page (R0)

Evidence only; no recovery logic. Run: `node run.mjs` (docker `bunker-chromium` = Debian Chromium 156 headless, port 9334; needs the dev chain on :8545 and Rundler on :3000 only for the CORS rows) and `node cors-run.mjs`. Results and their limits are summarized in `docs/recovery/R0_DESIGN.md` §5. **Headless Chromium has no USB/HID chooser and no extension file-URL toggle: these probes do not show what a user's stable Chrome does.** They must be repeated on stable Chrome before any claim that opening the saved file works.
