"""Runs deploy/e2e-check.py's checks against canned console replies. Nothing reaches a host."""
import importlib.util
import os
import sys
import types
import unittest
from pathlib import Path

# Loading the script must not leave a __pycache__ beside it in deploy/.
sys.dont_write_bytecode = True


class HTTPError(Exception):
    pass


def load_e2e():
    # requests is only needed for real HTTP, which these tests never make.
    stub = types.ModuleType("requests")
    stub.RequestException = HTTPError
    sys.modules["requests"] = stub
    os.environ.update(AUTHENTIK_URL="https://auth.invalid", AUTHENTIK_TOKEN="token", APP_URL="https://console.invalid")
    os.environ.pop("EXPECTED_REGISTRATION_URL", None)
    os.environ.pop("REBOOT_TEST", None)
    path = Path(__file__).resolve().parent.parent / "deploy" / "e2e-check.py"
    spec = importlib.util.spec_from_file_location("e2e_check", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.PASS.clear()
    module.FAIL.clear()
    return module


class Response:
    def __init__(self, status, body):
        self.status_code = status
        self.body = body

    def json(self):
        return self.body

    def raise_for_status(self):
        if self.status_code >= 400:
            raise HTTPError(f"{self.status_code}: {self.body}")


def inventory(**changes):
    inv = {
        "target": "repository o/r",
        "registrationUrl": "https://github.com/o/r",
        "runners": [],
        "headroom": {"managedProtocol": 1, "cpus": 4, "memory": {"totalBytes": 1}, "cap": 3},
        "cap": {"limit": 3, "canCreate": True, "remaining": 3},
        "warnings": [],
    }
    inv.update(changes)
    return inv


ME = {"target": "repository o/r", "cap": 3}
LEGACY_ROW = {
    "name": "actions-runner", "protectedRunner": False,
    "local": {"legacy": True, "managed": False}, "actions": {"start": False, "stop": False, "restart": False, "delete": False},
}


class InventoryChecks(unittest.TestCase):
    def setUp(self):
        self.e2e = load_e2e()

    def test_a_legacy_runner_that_is_not_protected_fails(self):
        self.e2e.check_inventory(inventory(runners=[LEGACY_ROW]), ME)
        self.assertTrue(self.e2e.FAIL, "an unprotected legacy runner must fail a check")

    def test_the_target_is_checked_against_the_expected_registration_url(self):
        os.environ["EXPECTED_REGISTRATION_URL"] = "https://github.com/o/other"
        self.addCleanup(os.environ.pop, "EXPECTED_REGISTRATION_URL", None)
        self.e2e.check_inventory(inventory(), ME)
        self.assertTrue(self.e2e.FAIL, "a console targeting another repository must fail a check")

    def test_fallback_headroom_does_not_pass_the_capacity_check(self):
        # When the VM's headroom cannot be read, the console reports its own cap in its place.
        fallback = {"cpus": 4, "memory": {"totalBytes": 1}, "cap": 3}
        self.e2e.check_inventory(inventory(headroom=fallback), ME)
        self.assertIn("capacity reflects both caps", self.e2e.FAIL)

    def test_a_consistent_inventory_passes(self):
        os.environ["EXPECTED_REGISTRATION_URL"] = "https://github.com/o/r"
        self.addCleanup(os.environ.pop, "EXPECTED_REGISTRATION_URL", None)
        protected = dict(LEGACY_ROW, protectedRunner=True)
        self.e2e.check_inventory(inventory(runners=[protected]), ME)
        self.assertEqual(self.e2e.FAIL, [])


if __name__ == "__main__":
    unittest.main()
