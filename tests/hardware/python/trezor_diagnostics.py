#!/usr/bin/env python3
"""Bunker Mode Trezor hardware diagnostics, python-trezor (trezorlib) backend.

Independent of the JavaScript stack: it uses only the official `trezorlib` (LGPL-3.0, installed by YOU with
pip; nothing of it is copied or redistributed here). It executes the SAME test plan as the JS diagnostics
(python/plan.json is generated from the JS sources) and writes the SAME report schema (v2).

What it does / does not do
  * Derives ADDRESSES only (no on-screen display, no public keys, no xpubs) on the catalogue paths.
  * Signs SYNTHETIC messages only, and only on the two dedicated test paths.
  * Never calls any settings API unless --safety-workflow / --trezor-transition is given AND you type a consent
    phrase AND the device is in Strict mode. It never requests PromptAlways and never touches a device already
    in a Prompt mode.
  * Host prerequisites (modules, local signature verification) are checked BEFORE the device is opened
    (--preflight runs only that). A missing module is never reported as a device failure.
  * Reports contain no seeds, keys, public keys, raw signatures, hashes or real addresses (salted 4-byte
    fingerprints only).

Run:  python3 trezor_diagnostics.py --preflight ; python3 trezor_diagnostics.py --suite focus   (see README.md)
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import inspect
import json
import os
import platform
import re
import secrets
import sys
import time
from pathlib import Path

TOOL = {"name": "bunker-hw-diagnostics-python", "version": "0.2.0"}
SCHEMA = "bunker-hw-diagnostics/v2"
HERE = Path(__file__).resolve().parent
H = 0x80000000
SUITES = ["quick", "standard", "full", "safety", "focus", "transition", "path8"]

# ---------------------------------------------------------------- helpers ---


def sanitize(s) -> str:
    s = str(s if s is not None else "")
    s = re.sub(r"0x[0-9a-fA-F]{40,}", "0x<redacted>", s)
    s = re.sub(r"\b[0-9a-fA-F]{64,}\b", "<hex-redacted>", s)
    s = re.sub(r"/home/[^/\s]+", "~", s)
    s = re.sub(r"/Users/[^/\s]+", "~", s)
    s = re.sub(r"[A-Za-z]:\\Users\\[^\\\s]+", "~", s)
    return s[:600]


def fmt_path(path) -> str:
    return "m/" + "/".join(f"{p - H}'" if p >= H else str(p) for p in path)


def norm(s) -> str:
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())


class DiagnosticUnsupported(Exception):
    pass


class HostDependencyError(Exception):
    pass


class DeviceDeclined(Exception):
    """User declined to relax safety checks."""


def is_host_dependency_error(exc) -> bool:
    return isinstance(exc, (HostDependencyError, ModuleNotFoundError, ImportError)) or bool(re.search(r"No module named|ModuleNotFoundError|Cannot find (module|package)", str(exc)))


def classify(exc) -> dict:
    name = type(exc).__name__
    msg = sanitize(getattr(exc, "message", None) or str(exc) or name)
    hay = f"{name} {msg}"
    out = {"category": "unknown", "message": msg, "exception": name}
    code = getattr(exc, "code", None)
    if code is not None:
        out["sdkCode"] = sanitize(str(code))
        hay += f" {code}"
    if isinstance(exc, DiagnosticUnsupported):
        out["category"] = "unsupported_method"
    elif is_host_dependency_error(exc):
        out["category"] = "host_dependency"
    elif re.search(r"forbidden key path", hay, re.I):
        out["category"] = "path_forbidden"
    elif re.search(r"Cancelled|ActionCancelled|PinCancelled|rejected|denied", hay, re.I):
        out["category"] = "user_rejected"
    elif re.search(r"not support|unsupported|Failure_UnexpectedMessage|Unexpected ?message|firmware.*(old|required|update)|Outdated", hay, re.I):
        out["category"] = "unsupported_method"
    elif re.search(r"PinExpected|PinInvalid|pin|locked", hay, re.I):
        out["category"] = "device_locked"
    elif re.search(r"TransportException|DeviceIsBusy|No Trezor|not found|disconnected|Unable to open|access|LIBUSB|permission|WebUsb|bridge", hay, re.I):
        out["category"] = "transport_unavailable"
    elif re.search(r"timeout|timed out", hay, re.I):
        out["category"] = "timeout"
    elif re.search(r"DataError|ProcessError|invalid path|path", hay, re.I):
        out["category"] = "path_or_data_rejected"
    return out


# Categories that MIGHT mean the device/session is gone: the runner re-probes before treating them as fatal.
SUSPECT_FATAL = {"app_not_open", "device_locked", "transport_unavailable", "timeout", "class_not_supported", "instruction_not_supported", "sdk_error", "device_error", "unknown"}
UNSUPPORTED = {"instruction_not_supported", "class_not_supported", "unsupported_method"}


def failure_class(category) -> str:
    if category == "host_dependency":
        return "host_dependency"
    if category in ("transport_unavailable", "device_unreachable", "timeout", "device_locked"):
        return "comm_failure"
    if category in UNSUPPORTED:
        return "unsupported"
    if category in ("user_rejected", "path_forbidden", "path_or_data_rejected", "safety_declined", "safety_change_rejected"):
        return "device_refused"
    return "device_error"


def is_path_warning_prompt(p) -> bool:
    return bool(re.search(r"DerivationPath", str(p), re.I))


def outcome_of(r: dict) -> str:
    s = r.get("status")
    if s == "pass":
        return "signed_and_verified" if r.get("signatureVerifiedAgainstDerivedAddress") is True else "ok"
    if s == "verify_failed":
        return "signed_but_local_verification_failed"
    if s == "host_error":
        return "host_dependency_problem"
    if s == "unsupported":
        return "device_unsupported"
    if s == "skipped":
        return "skipped_by_user"
    if s == "not_executable":
        return "not_run"
    if s == "fail":
        return {"comm_failure": "device_communication_failure", "device_refused": "device_refused", "unsupported": "device_unsupported", "host_dependency": "host_dependency_problem", "device_error": "device_error"}[failure_class((r.get("error") or {}).get("category"))]
    return str(s)


# --------------------------------------------------------------- verifying ---


def recover_address(digest_hex: str, sig: bytes) -> str:
    from eth_keys import keys

    if len(sig) != 65:
        raise ValueError("unexpected signature length")
    v = sig[64]
    v = v - 27 if v >= 27 else v
    s = keys.Signature(vrs=(v, int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:64], "big")))
    return s.recover_public_key_from_msg_hash(bytes.fromhex(digest_hex[2:])).to_checksum_address().lower()


def verify_signature(digest_hex: str, sig: bytes, addr: str) -> bool:
    """THE function used to verify device signatures (and by the self-test)."""
    return recover_address(digest_hex, sig) == addr.lower()


def verification_selftest() -> int:
    """Host-side self-test, run BEFORE any device interaction: signs plan digests locally with a public throw-away
    key and pushes them through verify_signature; also recomputes two personal_sign digests with eth_hash so a broken
    keccak backend is caught. Raises on any problem."""
    from eth_hash.auto import keccak
    from eth_keys import keys

    plan = json.loads((HERE / "plan.json").read_text())
    key = keys.PrivateKey(hashlib.sha256(b"bunker-hw-diagnostics/selftest-key/v1").digest())
    addr = key.public_key.to_checksum_address()
    n = 0
    for mid in ("personal.text", "typed.rotation", "typedhash.rotation", "canon.lf"):
        m = plan["messages"].get(mid)
        if m is None:
            raise RuntimeError(f"plan.json lacks message {mid}: regenerate it (node bin/export-plan.mjs)")
        if m["mode"] == "personal":
            data = bytes.fromhex(m["hex"][2:])
            if "0x" + keccak(b"\x19Ethereum Signed Message:\n" + str(len(data)).encode() + data).hex() != m["digest"]:
                raise RuntimeError(f"keccak backend disagrees with the plan digest for {mid}")
        s = key.sign_msg_hash(bytes.fromhex(m["digest"][2:]))
        sig = s.r.to_bytes(32, "big") + s.s.to_bytes(32, "big") + bytes([s.v + 27])
        if not verify_signature(m["digest"], sig, addr):
            raise RuntimeError(f"local signature verification self-test failed for {mid}")
        if verify_signature("0x" + "11" * 32, sig, addr):
            raise RuntimeError(f"local verification accepted a wrong digest ({mid})")
        n += 1
    return n


def pinned_trezor_version() -> str | None:
    try:
        for line in (HERE / "requirements.txt").read_text().splitlines():
            m = re.match(r"\s*trezor==([0-9.]+)", line)
            if m:
                return m.group(1)
    except OSError:
        pass
    return None


def preflight(out=print) -> bool:
    """Host checks, NO device contact. Prints a checklist; returns True when a run may start."""
    from importlib import metadata

    FIX = f"python3 -m venv .venv && . .venv/bin/activate && pip install -r {HERE / 'requirements.txt'}"
    rows, blocked = [], False
    summary = []

    def ok(n, d=""):
        rows.append(("ok", n, d, None))

    def warn(n, d, fix=None):
        rows.append(("warn", n, d, fix))

    def bad(n, d, fix=FIX):
        nonlocal blocked
        blocked = True
        rows.append(("FAIL", n, d, fix))

    if sys.version_info >= (3, 9):
        ok("Python", platform.python_version())
        summary.append(f"python {platform.python_version()}")
    else:
        bad("Python", f"{platform.python_version()} is too old (need >= 3.9)", "install Python 3.9 or newer")

    def ver(dist):
        try:
            return metadata.version(dist)
        except metadata.PackageNotFoundError:
            return None

    tv = ver("trezor")
    pin = pinned_trezor_version()
    try:
        import trezorlib  # noqa: F401

        if tv is None:
            tv = getattr(trezorlib, "__version__", "unknown")
        if pin and tv != pin:
            if tv.startswith("0.13"):
                warn("trezorlib", f"{tv} (pinned {pin})", f"0.13.x has no session API: only the legacy client path is attempted (untested), Safe 7/THP is unsupported. Upgrade: {FIX}")
            else:
                warn("trezorlib", f"{tv} differs from the pinned {pin}", f"pip install trezor=={pin}")
        else:
            ok("trezorlib", tv)
        summary.append(f"trezorlib {tv}")
    except Exception as e:  # noqa: BLE001
        bad("trezorlib", f"cannot import ({str(e).splitlines()[0] if str(e) else type(e).__name__})")
    try:
        import eth_keys  # noqa: F401

        ok("eth-keys", ver("eth-keys") or "")
        summary.append(f"eth-keys {ver('eth-keys') or '?'}")
    except Exception as e:  # noqa: BLE001
        bad("eth-keys", f"cannot import ({e}): local signature verification is impossible; no device run is allowed")
    try:
        from eth_hash.auto import keccak

        keccak(b"")
        ok("eth-hash (keccak backend)", ver("eth-hash") or "")
    except Exception as e:  # noqa: BLE001
        bad("eth-hash (keccak backend)", f"unusable ({e}); needs eth-hash[pycryptodome]")
    if not blocked:
        try:
            n = verification_selftest()
            ok("local signature verification", f"self-test passed ({n} digest kinds): device signatures can be verified on this host")
            summary.append(f"verification self-test passed ({n} digest kinds)")
        except Exception as e:  # noqa: BLE001
            bad("local signature verification", str(e).splitlines()[0] if str(e) else type(e).__name__)
    out("\nBunker diagnostics PYTHON host preflight - no device is contacted\n")
    for s, n, d, fix in rows:
        out(f"  {'✔' if s == 'ok' else '!' if s == 'warn' else '✖'} {n.ljust(30)} {d}")
        if fix:
            out(f"      FIX: {fix}")
    out("\nPreflight FAILED: fix the items marked ✖ before touching a device.\n" if blocked else "\nPreflight passed.\n")
    out(("FAILED: " if blocked else "OK: ") + ", ".join(summary))
    return not blocked


# ------------------------------------------------------- trezorlib adapter ---


class TrezorLibAdapter:
    """Thin compatibility layer over trezorlib: >=0.20 (session API) and, best-effort, 0.13.x (client API)."""

    family = "trezor"
    is_mock = False
    prompt_source = "protocol"  # ButtonRequest callback: protocol-level prompts, NOT the user's physical presses

    def __init__(self):
        self.prompts: list[str] = []
        self.client = None
        self.session = None
        self.api = None
        self.transport_name = "python-trezor"
        self.environment = f"python {platform.python_version()} {platform.system()} {platform.machine()}"

    # -- connection
    def _on_button(self, br):
        code = getattr(br, "code", None)
        self.prompts.append(re.sub(r"^ButtonRequest_", "", getattr(code, "name", str(code))))

    def open(self):
        import trezorlib  # noqa: F401
        from trezorlib import client as tc

        self.lib_version = getattr(trezorlib, "__version__", "unknown")
        self.transport_name = f"python-trezor {self.lib_version}"
        params = inspect.signature(tc.get_default_client).parameters
        if "app_name" in params:  # trezorlib >= 0.20: sessions, THP capable
            self.api = "session"

            def pin_cb(_req):
                raise RuntimeError("PIN entry on the host (Model One matrix) is not supported by this tool")

            self.client = tc.get_default_client("Bunker Mode HW diagnostics", button_callback=self._on_button, pin_callback=pin_cb)
            self.session = tc.get_default_session(self.client)
        else:  # older trezorlib (0.13.x): UNTESTED best effort
            self.api = "client"
            from trezorlib import ui as tui

            outer = self

            class _Ui:
                def button_request(self, br):
                    outer._on_button(br)

                def get_pin(self, code=None):
                    raise RuntimeError("PIN entry on the host is not supported by this tool")

                def get_passphrase(self, available_on_device):
                    return tui.PASSPHRASE_ON_DEVICE if available_on_device else ""

            self.client = tc.get_default_client(ui=_Ui())
            self.session = self.client

    @property
    def _dev(self):
        return self.session  # object passed as first arg to trezorlib.ethereum/device functions

    def features(self):
        s = self.session if self.api == "session" else self.client
        refresh = getattr(s, "refresh_features", None)
        return refresh() if refresh else s.features

    def safety_level(self):
        lvl = getattr(self.features(), "safety_checks", None)
        return getattr(lvl, "name", None) if lvl is not None else None

    def info(self):
        f = self.features()
        model = getattr(f, "internal_model", None) or getattr(f, "model", None)
        return {
            "model": model,
            "vendor": getattr(f, "vendor", None),
            "firmware": f"{f.major_version}.{f.minor_version}.{f.patch_version}",
            "safetyChecks": self.safety_level() or "unknown",
            "pinProtection": getattr(f, "pin_protection", None),
            "passphraseProtection": getattr(f, "passphrase_protection", None),
            "unlocked": getattr(f, "unlocked", None),
            "bootloaderMode": bool(getattr(f, "bootloader_mode", False)),
            "initialized": getattr(f, "initialized", None),
            "trezorlib": self.lib_version,
            "trezorlibApi": self.api,
        }

    def probe(self):
        self.features()

    def conditions(self):
        return {"safetyChecks": self.safety_level() or "unknown"}

    def host_check(self):
        import trezorlib  # noqa: F401  (a missing/old module is a HOST problem, never a device failure)

    # -- operations (every call returns (value, prompts))
    def _drain(self):
        p, self.prompts = self.prompts, []
        return p

    def drain_prompts(self):
        return self._drain()

    def get_address(self, path):
        from trezorlib import ethereum

        self._drain()
        addr = ethereum.get_address(self._dev, list(path), show_display=False)
        return addr, self._drain()

    def sign_personal(self, path, data: bytes):
        from trezorlib import ethereum

        self._drain()
        r = ethereum.sign_message(self._dev, list(path), data)
        return bytes(r.signature), self._drain()

    def sign_typed(self, path, typed_data):
        from trezorlib import ethereum

        self._drain()
        import copy

        r = ethereum.sign_typed_data(self._dev, list(path), copy.deepcopy(typed_data), metamask_v4_compat=True)
        return bytes(r.signature), self._drain()

    def sign_typed_hashed(self, path, domain_separator_hex, message_hash_hex):
        from trezorlib import ethereum

        self._drain()
        r = ethereum.sign_typed_data_hash(self._dev, list(path), bytes.fromhex(domain_separator_hex[2:]), bytes.fromhex(message_hash_hex[2:]))
        return bytes(r.signature), self._drain()

    def apply_safety_checks(self, level_name: str):
        from trezorlib import device, messages

        device.apply_settings(self._dev, safety_checks=getattr(messages.SafetyCheckLevel, level_name))

    def abort(self):
        try:
            (self.session if self.api == "session" else self.client).cancel()
        except Exception:
            pass

    def close(self):
        try:
            if self.api == "session" and self.session is not None:
                self.session.close()
        except Exception:
            pass
        try:
            if self.client is not None and hasattr(self.client, "__exit__"):
                self.client.__exit__(None, None, None)
        except Exception:
            pass



# ------------------------------------------------- manual observation text ---
# Wording mirrors src/interact.mjs: announce BEFORE every test that needs the human, observe IMMEDIATELY AFTER it.

OBSERVE_TEXT = {
    "display": "WHAT the device displayed for the message (full readable text / hex string / only a hash or blind-signing warning / truncated / other)",
    "newlines": 'HOW line breaks looked in the text (real line breaks / a literal "\\n" / lost, lines run together / not applicable)',
    "fields": "WHICH EIP-712 fields were shown (domain, each message field by name, long bytes values complete or truncated)",
    "screens": "SCREENS: pages you had to scroll/swipe/page through to read everything",
    "confirmations": "CONFIRMATIONS: button presses / taps / holds that approve or reject (count them separately from screens)",
}
DISPLAY_CHOICES = [("full-readable", "the full message, readable"), ("hex-message", "a hex string of the message"), ("hash-only-or-blind", "only a hash, or a blind-signing warning"),
                   ("truncated", "partial / truncated"), ("other", "other (add a note)"), ("unknown", "I did not look / can't tell")]
NEWLINE_CHOICES = [("line-breaks", "real line breaks"), ("literal-backslash-n", "a literal \\n"), ("lost", "lines ran together"), ("not-applicable", "n/a"), ("unknown", "unknown")]


def announce(t: dict, ctx: dict, view: dict) -> str:
    L = []
    where = f" ({ctx['index']} of {ctx['total']})" if ctx.get("index") else ""
    L.append(f"--- {t['id']}{where} ---")
    fam = ctx.get("family") or "device"
    if t["kind"] == "sign":
        label = view["msgLabel"]
        what = {"personal": f"personal_sign (EIP-191) of {view['msgBytes']} bytes: \"{label}\"", "typed": f"full structured EIP-712 signing: \"{label}\"",
                "typedhash": f"EIP-712 signing from a precomputed domain-separator + message hash: \"{label}\""}[t["mode"]]
        L.append(f"ABOUT TO: ask the {fam} to sign {what} with the dedicated test key at {fmt_path(view['path'])}.")
        if view.get("msgText"):
            L.append(f"MESSAGE (ASCII, {view['msgBytes']} bytes):\n" + "\n".join("    | " + x for x in view["msgText"].split("\n")))
    elif t["kind"] == "derive":
        L.append(f"ABOUT TO: ask the {fam} for the address at {fmt_path(view['path'])} (no on-screen address display requested, nothing is signed).")
    elif t["kind"] == "strict-check":
        L.append(f"ABOUT TO: ask for the address at {fmt_path(view['path'])} once more AFTER the restore. EXPECTED: the Trezor refuses it (\"Forbidden key path\"), with no screen to confirm. If it shows a warning instead, the restore did not take effect.")
    else:
        L.append(f"ABOUT TO: {t['title']}")
    if ctx.get("relaxed") or ctx.get("safety") in ("PromptTemporarily", "PromptAlways"):
        L.append('EXPECT (Trezor, Prompt mode): an "unknown derivation path" warning screen first (this is a confirmation too), then the message screens.')
    else:
        L.append("EXPECT (Trezor, Strict): standard-shaped paths proceed silently; any other path is refused with no screen.")
    obs = [k for k in (t.get("observe") or []) if k in OBSERVE_TEXT]
    if obs:
        L.append("OBSERVE DURING THIS OPERATION (you will be asked right afterwards; it is fine to answer \"unknown\"):")
        for i, k in enumerate(obs):
            L.append(f"  {i + 1}. {OBSERVE_TEXT[k]}")
        if "screens" in obs or "confirmations" in obs:
            L.append("  Count screens and confirmations NOW, separately. The tool also records protocol-level button requests itself where the protocol exposes them; those are not your presses.")
    else:
        L.append("NOTHING to count or note for this one.")
    return "\n".join(L)


def automatic_summary(auto: dict) -> str:
    if auto.get("source") == "not_exposed":
        return f"Not exposed by this device protocol (the {auto.get('family', 'device')} gives the host no screen/button information): only your own observation exists."
    n = len(auto.get("buttonRequests") or [])
    return f"{n} protocol-level button request(s){': ' + ', '.join(auto['buttonRequests']) if n else ''}. These are what the device asked the host to wait for; they are not a count of your physical presses."


# ---------------------------------------------------------------- selection ---


def matches_selector(t: dict, sel) -> bool:
    return any((t["id"].startswith(s[:-1]) if s.endswith("*") else t["id"] == s or t["group"] == s) for s in sel)


def select_plan(plan, only=None, skip=None):
    only, skip = only or [], skip or []
    unmatched = [s for s in [*only, *skip] if not any(matches_selector(t, [s]) for t in plan)]
    return [t for t in plan if (not only or matches_selector(t, only)) and not matches_selector(t, skip)], unmatched


def build_plan(plan_json: dict, suite: str, only=None, skip=None):
    items = [t for t in plan_json["suites"][suite] if not t.get("families") or "trezor" in t["families"]]
    return select_plan(items, only, skip)


# ------------------------------------------------------------------ runner ---


class Runner:
    def __init__(self, adapter, suite, interact=None, salt=None, user_supplied=None, relaxed_consent=None, progress=print,
                 only=None, skip=None, resume=None, force=False, verifier=None, selftest=None):
        self.a = adapter
        self.suite = suite
        self.interact = interact
        self.salt = salt or secrets.token_hex(16)
        self.user = user_supplied or {}
        self.consent = relaxed_consent
        self.progress = progress
        self.plan = json.loads((HERE / "plan.json").read_text())
        self.only, self.skip = only or [], skip or []
        self.items, self.unmatched = build_plan(self.plan, suite, self.only, self.skip)
        self.resume, self.force = resume, force
        self.verifier = verifier or verify_signature
        self.selftest = selftest or verification_selftest
        self.derived: dict[str, str] = {}
        self.fp_by_id: dict[str, str] = {}
        self.results: list[dict] = []
        self.fatal = None
        self.safety = None
        self.relaxed_active = False
        self.user_aborted = False
        self.conds: dict = {}
        self.device_safety = None
        self.prev: dict[str, dict] = {}
        self.base: dict = {}
        self.notes: list[str] = []

    safety_requested = False

    def fp(self, addr):
        return hashlib.sha256((self.salt + addr.lower()).encode()).hexdigest()[:8]

    def push(self, r):
        r.setdefault("outcome", outcome_of(r))
        self.results.append(r)
        self.progress(self.line(r))
        return r

    # -- primitives
    def get_addr(self, path):
        key = fmt_path(path)
        t0 = time.perf_counter()
        addr, prompts = self.a.get_address(path)
        self.derived[key] = addr
        return addr, (time.perf_counter() - t0) * 1000, prompts

    def judge(self, exc) -> dict:
        c = classify(exc)
        if isinstance(exc, DiagnosticUnsupported) or c["category"] not in SUSPECT_FATAL:
            return c
        try:
            self.a.probe()
            c["deviceStillResponsive"] = True
        except Exception as pe:  # noqa: BLE001
            pc = classify(pe)
            self.fatal = {**pc, "category": "device_unreachable"} if pc["category"] in ("unknown", "timeout") else pc
            c["deviceStillResponsive"] = False
        return c

    def automatic(self, prompts):
        if getattr(self.a, "prompt_source", "not_exposed") == "protocol":
            return {"source": "protocol", "buttonRequests": prompts}
        return {"source": "not_exposed", "family": "trezor"}

    def refresh_conditions(self):
        try:
            self.device_safety = (self.a.info() or {}).get("safetyChecks")
        except Exception:  # noqa: BLE001
            pass
        self.conds = self.a.conditions() if hasattr(self.a, "conditions") else {"safetyChecks": self.device_safety}

    def test_path(self, tp_id):
        return self.plan["testPaths"][tp_id]

    def view(self, t):
        v = {"path": None}
        if t["kind"] == "sign":
            m = self.plan["messages"][t["msgId"]]
            v.update(path=self.test_path(t["testPathId"])["path"], msgLabel=m["label"], msgText=m.get("text"), msgBytes=(len(m["hex"]) - 2) // 2 if "hex" in m else 0)
        elif t["kind"] == "derive":
            v["path"] = t["entry"]["path"]
        elif t["kind"] == "strict-check":
            v["path"] = t["path"]
        return v

    def ctx(self, i=0, n=0):
        return {"family": "trezor", "safety": self.device_safety, "relaxed": self.relaxed_active, "index": i, "total": n}

    def before(self, t, i, n):
        interactive = t["kind"] in ("sign", "strict-check") or (t["kind"] == "derive" and t.get("observe"))
        if not self.interact or not interactive:
            return "go"
        r = self.interact.before(t, self.ctx(i, n), self.view(t))
        if r == "abort":
            self.user_aborted = True
        return r

    def after(self, t, prompts):
        if not self.interact or not t.get("observe"):
            return None
        return self.interact.after(t, self.automatic(prompts), self.ctx())

    # -- signing
    def ensure_address(self, tp):
        key = fmt_path(tp["path"])
        if key in self.derived:
            return self.derived[key]
        t = {"kind": "derive", "id": f"derive.implicit.{tp['id']}", "group": "derive-implicit", "title": f"derive {key} (needed by a signing test)",
             "entry": {"id": f"implicit.{tp['id']}", "path": tp["path"], "note": "", "realWalletPath": False},
             "needsRelaxed": tp["id"] == "test.hardened", "observe": ["screens", "confirmations"]}
        res = self.run_item(t, 0, 0, implicit=True)
        if res["status"] != "pass":
            err = RuntimeError(f"cannot derive the test key: {(res.get('error') or {}).get('message') or res.get('reason')}")
            err.implicit_derive_failed = res  # type: ignore[attr-defined]
            raise err
        return self.derived[key]

    def produce(self, path, msg_id):
        tp = next((tp for tp in self.plan["testPaths"].values() if tp["path"] == list(path)), None)
        if tp is None:
            raise RuntimeError(f"refusing to sign with non-test path {fmt_path(path)}")
        m = self.plan["messages"][msg_id]
        t0 = time.perf_counter()
        if m["mode"] == "personal":
            sig, prompts = self.a.sign_personal(path, bytes.fromhex(m["hex"][2:]))
        elif m["mode"] == "typed":
            sig, prompts = self.a.sign_typed(path, m["typedData"])
        else:
            sig, prompts = self.a.sign_typed_hashed(path, m["domainSeparator"], m["messageHash"])
        return {"sig": sig, "digest": m["digest"], "ms": round((time.perf_counter() - t0) * 1000), "prompts": prompts}

    def verify(self, digest, sig, addr):
        """Local verification, separate from production: a host problem can never look like a device failure."""
        try:
            return {"state": "ok" if self.verifier(digest, sig, addr) else "failed"}
        except Exception as e:  # noqa: BLE001
            c = classify(HostDependencyError(str(e)))
            c["class"] = "host_dependency"
            return {"state": "error", "error": c}

    def sign_once(self, path, msg_id):
        tp = next((tp for tp in self.plan["testPaths"].values() if tp["path"] == list(path)), None)
        if tp is None:
            raise RuntimeError(f"refusing to sign with non-test path {fmt_path(path)}")
        addr = self.ensure_address(tp)
        p = self.produce(path, msg_id)
        return {**p, "v": self.verify(p["digest"], p["sig"], addr)}

    def do_sign(self, t):
        tp = self.test_path(t["testPathId"])
        addr = self.ensure_address(tp)
        p = self.produce(tp["path"], t["msgId"])
        v = self.verify(p["digest"], p["sig"], addr)
        m = self.plan["messages"][t["msgId"]]
        out = {"path": fmt_path(tp["path"]), "messageKind": t["mode"], "messageLabel": m["label"], "confirmation": {"required": True}, "devicePrompts": p["prompts"], "signMs": p["ms"],
               "signature": {"produced": True}, "localVerification": v["state"], "automatic": self.automatic(p["prompts"]),
               "signatureVerifiedAgainstDerivedAddress": True if v["state"] == "ok" else False if v["state"] == "failed" else None}
        if m.get("text"):
            out["messageBytes"] = (len(m["hex"]) - 2) // 2
        out["observed"] = self.after(t, p["prompts"])
        if out["observed"] is None:
            del out["observed"]
        if v["state"] == "ok":
            out["status"] = "pass"
        elif v["state"] == "failed":
            out["status"] = "verify_failed"
            out["error"] = {"category": "signature_mismatch", "class": "verification", "message": "a signature was produced, but the recovered signer != the address derived for this path"}
        else:
            out["status"] = "host_error"
            out["error"] = v["error"]
        return out

    @staticmethod
    def stats(ms):
        s = sorted(ms)
        r = lambda x: round(x, 1)  # noqa: E731
        return {"n": len(s), "minMs": r(s[0]), "medianMs": r(s[len(s) // 2]), "maxMs": r(s[-1])}

    def run_rotation(self, t) -> dict:
        tp = self.test_path(t["testPathId"])
        cur = list(tp["path"])
        nxt = list(cur)
        nxt[-1] = cur[-1] + 1
        counters = {"deriveCalls": 0, "signCalls": 0, "devicePrompts": []}
        steps = {}
        t0 = time.perf_counter()
        for p in (cur, nxt):
            _, _, pr = self.get_addr(p)
            counters["deriveCalls"] += 1
            counters["devicePrompts"] += pr
        for name, mid in (("personal", "rot.personal"), ("personalText", "rot.personalText"), ("typed", "rot.typed"), ("typedHashed", "rot.typedHashed")):
            if self.fatal:
                steps[name] = {"status": "not_executable", "reason": f"aborted: {self.fatal['category']}"}
                continue
            try:
                r = self.sign_once(cur, mid)
                counters["signCalls"] += 1
                counters["devicePrompts"] += r["prompts"]
                st = {"ok": "pass", "failed": "verify_failed", "error": "host_error"}[r["v"]["state"]]
                steps[name] = {"status": st, "ms": r["ms"]}
            except Exception as e:  # noqa: BLE001
                if hasattr(e, "implicit_derive_failed"):
                    raise
                c = self.judge(e)
                steps[name] = {"status": "unsupported" if c["category"] in UNSUPPORTED else "host_error" if c["category"] == "host_dependency" else "fail", "error": c}
        attempted = [s for s in steps.values() if s["status"] in ("pass", "fail", "verify_failed", "host_error")]
        out = {
            "path": fmt_path(cur), "nextPath": fmt_path(nxt), "steps": steps, "confirmation": {"required": True},
            "interactions": {**counters, "devicePrompts": sorted(set(counters["devicePrompts"]))},
            "totalMs": round((time.perf_counter() - t0) * 1000),
            "note": "A real rotation = derive current + derive next (no confirmation) + ONE signature (confirmation). All signing formats are timed independently here for comparison.",
            "automatic": self.automatic(sorted(set(counters["devicePrompts"]))),
        }
        sts = [s["status"] for s in attempted]
        out["status"] = "fail" if "fail" in sts else "verify_failed" if "verify_failed" in sts else "host_error" if "host_error" in sts else "pass" if sts else "unsupported"
        if out["status"] in ("fail", "verify_failed"):
            out["error"] = {"category": "device_error" if out["status"] == "fail" else "signature_mismatch", "message": "at least one rotation signing step did not succeed; see steps"}
        return out

    # -- one planned test
    def run_item(self, t, i=0, n=0, implicit=False) -> dict:
        res = {"id": t["id"], "group": t["group"], "title": t["title"]}
        kind = t["kind"]
        prev = self.prev.get(t["id"])
        if prev and not self.force and prev.get("status") in ("pass", "unsupported") and not implicit and prev.get("conditions", {}) == self.conds:
            self.base["resumedFrom"]["carried"] += 1
            return self.push({**prev, "carriedOver": True, "carriedFrom": self.resume.get("createdAt")})
        res["conditions"] = dict(self.conds)
        if t.get("needsRelaxed") and self.device_safety == "Strict" and not self.relaxed_active:
            return self.push({**res, "status": "not_executable", "reason": "strict_mode: this nonstandard path is forbidden while the Trezor is in Strict mode. Use --safety-workflow / --trezor-transition (asks for consent, restores Strict) or enable Prompt mode yourself.",
                              "error": {"category": "path_forbidden", "class": "device_refused", "message": "not attempted: Strict mode forbids this path"}})
        why = self.a.cannot_run(t) if hasattr(self.a, "cannot_run") else None
        if why:
            return self.push({**res, "status": "not_executable", "reason": why})
        go = self.before(t, i, n)
        if go in ("skip", "abort"):
            return self.push({**res, "status": "skipped", "reason": "run aborted by user" if go == "abort" else "skipped by user"})
        t0 = time.perf_counter()
        try:
            if kind == "derive":
                e = t["entry"]
                addr, _ms, prompts = self.get_addr(e["path"])
                self.fp_by_id[e["id"]] = self.fp(addr)
                res.update(status="pass", path=fmt_path(e["path"]), note=e.get("note", ""), confirmation={"required": False}, devicePrompts=prompts, automatic=self.automatic(prompts), addrFingerprint=self.fp(addr), realWalletPath=e.get("realWalletPath", False))
                if t.get("observe"):
                    o = self.after(t, prompts)
                    if o is not None:
                        res["observed"] = o
            elif kind == "strict-check":
                try:
                    _a, _m, prompts = self.get_addr(t["path"])
                    res.update(status="fail", devicePrompts=prompts, error={"category": "restore_not_effective", "class": "device_error", "message": "the hardened path was accepted after the restore: Strict is NOT back in effect"})
                except Exception as e:  # noqa: BLE001
                    if classify(e)["category"] == "path_forbidden":
                        res.update(status="pass", details={"observed": "path refused as expected"})
                    else:
                        raise
            elif kind == "precondition":
                if self.device_safety == "Strict":
                    res.update(status="pass", details={"safetyChecks": "Strict"})
                else:
                    res.update(status="not_executable", reason=f"device is in {self.device_safety or 'unknown'} mode, not Strict: the Strict -> Prompt -> Strict transition cannot be tested now, and nothing was changed (your setting is preserved). To test: restart the Trezor (a temporary Prompt mode lives in RAM and is cleared by a restart), or run `trezorctl set safety-checks strict` yourself, then repeat.")
            elif kind == "distinct":
                seen, dups = {}, []
                for k, f in self.fp_by_id.items():
                    if f in seen:
                        dups.append([seen[f], k])
                    else:
                        seen[f] = k
                if len(self.fp_by_id) < 2:
                    res.update(status="not_executable", reason="fewer than two paths derived in this run")
                else:
                    res.update({"status": "fail", "error": {"category": "path_collision", "message": f"distinct paths returned identical addresses: {dups}"}} if dups else {"status": "pass", "details": {"comparedPaths": len(self.fp_by_id)}})
            elif kind == "determinism":
                a, _, _ = self.get_addr(t["path"])
                b, _, _ = self.get_addr(t["path"])
                res.update({"status": "pass"} if a.lower() == b.lower() else {"status": "fail", "error": {"category": "nondeterministic", "message": "two derivations of one path differed"}})
            elif kind == "latency":
                ms, cold = [], None
                for k in range(t["n"]):
                    _, d, _ = self.get_addr(t["path"])
                    if k == 0:
                        cold = d
                    else:
                        ms.append(d)
                res.update(status="pass", details={"coldMs": round(cold), "warm": self.stats(ms)})
            elif kind == "scan":
                ms = []
                for k in range(t["n"]):
                    p = list(t["base"])
                    p[-1] = (H + 100 + k) if p[-1] & H else 100 + k
                    ms.append(self.get_addr(p)[1])
                res.update(status="pass", details={"derived": len(ms), "totalMs": round(sum(ms)), "perAddress": self.stats(ms)})
            elif kind == "sign":
                res.update(self.do_sign(t))
            elif kind == "rotation":
                res.update(self.run_rotation(t))
            else:
                raise RuntimeError(f"unknown kind {kind}")
        except Exception as e:  # noqa: BLE001
            if hasattr(e, "implicit_derive_failed"):
                res.update(status="not_executable", reason=f"needed derivation failed: {e}")
            else:
                c = self.judge(e)
                c["class"] = failure_class(c["category"])
                status = "not_executable" if isinstance(e, DiagnosticUnsupported) else "host_error" if c["category"] == "host_dependency" else "unsupported" if c["category"] in UNSUPPORTED else "fail"
                res.update(status=status, error=c)
                if isinstance(e, DiagnosticUnsupported):
                    res["reason"] = str(e)
                if kind == "sign" and self.interact and t.get("observe") and status != "not_executable":
                    try:  # the operation was attempted: a refusal screen is data too
                        o = self.after(t, [])
                        if o is not None:
                            res["observed"] = o
                    except Exception:  # noqa: BLE001
                        pass
        res["durationMs"] = round((time.perf_counter() - t0) * 1000)
        return self.push(res)

    # -- plan execution
    def run_plan(self, items=None):
        items = self.items if items is None else items
        self.refresh_conditions()
        for i, t in enumerate(items, 1):
            if self.fatal or self.user_aborted:
                self.push({"id": t["id"], "group": t["group"], "title": t["title"], "status": "not_executable", "reason": "run aborted by user" if self.user_aborted else f"aborted: {self.fatal['category']}"})
                continue
            self.run_item(t, i, len(items))

    @staticmethod
    def line(r):
        e = r.get("error")
        extra = f"  [{e['category']}] {e['message'][:100]}" if e else ""
        if r.get("reason") and not e:
            extra += f"  // {r['reason'][:100]}"
        pr = f"  (device prompt: {','.join(r['devicePrompts'])})" if r.get("devicePrompts") else ""
        co = "  (carried over)" if r.get("carriedOver") else ""
        return f"{(r.get('status') or '').ljust(14)} {r['id']}{co}{extra}{pr}"

    # -- Trezor temporary safety-check relaxation (see README / docs)
    def relaxed(self, fn):
        """Strict + consent: PromptTemporarily -> verify -> run -> restore Strict -> verify.
        Already PromptAlways/PromptTemporarily: untouched. NEVER requests PromptAlways. NEVER requests
        PromptTemporarily over PromptAlways (the firmware would overwrite the persisted PromptAlways with Strict)."""
        drain = getattr(self.a, "drain_prompts", None)
        initial = self.a.safety_level()
        if initial in ("PromptAlways", "PromptTemporarily"):
            self.progress(f"[safety] device already in {initial}: leaving it untouched")
            fn()
            return {"initialLevel": initial, "changed": False, "restored": None, "finalLevel": initial}
        if initial != "Strict":
            raise RuntimeError(f"cannot determine safety-check level (got {initial}); refusing to change settings")
        if not self.consent or not self.consent():
            raise DeviceDeclined("user declined to relax safety checks; nothing was changed")
        self.progress("[safety] requesting temporary Prompt mode (confirm on the device: hold-to-confirm)")
        if drain:
            drain()
        try:
            self.a.apply_safety_checks("PromptTemporarily")
        except Exception as e:  # noqa: BLE001
            c = classify(e)
            err = RuntimeError("the change was rejected on the device; nothing was changed" if c["category"] == "user_rejected" else f"could not apply temporary Prompt mode: {c['message']}")
            err.kind = "safety_change_rejected" if c["category"] == "user_rejected" else "device_failure"  # type: ignore[attr-defined]
            raise err from e
        lvl = self.a.safety_level()
        apply_prompts = drain() if drain else []
        if lvl != "PromptTemporarily":
            raise RuntimeError(f"device reported safety level {lvl} after the change; aborting")
        out = {"initialLevel": initial, "changed": True, "restored": False}
        failure = None
        try:
            fn()
        except BaseException as e:  # noqa: BLE001  (also KeyboardInterrupt: still restore)
            failure = e
        self.progress("[safety] restoring Strict (confirm on the device)")
        if drain:
            drain()
        try:
            self.a.apply_safety_checks("Strict")
            out["finalLevel"] = self.a.safety_level()
            out["restored"] = out["finalLevel"] == "Strict"
            if not out["restored"]:
                out["restoreError"] = f"device reports {out['finalLevel']} after restore request"
        except Exception as e:  # noqa: BLE001
            out["restored"] = False
            out["restoreError"] = sanitize(str(e))
        if drain:
            out["buttonRequests"] = {"applyPrompt": apply_prompts, "restore": drain()}
        if not out["restored"]:
            self.progress("[safety] !! COULD NOT RESTORE Strict. Unplug and replug the Trezor: temporary Prompt mode lives in RAM and is cleared on restart, which returns it to Strict. Check Trezor Suite settings afterwards.")
        if failure is not None:
            failure.safety = out  # type: ignore[attr-defined]
            raise failure
        return out

    def finish(self, device, **extra):
        counts: dict[str, int] = {}
        outcomes: dict[str, int] = {}
        for r in self.results:
            counts[r["status"]] = counts.get(r["status"], 0) + 1
            outcomes[r["outcome"]] = outcomes.get(r["outcome"], 0) + 1
        first = next((r for r in self.results if r["id"] == "device.info"), None)
        if first and first["status"] != "pass":
            self.base["resultType"] = "NO DEVICE REACHED: nothing was tested (see device.info error)"
        rep = {**self.base, "device": device, "counts": counts, "outcomes": outcomes, **extra,
               "saltNote": "addrFingerprint = first 4 bytes of sha256(salt||address); salt is per-run and not included.", "tests": json.loads(json.dumps(self.results, default=str))}
        return json.loads(json.dumps(rep), object_hook=lambda d: {k: (sanitize(v) if isinstance(v, str) else v) for k, v in d.items()})

    # -- whole run
    def run(self) -> dict:
        self.base = {
            "schema": SCHEMA, "tool": TOOL, "createdAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
            "resultType": "MOCK (NOT a physical-device result)" if getattr(self.a, "is_mock", False) else "physical-device",
            "suite": self.suite, "family": "trezor", "transport": self.a.transport_name, "environment": self.a.environment, "userSupplied": self.user,
            "selection": {"only": self.only, "skip": self.skip, **({"unmatchedSelectors": self.unmatched} if self.unmatched else {})},
        }
        # 0. host prerequisites: BEFORE any device contact
        try:
            n = self.selftest()
            hc = getattr(self.a, "host_check", None)
            if hc:
                hc()
            self.push({"id": "host.preflight", "group": "host", "title": "host prerequisites and local signature-verification self-test", "status": "pass", "outcome": "ok", "details": {"verificationChecks": n}})
        except Exception as e:  # noqa: BLE001
            c = classify(e)
            c["category"], c["class"] = "host_dependency", "host_dependency"
            c["advice"] = "Fix the host setup (python3 -m venv .venv && . .venv/bin/activate && pip install -r python/requirements.txt; run --preflight). No device was contacted."
            self.push({"id": "host.preflight", "group": "host", "title": "host prerequisites and local signature-verification self-test", "status": "host_error", "error": c})
            for t in self.items:
                self.push({"id": t["id"], "group": t["group"], "title": t["title"], "status": "not_executable", "reason": "host prerequisites missing: no device was contacted"})
            return self.finish({}, hostPreflight="failed")

        # 1. open + info
        device = {}
        t0 = time.perf_counter()
        try:
            self.a.open()
            device = self.a.info()
            self.push({"id": "device.info", "group": "device", "title": "device detection", "status": "pass", "durationMs": round((time.perf_counter() - t0) * 1000), "details": device})
        except Exception as e:  # noqa: BLE001
            c = classify(e)
            self.push({"id": "device.info", "group": "device", "title": "device detection", "status": "fail", "durationMs": round((time.perf_counter() - t0) * 1000), "error": c})
            self.fatal = c
        sm = norm(self.user.get("model"))
        if sm and re.search(r"nano|ledger|stax|flex", sm):
            self.base["userSuppliedWarnings"] = [f"user-supplied model \"{self.user['model']}\" does not look like a trezor device; the detected device is authoritative"]
        if self.resume:
            same = (not self.fatal and self.resume.get("family") == "trezor" and norm((self.resume.get("device") or {}).get("model")) == norm(device.get("model"))
                    and norm((self.resume.get("device") or {}).get("firmware")) == norm(device.get("firmware")))
            if not same:
                rd = self.resume.get("device") or {}
                self.notes.append(f"resume: the earlier report is for a different device/firmware ({norm(rd.get('model'))}|{norm(rd.get('firmware'))} vs {norm(device.get('model'))}|{norm(device.get('firmware'))}) or family: nothing carried over")
            else:
                self.prev = {r["id"]: r for r in self.resume.get("tests", [])}
            self.base["resumedFrom"] = {"createdAt": self.resume.get("createdAt"), "suite": self.resume.get("suite"), "carried": 0, "sameDevice": same}

        # 2. plan (inside / after the relaxed session)
        inside = [t for t in self.items if t.get("phase") != "after"]
        after_ = [t for t in self.items if t.get("phase") == "after"]
        if self.safety_requested and not self.fatal:
            tw = time.perf_counter()
            pre = [t for t in inside if t["kind"] == "precondition"]
            rest = [t for t in inside if t["kind"] != "precondition"]
            self.refresh_conditions()
            for t in pre:
                self.run_item(t, 1, 1)
            if any(r["id"] == "transition.precondition" and r["status"] != "pass" for r in self.results):
                for t in [*rest, *after_]:
                    self.push({"id": t["id"], "group": t["group"], "title": t["title"], "status": "not_executable", "reason": "precondition not met (see transition.precondition); nothing was changed"})
                self.safety = {"initialLevel": self.device_safety, "changed": False, "restored": None, "finalLevel": self.device_safety, "note": "not attempted: device not in Strict mode"}
            else:
                def body():
                    self.relaxed_active = True
                    try:
                        self.run_plan(rest)
                    finally:
                        self.relaxed_active = False

                title = "temporary safety-check relaxation: consent, apply, use, restore"
                try:
                    self.safety = self.relaxed(body)
                    self.push({"id": "safety.workflow", "group": "safety-workflow", "title": title, "status": "fail" if self.safety["changed"] and self.safety["restored"] is False else "pass", "durationMs": round((time.perf_counter() - tw) * 1000), "details": self.safety})
                    if after_:
                        self.run_plan(after_)
                except BaseException as e:  # noqa: BLE001
                    self.relaxed_active = False
                    c = classify(e)
                    c["trezorKind"] = getattr(e, "kind", "safety_declined" if isinstance(e, DeviceDeclined) else None)
                    c["class"] = failure_class(c["category"])
                    self.push({"id": "safety.workflow", "group": "safety-workflow", "title": title, "status": "fail", "durationMs": round((time.perf_counter() - tw) * 1000), "error": c, "details": getattr(e, "safety", None)})
                    self.safety = getattr(e, "safety", None) or {"aborted": c["trezorKind"] or "error"}
                    done = {r["id"] for r in self.results}
                    for t in self.items:
                        if t["id"] not in done:
                            self.push({"id": t["id"], "group": t["group"], "title": t["title"], "status": "not_executable", "reason": f"safety workflow: {c['trezorKind'] or c['category']}"})
                    if isinstance(e, KeyboardInterrupt):
                        raise
        else:
            self.run_plan()
        try:
            self.a.close()
        except Exception:  # noqa: BLE001
            pass
        extra = {}
        if self.safety:
            extra["safetyWorkflow"] = self.safety
        if self.notes:
            extra["notes"] = self.notes
        return self.finish(device, **extra)


# ----------------------------------------------------------------- summary ---


def analyse_derive(t):
    if t["status"] in ("not_executable", "skipped"):
        return "not_run"
    if t["status"] == "unsupported":
        return f"unsupported:{(t.get('error') or {}).get('category', 'unknown')}"
    if t["status"] == "host_error":
        return "host_dependency_problem"
    if t["status"] == "pass":
        return "accepted_with_device_warning" if any(is_path_warning_prompt(p) for p in t.get("devicePrompts") or []) else "accepted_silently"
    return f"rejected:{(t.get('error') or {}).get('category', 'unknown')}"


def fmt_obs(o):
    if o is None:
        return ""
    parts = [f"{k}={o[k]}" if k != "note" else f'note="{o[k]}"' for k in ("display", "newlines", "screens", "confirmations", "fields", "note") if o.get(k) is not None]
    return f"  [{' '.join(parts)}]" if parts else "  [no observation recorded]"


def summarize(rep: dict) -> str:
    T = rep["tests"]
    L = [f"Bunker Mode hardware diagnostics (python), tool v{rep['tool']['version']}", f"Result type : {rep['resultType']}", f"Family      : {rep['family']}   Transport: {rep['transport']}   Env: {rep['environment']}",
         f"Suite       : {rep['suite']}" + (f"  only={','.join(rep['selection']['only'])}" if rep.get("selection", {}).get("only") else "") + (f"  skip={','.join(rep['selection']['skip'])}" if rep.get("selection", {}).get("skip") else ""),
         f"Device      : {json.dumps(rep['device'])}"]
    if rep.get("userSupplied"):
        L.append(f"User-supplied: {json.dumps(rep['userSupplied'])}")
    for w in rep.get("userSuppliedWarnings", []):
        L.append(f"WARNING     : {w}")
    if rep.get("resumedFrom"):
        L.append(f"Resumed     : from {rep['resumedFrom']['createdAt']} ({rep['resumedFrom']['carried']} established result(s) carried over, not repeated)")
    for n in rep.get("notes", []):
        L.append(f"Note        : {n}")
    L += [f"Status      : {json.dumps(rep['counts'])}", f"Outcomes    : {json.dumps(rep.get('outcomes', {}))}"]
    if rep.get("safetyWorkflow"):
        L.append(f"Safety flow : {json.dumps(rep['safetyWorkflow'])}")
    L.append("")
    der = [t for t in T if t["id"].startswith("derive.") and t.get("path") and not t["id"].startswith("derive.implicit")]
    if der:
        L.append("== Derivation path acceptance (derive only, no signing) ==")
        for t in der:
            L.append(f"  {analyse_derive(t).ljust(34)} {t['path']}" + (f"  prompts={','.join(t['devicePrompts'])}" if t.get("devicePrompts") else "") + ("  (carried over)" if t.get("carriedOver") else "") + (f"   // {t['error']['message'][:90]}" if t.get("error") else ""))
        L.append("")
    sg = [t for t in T if t["id"].startswith("sign.")]
    if sg:
        L.append("== Signing (test namespace only; signature verified locally) ==")
        for t in sg:
            cond = t.get("conditions")
            L.append(f"  {t['status'].ljust(14)} {str(t.get('outcome', '')).ljust(36)} {t['id']}" + (f"  [{t['error']['category']}]" if t.get("error") else "") + (f"  cond={json.dumps(cond)}" if cond else "") + ("  (carried over)" if t.get("carriedOver") else "") + fmt_obs(t.get("observed")))
        L.append("")
    rot = [t for t in T if t["id"].startswith("rotation.")]
    if rot:
        L.append("== Rotation simulation (timings + automatic prompt capture; no questions asked) ==")
        for t in rot:
            L.append(f"  {t['status']}  {t['id']}  steps={json.dumps({k: v['status'] for k, v in (t.get('steps') or {}).items()})} {json.dumps(t.get('interactions'))} total={t.get('totalMs')}ms")
        L.append("")
    oth = [t for t in T if t["group"] in ("safety-transition", "focus")]
    if oth:
        L.append("== Focused / transition tests ==")
        for t in oth:
            L.append(f"  {t['status'].ljust(14)} {t['id']}" + (f"  // {t['reason'][:140]}" if t.get("reason") else "") + (f"  prompts={','.join(t['devicePrompts'])}" if t.get("devicePrompts") else "") + fmt_obs(t.get("observed")))
        L.append("")

    def section(title, rows, f):
        if rows:
            L.append(f"== {title} ({len(rows)}) ==")
            L.extend("  " + f(r) for r in rows)
            L.append("")

    section("HOST problems: nothing about the device was learned from these", [t for t in T if t["status"] == "host_error"], lambda f: f"{f['id']}: {(f.get('error') or {}).get('message', '')}" + (f" -> {f['error']['advice']}" if (f.get("error") or {}).get("advice") else ""))
    section("Signature PRODUCED but local verification FAILED (investigate; do not treat as device failure or success)", [t for t in T if t["status"] == "verify_failed"], lambda f: f"{f['id']}: {(f.get('error') or {}).get('message', '')}")
    section("Unsupported by this device/firmware (a result, not a malfunction)", [t for t in T if t["status"] == "unsupported"], lambda f: f"{f['id']}: [{f['error']['category']}] {f['error']['message']}")
    section("Skipped by the user (unknown, not failed)", [t for t in T if t["status"] == "skipped"], lambda f: f"{f['id']}: {f.get('reason', '')}")
    section("Not executed", [t for t in T if t["status"] == "not_executable"], lambda f: f"{f['id']}: {f.get('reason', '')}"[:220])
    section("Failures (device communication / refusal / error)", [t for t in T if t["status"] == "fail"], lambda f: f"{f['id']}: [{(f.get('error') or {}).get('category')}] {(f.get('error') or {}).get('message', '')}")
    L.append("This report contains no seeds, keys, xpubs, public keys, raw signatures or real addresses.")
    if rep["resultType"].startswith("MOCK"):
        L.append("*** MOCK RESULT: proves nothing about physical devices. ***")
    return "\n".join(L)


# --------------------------------------------------------------------- CLI ---

BANNER = """
=============================== READ FIRST ===============================
 * This tool NEVER broadcasts transactions, needs no funds, and does not
   export seeds, private keys, public keys or xpubs.
 * It derives addresses (no on-screen display) and, in the signing tests,
   asks the device to sign SYNTHETIC messages. Read every device screen.
 * Before each test that needs you, the tool tells you what is about to happen
   and what to count or note; it asks for your observations IMMEDIATELY after
   that one operation. "unknown" and skipping are always fine and never a failure.
 * Signing tests use ONLY these dedicated test paths (their public keys
   become visible to this process and are ephemeral test keys):
     {strict}
     {hard}
   NEVER use keys from these paths as a bunker-mode authority.
 * Your regular wallet paths are only DERIVED, never used to sign.
 * Trezor safety checks are only OBSERVED unless you pass --safety-workflow /
   --trezor-transition, type the consent phrase, and the device is in Strict
   mode. Then the tool asks for TEMPORARY Prompt mode (you hold-to-confirm on
   the device) and asks for Strict again at the end. Never PromptAlways. A device
   already in a Prompt mode is left untouched. Restarting the Trezor restores Strict.
==========================================================================
"""


class CliInteract:
    def __init__(self, no_pause=False, input_fn=input):
        self.no_pause = no_pause
        self.inp = input_fn

    def _num(self, s):
        t = s.strip().lower()
        if t == "":
            return None
        if t in ("u", "unknown"):
            return "unknown"
        return int(t) if t.isdigit() else "unknown"

    def _menu(self, title, choices):
        lines = "   ".join(f"{i + 1}) {label}" for i, (_, label) in enumerate(choices))
        c = self.inp(f"  {title}\n     {lines}   (Enter = not recorded): ").strip()
        if c == "":
            return None
        return choices[int(c) - 1][0] if c.isdigit() and 1 <= int(c) <= len(choices) else "unknown"

    def before(self, t, ctx, view):
        print("\n" + announce(t, ctx, view))
        if self.no_pause:
            return "go"
        r = self.inp("  [Enter] start   [s] skip this test (recorded as skipped, not failed)   [q] stop the run: ").strip().lower()
        return "skip" if r == "s" else "abort" if r == "q" else "go"

    def after(self, t, automatic, ctx):
        print(f"\n  Done. Automatically captured: {automatic_summary(automatic)}")
        o = {}
        for k in t.get("observe") or []:
            if k == "display":
                o["display"] = self._menu("What did the device show for the message?", DISPLAY_CHOICES)
            elif k == "newlines":
                o["newlines"] = self._menu("How did the line breaks look?", NEWLINE_CHOICES)
            elif k == "screens":
                o["screens"] = self._num(self.inp("  Screens/pages you went through (number, u = unknown, Enter = not recorded): "))
            elif k == "confirmations":
                o["confirmations"] = self._num(self.inp("  Physical confirmations (presses/taps/holds) (number, u = unknown, Enter = not recorded): "))
            elif k == "fields":
                o["fields"] = self.inp("  EIP-712 fields shown (short note; u = unknown; Enter = not recorded): ").strip()[:160] or None
        note = self.inp("  Anything else worth noting? (no addresses/secrets; Enter = none): ").strip()[:160]
        if note:
            o["note"] = note
        return {k: v for k, v in o.items() if v is not None}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Bunker Mode Trezor diagnostics (python-trezor)")
    ap.add_argument("--suite", choices=SUITES, default=None, help="focus = only the unresolved D2 questions; transition = only the Strict->Prompt->Strict test")
    ap.add_argument("--out", default=str(HERE.parent / "reports"))
    ap.add_argument("--preflight", action="store_true", help="host checks only (no device contact), then exit")
    ap.add_argument("--only", default="", help="comma list of test ids, group names or prefix* globs")
    ap.add_argument("--skip", default="")
    ap.add_argument("--resume", help="earlier report JSON: carry over established results (same device, same conditions)")
    ap.add_argument("--force", action="store_true", help="with --resume: repeat everything selected anyway")
    ap.add_argument("--list", action="store_true", help="print the tests this command would run and exit")
    ap.add_argument("--safety-workflow", action="store_true", help="test the temporary Prompt-mode workflow (implies --suite safety)")
    ap.add_argument("--trezor-transition", action="store_true", help="shorthand for --suite transition --safety-workflow")
    ap.add_argument("--no-ask", action="store_true", help="no pauses and no questions (automatic capture only)")
    ap.add_argument("--no-pause", action="store_true", help="show announcements but do not wait for Enter")
    ap.add_argument("--yes", action="store_true")
    ap.add_argument("--model")
    ap.add_argument("--firmware")
    ap.add_argument("--notes")
    args = ap.parse_args(argv)
    if args.preflight:
        return 0 if preflight() else 1
    if args.trezor_transition:
        args.safety_workflow = True
    suite = args.suite or ("transition" if args.trezor_transition else "safety" if args.safety_workflow else "standard")
    if suite == "transition":
        args.safety_workflow = True
    only = [s.strip() for s in args.only.split(",") if s.strip()]
    skip = [s.strip() for s in args.skip.split(",") if s.strip()]

    plan = json.loads((HERE / "plan.json").read_text())
    if args.list:
        items, unmatched = build_plan(plan, suite, only, skip)
        print(f"Tests for trezor / suite {suite}{' / only ' + ','.join(only) if only else ''} ({len(items)}):\n")
        for t in items:
            human = f"SIGN, asks you to observe: {', '.join(t.get('observe') or []) or 'nothing'}" if t["kind"] == "sign" else f"device prompt possible; observe: {', '.join(t['observe'])}" if t.get("observe") else "no interaction"
            print(f"  {t['id'].ljust(46)} [{t['group']}] {human}")
        if unmatched:
            print(f"\nselectors that matched nothing: {', '.join(unmatched)}")
        return 0
    if not preflight(lambda *_: None):  # silent first pass; print details only on failure
        preflight()
        return 2
    print("host preflight passed (modules, local signature verification). No device contacted yet.")
    print(BANNER.format(strict=fmt_path(plan["testPaths"]["test.strict"]["path"]), hard=fmt_path(plan["testPaths"]["test.hardened"]["path"])))
    interactive = sys.stdin.isatty() and not args.no_ask
    if interactive and not args.yes and input('Type "yes" to continue: ').strip().lower() != "yes":
        return 1

    def consent():
        if not interactive:
            return False
        print("\n--- Allow the Trezor to accept the Bunker Mode key path? ---")
        print(" WHY : Bunker Mode keys use a fully hardened non-standard path m/44'/60'/9999'/chain'/account'/role'/key'; Strict safety checks reject every path outside a short list of standard Ethereum paths.")
        print(" NOTE: While relaxed ('Prompt' mode) the Trezor also stops blocking other unusual actions and asks you instead. Read every screen while this is active.")
        print(" NOTE: You must confirm the change on the device itself (hold-to-confirm).")
        print(" PLAN: At the end we ask the device to return to Strict (you confirm again). If that fails, unplug/replug the Trezor: Strict is restored on restart.")
        print(" DURING THIS STEP (count now): the Trezor will ask for a hold-to-confirm to enable Prompt mode, and later a confirmation to restore Strict.")
        return input('Type "relax" to request temporary Prompt mode, anything else to decline: ').strip().lower() == "relax"

    resume = None
    if args.resume:
        try:
            resume = json.loads(Path(args.resume).read_text())
        except (OSError, ValueError) as e:
            print(f"cannot read --resume file: {e}", file=sys.stderr)
            return 2
        if not resume.get("tests") or not resume.get("family"):
            print("--resume file is not a diagnostics report", file=sys.stderr)
            return 2
        if str(resume.get("resultType", "")).startswith("MOCK"):
            print("refusing to resume from a MOCK report", file=sys.stderr)
            return 2

    user = {k: v for k, v in {"model": args.model, "firmware": args.firmware, "notes": args.notes}.items() if v}
    adapter = TrezorLibAdapter()
    runner = Runner(adapter, suite, interact=CliInteract(args.no_pause) if interactive else None, user_supplied=user, relaxed_consent=consent, only=only, skip=skip, resume=resume, force=args.force)
    runner.safety_requested = args.safety_workflow
    rep = runner.run()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H-%M-%S-%fZ")
    base = out / f"hwdiag-trezor-python-{suite}{'-safetyworkflow' if args.safety_workflow else ''}-{stamp}"
    base.with_suffix(".json").write_text(json.dumps(rep, indent=2))
    text = summarize(rep)
    base.with_suffix(".txt").write_text(text)
    print("\n" + text)
    print(f"\nReports written:\n  {base}.json\n  {base}.txt\nPlease review them, then send both files back." + ("" if args.resume else f"\nTo add missing results later without repeating these: --resume {base}.json"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
