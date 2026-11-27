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


class FakeConsole:
    """Answers exercise_runner's requests the way the console would."""

    def __init__(self, e2e, create_status=200, duplicate_error="A runner named {name} already exists.", deletable=True):
        self.app, self.user = e2e.APP, e2e.TEST_USER
        self.create_status, self.duplicate_error, self.deletable = create_status, duplicate_error, deletable
        self.name, self.rows, self.calls = None, {}, []

    def row(self, registration_id, deletable):
        return {"name": self.name, "state": "online", "local": {"registrationId": registration_id, "enabled": "enabled"},
                "actions": {"delete": deletable}}

    def get(self, url, **_):
        self.calls.append(("GET", url))
        if url == f"{self.app}/api/inventory":
            return Response(200, {"runners": list(self.rows.values()), "warnings": []})
        actions = ("create", "stop", "start", "restart", "delete")
        return Response(200, {"entries": [{"action": f"runner.{action}", "actor": {"username": self.user},
                                           "target": self.name, "outcome": "success"} for action in actions]})

    def post(self, url, json=None, **_):
        self.calls.append(("POST", url))
        if url != f"{self.app}/api/runners":
            return Response(200, {"active": "inactive" if url.endswith("/stop") else "active"})
        if self.name is None:
            self.name = json["name"]
            if self.create_status >= 400:
                # The VM provisioned part of the runner before the create failed.
                self.rows[self.name] = self.row(None, self.deletable)
                return Response(self.create_status, {"error": "GitHub registration could not be verified"})
            self.rows[self.name] = self.row(42, True)
            return Response(200, {"ok": True, "name": self.name, "registrationId": 42})
        return Response(409, {"error": self.duplicate_error.format(name=json["name"])})

    def delete(self, url, **_):
        self.calls.append(("DELETE", url))
        self.rows.pop(url.rsplit("/", 1)[-1], None)
        return Response(200, {"ok": True})


class DuplicateCheck(unittest.TestCase):
    def setUp(self):
        self.e2e = load_e2e()

    def test_a_capacity_refusal_does_not_pass_as_a_duplicate_refusal(self):
        console = FakeConsole(self.e2e, duplicate_error="This VM is already at its configured limit of 3 runner instances.")
        self.e2e.exercise_runner(console)
        self.assertTrue(any(name.startswith("duplicate runner refused") for name in self.e2e.FAIL), self.e2e.FAIL)

    def test_a_duplicate_is_refused_whatever_the_case_of_its_name(self):
        console = FakeConsole(self.e2e)
        self.e2e.exercise_runner(console)
        self.assertEqual(self.e2e.FAIL, [])
        creates = [call for call in console.calls if call == ("POST", f"{self.e2e.APP}/api/runners")]
        self.assertEqual(len(creates), 3, "the create, then the same name and its upper-case form")


class FailedCreateCleanup(unittest.TestCase):
    def setUp(self):
        self.e2e = load_e2e()

    def test_a_runner_left_by_a_failed_create_is_deleted(self):
        console = FakeConsole(self.e2e, create_status=502)
        with self.assertRaises(HTTPError):
            self.e2e.exercise_runner(console)
        self.assertIn(("DELETE", f"{self.e2e.APP}/api/runners/{console.name}"), console.calls)

    def test_a_runner_the_console_cannot_delete_is_named_for_manual_cleanup(self):
        console = FakeConsole(self.e2e, create_status=502, deletable=False)
        with self.assertRaises(RuntimeError) as raised:
            self.e2e.exercise_runner(console)
        self.assertIn(console.name, str(raised.exception))
        self.assertNotIn("DELETE", [method for method, _ in console.calls])


if __name__ == "__main__":
    unittest.main()
