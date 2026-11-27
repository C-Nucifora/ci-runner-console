"""Checks deploy/screenshot.py's session cookie for each kind of APP_URL. No browser is started."""
import importlib.util
import os
import sys
import types
import unittest
from pathlib import Path

sys.dont_write_bytecode = True


def load_screenshot(app_url):
    sys.modules["websockets"] = types.ModuleType("websockets")  # only needed to drive a real browser
    os.environ["APP_URL"] = app_url
    path = Path(__file__).resolve().parent.parent / "deploy" / "screenshot.py"
    spec = importlib.util.spec_from_file_location("screenshot", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class SessionCookie(unittest.TestCase):
    def test_the_cookie_is_secure_only_for_https_and_tied_to_the_console_url(self):
        urls = (
            ("https://ci.example.com", True),
            ("https://ci.example.com:8443", True),
            ("HTTPS://Ci.Example.com", True),
            ("http://ci.lan:8080", False),
            ("http://ci.lan", False),
        )
        cookies = {app_url: load_screenshot(app_url).cookie_params("value") for app_url, _ in urls}
        # A browser never sends a Secure cookie to an http:// page, which then shows sign-in.
        for app_url, secure in urls:
            self.assertEqual(cookies[app_url]["secure"], secure, app_url)
        for app_url, _ in urls:
            self.assertEqual(cookies[app_url].get("url"), app_url + "/", app_url)
            self.assertNotIn("domain", cookies[app_url], app_url)


if __name__ == "__main__":
    unittest.main()
