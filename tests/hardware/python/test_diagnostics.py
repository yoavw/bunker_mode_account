"""Tests for trezor_diagnostics.py against a STUB device that models the firmware safety-check semantics we read in
trezor-firmware source. Proves the script's logic only; says nothing about a physical Trezor.
Run:  PYTHONPATH=<site-packages with eth-keys> python3 -m unittest -v test_diagnostics"""
import hashlib
import json
import unittest

import trezor_diagnostics as td
from eth_keys import keys

PLAN = json.loads((td.HERE / "plan.json").read_text())
H = td.H


def in_strict(p):
    schemas = [[44 + H, 60 + H, H, 0, (0, 100)], [44 + H, 60 + H, (H, H + 100), (0, 1), (0, 1_000_000)], [44 + H, 60 + H, (H, H + 100)], [44 + H, 60 + H, H, (0, 100)]]
    return any(len(s) == len(p) and all((x == p[i]) if isinstance(x, int) else x[0] <= p[i] <= x[1] for i, x in enumerate(s)) for s in schemas)


class StubDevice:
    family = "trezor"
    is_mock = True
    transport_name = "stub"
    environment = "test"

    prompt_source = "protocol"

    def __init__(self, level="Strict", typed=True, reject_restore=False, reject_apply=False, unexpected_msg="Failure_UnexpectedMessage: unsupported", hashed=True):
        self.hashed = hashed
        self.unexpected_msg = unexpected_msg
        self.calls = []
        self.stored = "PromptAlways" if level == "PromptAlways" else "Strict"
        self.temp = level == "PromptTemporarily"
        self.typed = typed
        self.reject_restore = reject_restore
        self.reject_apply = reject_apply
        self.applied = []
        self.digests = {}
        for mid, m in PLAN["messages"].items():
            if m["mode"] == "personal":
                self.digests[("p", m["hex"])] = m["digest"]
            elif m["mode"] == "typed":
                self.digests[("t", json.dumps(m["typedData"], sort_keys=True))] = m["digest"]
            else:
                self.digests[("h", m["domainSeparator"], m["messageHash"])] = m["digest"]

    def eff(self):
        return "PromptTemporarily" if self.temp else self.stored

    def key(self, path):
        return keys.PrivateKey(hashlib.sha256(td.fmt_path(path).encode()).digest())

    def gate(self, path):
        if in_strict(path):
            return []
        if self.eff() == "Strict":
            raise RuntimeError("DataError: Forbidden key path")
        return ["UnknownDerivationPath"]

    def open(self): self.calls.append("open")
    def info(self): return {"model": "stub", "firmware": "1.2.3", "safetyChecks": self.eff()}
    def conditions(self): return {"safetyChecks": self.eff()}
    def drain_prompts(self): return []
    def probe(self): pass
    def safety_level(self): return self.eff()
    def close(self): pass

    def get_address(self, path):
        self.calls.append("get_address")
        pr = self.gate(path)
        return self.key(path).public_key.to_checksum_address(), pr

    def _sig(self, path, digest_hex):
        s = self.key(path).sign_msg_hash(bytes.fromhex(digest_hex[2:]))
        return s.r.to_bytes(32, "big") + s.s.to_bytes(32, "big") + bytes([s.v + 27])

    def sign_personal(self, path, data):
        self.calls.append("sign_personal")
        pr = self.gate(path)
        return self._sig(path, self.digests[("p", "0x" + data.hex())]), pr

    def sign_typed(self, path, data):
        if not self.typed:
            raise RuntimeError(self.unexpected_msg)
        pr = self.gate(path)
        return self._sig(path, self.digests[("t", json.dumps(data, sort_keys=True))]), pr

    def sign_typed_hashed(self, path, ds, mh):
        if not self.hashed:
            raise RuntimeError(self.unexpected_msg)
        pr = self.gate(path)
        return self._sig(path, self.digests[("h", ds, mh)]), pr

    def apply_safety_checks(self, level):
        self.applied.append(level)
        if (level == "PromptTemporarily" and self.reject_apply) or (level == "Strict" and self.reject_restore):
            raise RuntimeError("Failure_ActionCancelled: Action cancelled by user")
        if level == "Strict":
            self.temp, self.stored = False, "Strict"
        elif level == "PromptAlways":
            self.temp, self.stored = False, "PromptAlways"
        else:
            self.stored, self.temp = "Strict", True  # firmware overwrites a persisted PromptAlways


def run(dev, suite="quick", workflow=False, consent=True, **kw):
    r = td.Runner(dev, suite, relaxed_consent=(lambda: consent), progress=lambda *_: None, **kw)
    r.safety_requested = workflow
    return r.run()


def get(rep, i):
    return next(t for t in rep["tests"] if t["id"] == i)


class T(unittest.TestCase):
    def test_plan_is_fresh_and_shared(self):
        self.assertEqual(set(PLAN["suites"]), {"quick", "standard", "full", "safety", "focus", "transition"})
        self.assertIn("test.hardened", PLAN["testPaths"])
        self.assertEqual(len(PLAN["testPaths"]["test.hardened"]["path"]), 7)

    def test_strict_no_workflow(self):
        dev = StubDevice()
        rep = run(dev)
        self.assertEqual(get(rep, "derive.base.metamask")["status"], "pass")
        self.assertEqual(get(rep, "derive.high.9999")["error"]["category"], "path_forbidden")
        self.assertEqual(get(rep, "sign.test.hardened.personal.digest32")["status"], "not_executable")  # Strict known up front
        self.assertTrue(get(rep, "sign.test.hardened.personal.digest32")["reason"].startswith("strict_mode"))
        self.assertEqual(get(rep, "sign.test.strict.personal.digest32")["signatureVerifiedAgainstDerivedAddress"], True)
        self.assertEqual(dev.applied, [])

    def test_workflow_with_consent_restores(self):
        dev = StubDevice()
        rep = run(dev, "safety", workflow=True)
        sw = dict(rep["safetyWorkflow"])
        self.assertIn("buttonRequests", sw)
        sw.pop("buttonRequests")
        self.assertEqual(sw, {"initialLevel": "Strict", "changed": True, "restored": True, "finalLevel": "Strict"})
        self.assertEqual(dev.applied, ["PromptTemporarily", "Strict"])
        self.assertEqual(get(rep, "sign.test.hardened.typedhash.rotation")["status"], "pass")
        self.assertEqual(get(rep, "derive.sep.depth7.role0")["devicePrompts"], ["UnknownDerivationPath"])
        self.assertEqual(dev.eff(), "Strict")

    def test_declined_changes_nothing(self):
        dev = StubDevice()
        rep = run(dev, "safety", workflow=True, consent=False)
        self.assertEqual(dev.applied, [])
        self.assertEqual(get(rep, "safety.workflow")["error"]["trezorKind"], "safety_declined")
        self.assertTrue(all(t["status"] == "not_executable" for t in rep["tests"] if t["id"] not in ("device.info", "host.preflight", "safety.workflow")))

    def test_prompt_always_untouched(self):
        dev = StubDevice("PromptAlways")
        rep = run(dev, "safety", workflow=True)
        self.assertEqual(dev.applied, [])
        self.assertEqual(dev.stored, "PromptAlways")
        self.assertFalse(rep["safetyWorkflow"]["changed"])

    def test_device_rejects_apply(self):
        dev = StubDevice(reject_apply=True)
        rep = run(dev, "safety", workflow=True)
        self.assertEqual(get(rep, "safety.workflow")["error"]["trezorKind"], "safety_change_rejected")
        self.assertEqual(dev.eff(), "Strict")

    def test_restore_failure_is_reported(self):
        dev = StubDevice(reject_restore=True)
        rep = run(dev, "safety", workflow=True)
        self.assertEqual(rep["safetyWorkflow"]["restored"], False)
        self.assertEqual(get(rep, "safety.workflow")["status"], "fail")
        self.assertEqual(dev.eff(), "PromptTemporarily")

    def test_unsupported_typed_does_not_abort(self):
        rep = run(StubDevice("PromptAlways", typed=False), "standard")
        self.assertEqual(get(rep, "sign.test.strict.typed.rotation")["status"], "unsupported")
        for i in ("sign.test.strict.personal.text", "sign.test.hardened.personal.digest32", "sign.test.hardened.typedhash.rotation"):
            self.assertEqual(get(rep, i)["status"], "pass", i)
        self.assertEqual(get(rep, "rotation.sim.hardened")["steps"]["typed"]["status"], "unsupported")
        self.assertEqual(get(rep, "rotation.sim.hardened")["steps"]["personal"]["status"], "pass")

    def test_refuses_non_test_path_signing(self):
        r = td.Runner(StubDevice(), "quick", progress=lambda *_: None)
        with self.assertRaises(RuntimeError):
            r.sign_once([44 + H, 60 + H, H, 0, 0], "rot.personal")

    def test_report_leaks_nothing(self):
        rep = run(StubDevice("PromptAlways"), "full")
        text = json.dumps(rep) + td.summarize(rep)
        import re
        self.assertIsNone(re.search(r"0x[0-9a-fA-F]{40}", text))
        self.assertIsNone(re.search(r"[0-9a-fA-F]{64}", text))


class W(unittest.TestCase):
    """Workflow parity with the JS runner (stub device only; proves script logic, not hardware behaviour)."""

    def test_preflight_failure_never_touches_the_device(self):
        dev = StubDevice()
        def boom():
            raise ModuleNotFoundError("No module named 'eth_keys'")
        rep = run(dev, "focus", selftest=boom)
        self.assertEqual(dev.calls, [])
        self.assertEqual(rep["hostPreflight"], "failed")
        self.assertEqual(get(rep, "host.preflight")["outcome"], "host_dependency_problem")
        self.assertTrue(all(t["status"] == "not_executable" for t in rep["tests"] if t["id"] != "host.preflight"))

    def test_outcome_classes(self):
        def one(**kw):
            return get(run(StubDevice("PromptAlways"), "focus", only=["sign.test.hardened.canon.lf"], **kw), "sign.test.hardened.canon.lf")
        ok = one()
        self.assertEqual((ok["status"], ok["outcome"]), ("pass", "signed_and_verified"))
        def raiser(*_):
            raise ModuleNotFoundError("No module named 'eth_keys'")
        he = one(verifier=raiser)
        self.assertEqual((he["status"], he["outcome"], he["signature"]["produced"], he["signatureVerifiedAgainstDerivedAddress"]), ("host_error", "host_dependency_problem", True, None))
        vf = one(verifier=lambda *_: False)
        self.assertEqual((vf["status"], vf["outcome"]), ("verify_failed", "signed_but_local_verification_failed"))

    def test_device_error_classes(self):
        for msg, outcome in (("Unexpected message", "device_unsupported"), ("Failure_ActionCancelled: Action cancelled by user", "device_refused")):
            dev = StubDevice("PromptAlways")
            def f(*_a, m=msg):
                raise RuntimeError(m)
            dev.sign_personal = f
            t = get(run(dev, "focus", only=["sign.test.hardened.canon.lf"]), "sign.test.hardened.canon.lf")
            self.assertEqual(t["outcome"], outcome, msg)
        dev = StubDevice("PromptAlways")
        def gone(*_):
            raise RuntimeError("device disconnected")
        dev.sign_personal = gone
        dev.probe = gone
        self.assertEqual(get(run(dev, "focus", only=["sign.test.hardened.canon.lf"]), "sign.test.hardened.canon.lf")["outcome"], "device_communication_failure")

    def test_unexpected_message_is_unsupported_not_unknown(self):
        self.assertEqual(td.classify(RuntimeError("Unexpected message"))["category"], "unsupported_method")
        rep = run(StubDevice("PromptAlways", hashed=False, unexpected_msg="Unexpected message"), "standard")
        t = get(rep, "sign.test.strict.typedhash.rotation")
        self.assertEqual((t["status"], t["outcome"]), ("unsupported", "device_unsupported"))
        self.assertEqual(get(rep, "sign.test.strict.personal.text")["status"], "pass")  # not aborted

    def test_passphrase_prompt_is_not_a_path_warning(self):
        self.assertEqual(td.analyse_derive({"status": "pass", "devicePrompts": ["PassphraseEntry"]}), "accepted_silently")
        self.assertEqual(td.analyse_derive({"status": "pass", "devicePrompts": ["PassphraseEntry", "UnknownDerivationPath"]}), "accepted_with_device_warning")

    def test_selection_and_unmatched(self):
        rep = run(StubDevice("PromptAlways"), "focus", only=["canonical", "nope.*"], skip=["sign.test.hardened.canon.pipe"])
        ids = [t["id"] for t in rep["tests"]]
        self.assertIn("sign.test.hardened.canon.lf", ids)
        self.assertNotIn("sign.test.hardened.canon.pipe", ids)
        self.assertNotIn("derive.focus.hardened", ids)
        self.assertEqual(rep["selection"]["unmatchedSelectors"], ["nope.*"])
        self.assertIn("derive.implicit.test.hardened", ids)  # no hidden device interaction

    def test_focus_suite_is_trezor_specific_and_runs_typed(self):
        rep = run(StubDevice("PromptAlways"), "focus")
        ids = {t["id"] for t in rep["tests"]}
        self.assertIn("sign.test.hardened.typed.rotation", ids)
        self.assertNotIn("sign.test.hardened.personal.digest32", ids)  # ledger-only
        for i in ("canon.lf", "canon.pipe", "canon.recovery", "typed.rotation", "typed.userop.100"):
            self.assertEqual(get(rep, f"sign.test.hardened.{i}")["outcome"], "signed_and_verified", i)

    def test_resume_conditions(self):
        first = run(StubDevice("PromptAlways"), "focus")
        d2 = StubDevice("PromptAlways")
        again = run(d2, "focus", resume=first)
        self.assertTrue(again["resumedFrom"]["sameDevice"])
        self.assertGreaterEqual(again["resumedFrom"]["carried"], 5)
        self.assertNotIn("sign_personal", d2.calls)
        self.assertTrue(get(again, "sign.test.hardened.canon.lf")["carriedOver"])
        d3 = StubDevice("PromptTemporarily")  # different condition (safety level): must re-run
        other = run(d3, "focus", resume=first)
        self.assertIn("sign_personal", d3.calls)
        self.assertNotIn("carriedOver", get(other, "sign.test.hardened.canon.lf"))
        self.assertEqual(run(StubDevice("PromptAlways"), "focus", resume=first, force=True)["resumedFrom"]["carried"], 0)
        # failed/skipped results are never carried over
        broken = json.loads(json.dumps(first))
        get(broken, "sign.test.hardened.canon.lf")["status"] = "fail"
        d4 = StubDevice("PromptAlways")
        run(d4, "focus", resume=broken, only=["sign.test.hardened.canon.lf"])
        self.assertIn("sign_personal", d4.calls)
        # different device: nothing carried, and it says so
        d5 = StubDevice("PromptAlways")
        d5.info = lambda: {"model": "other", "firmware": "1.2.3", "safetyChecks": "PromptAlways"}
        diff = run(d5, "focus", resume=first)
        self.assertEqual(diff["resumedFrom"]["carried"], 0)
        self.assertIn("different device", " ".join(diff["notes"]))

    def test_interaction_order_skip_abort(self):
        events = []
        dev = StubDevice("PromptAlways")
        orig = dev.sign_personal
        dev.sign_personal = lambda p, d: (events.append("device:sign"), orig(p, d))[1]
        class I:
            def before(self, t, ctx, view):
                events.append("before:" + t["id"])
                return "skip" if t["id"].endswith("canon.pipe") else "go"
            def after(self, t, auto, ctx):
                events.append("after:" + t["id"])
                assert auto["source"] == "protocol"
                return {"display": "unknown", "screens": "unknown"}
        rep = run(dev, "focus", interact=I(), only=["sign.test.hardened.canon.*"])
        signs = [e for e in events if e.startswith(("before:sign", "device:", "after:sign"))]
        self.assertEqual(signs[:3], ["before:sign.test.hardened.canon.lf", "device:sign", "after:sign.test.hardened.canon.lf"])
        self.assertEqual(get(rep, "sign.test.hardened.canon.pipe")["status"], "skipped")
        self.assertEqual(get(rep, "sign.test.hardened.canon.lf")["status"], "pass")  # unknown is not a failure
        self.assertEqual(get(rep, "sign.test.hardened.canon.lf")["observed"]["screens"], "unknown")
        class A:
            def before(self, *a): return "abort"
            def after(self, *a): return {}
        ab = run(StubDevice("PromptAlways"), "focus", only=["sign.test.hardened.canon.*"], interact=A())
        self.assertTrue(all(t["status"] in ("skipped", "not_executable") for t in ab["tests"] if t["id"].startswith("sign.")))

    def test_announcement_text(self):
        t = next(x for x in PLAN["suites"]["focus"] if x["id"] == "sign.test.hardened.canon.lf")
        r = td.Runner(StubDevice("PromptAlways"), "focus", progress=lambda *_: None)
        text = td.announce(t, {"family": "trezor", "safety": "PromptTemporarily", "index": 2, "total": 6}, r.view(t))
        for needle in ("ABOUT TO", "personal_sign", "Bunker Mode v1: approve UserOperation", "unknown derivation path", "SCREENS", "CONFIRMATIONS", "line breaks", "Count screens and confirmations NOW"):
            self.assertRegex(text, "(?i)" + needle, needle)

    def test_stale_model_warning(self):
        rep = run(StubDevice("PromptAlways"), "focus", user_supplied={"model": "Nano S"}, only=["derive.focus.hardened"])
        self.assertIn("does not look like a trezor", rep["userSuppliedWarnings"][0])

    def test_transition_flow_from_strict(self):
        dev = StubDevice()
        rep = run(dev, "transition", workflow=True)
        self.assertEqual(get(rep, "transition.precondition")["status"], "pass")
        self.assertEqual(get(rep, "transition.relaxed.derive")["devicePrompts"], ["UnknownDerivationPath"])
        self.assertEqual(get(rep, "transition.after.strict")["status"], "pass")
        self.assertTrue(rep["safetyWorkflow"]["restored"])
        self.assertEqual(dev.applied, ["PromptTemporarily", "Strict"])
        self.assertEqual(dev.eff(), "Strict")

    def test_transition_precondition_not_strict_changes_nothing(self):
        for level in ("PromptTemporarily", "PromptAlways"):
            dev = StubDevice(level)
            rep = run(dev, "transition", workflow=True)
            pre = get(rep, "transition.precondition")
            self.assertEqual(pre["status"], "not_executable")
            self.assertRegex(pre["reason"], level)
            self.assertIn("preserved", pre["reason"])
            self.assertEqual(dev.applied, [])
            self.assertEqual(get(rep, "transition.after.strict")["status"], "not_executable")

    def test_transition_detects_ineffective_restore(self):
        dev = StubDevice()
        orig, n = dev.get_address, [0]
        def sab(path):
            n[0] += 1
            return ("0x" + "11" * 20, ["UnknownDerivationPath"]) if n[0] >= 2 else orig(path)
        dev.get_address = sab
        rep = run(dev, "transition", workflow=True)
        self.assertEqual(get(rep, "transition.after.strict")["error"]["category"], "restore_not_effective")

    def test_preflight_function_reports_failure_clearly(self):
        import builtins
        real = builtins.__import__
        def fake(name, *a, **k):
            if name == "eth_keys":
                raise ModuleNotFoundError("No module named 'eth_keys'")
            return real(name, *a, **k)
        out = []
        builtins.__import__ = fake
        try:
            ok = td.preflight(out.append)
        finally:
            builtins.__import__ = real
        self.assertFalse(ok)
        text = "\n".join(out)
        self.assertIn("eth-keys", text)
        self.assertIn("pip install -r", text)
        self.assertTrue(out[-1].startswith("FAILED"))

    def test_preflight_passes_when_deps_present(self):
        out = []
        self.assertTrue(td.preflight(out.append))
        self.assertTrue(out[-1].startswith("OK:"))


if __name__ == "__main__":
    unittest.main()
