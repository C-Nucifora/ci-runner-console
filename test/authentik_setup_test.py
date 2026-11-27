"""Runs deploy/authentik-setup.py against an in-memory Authentik. Nothing reaches a host."""
import contextlib
import io
import json
import os
import runpy
import sys
import unittest
import urllib.parse
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True

SCRIPT = Path(__file__).resolve().parent.parent / "deploy" / "authentik-setup.py"
MANAGED = "goauthentik.io/providers/oauth2/scope-"
DEFAULT_SCOPES = [
    {"pk": "s1", "scope_name": "openid", "managed": MANAGED + "openid"},
    {"pk": "s2", "scope_name": "email", "managed": MANAGED + "email"},
    {"pk": "s3", "scope_name": "profile", "managed": MANAGED + "profile"},
    {"pk": "s4", "scope_name": "offline_access", "managed": MANAGED + "offline_access"},
]


class Response(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


class FakeAuthentik:
    """Answers the setup script's API calls, decoding queries as Django does."""

    def __init__(self, scopes=DEFAULT_SCOPES, groups=(), providers=()):
        self.scopes, self.groups, self.providers = list(scopes), list(groups), list(providers)
        self.apps, self.calls = [], []

    def urlopen(self, req, context=None, timeout=None):
        url = urllib.parse.urlsplit(req.full_url)
        path, query = url.path.removeprefix("/api/v3"), urllib.parse.parse_qs(url.query)
        method, body = req.get_method(), (json.loads(req.data) if req.data else None)
        self.calls.append((method, path, query, body))
        name = query.get("name", [None])[0]
        if method == "GET" and path == "/core/groups/":
            out = {"results": [g for g in self.groups if g["name"] == name]}
        elif method == "POST" and path == "/core/groups/":
            out = {"pk": f"g{len(self.groups) + 1}", **body}
            self.groups.append(out)
        elif method == "GET" and path == "/flows/instances/":
            slug = ("default-provider-authorization-implicit-consent" if query["designation"] == ["authorization"]
                    else "default-provider-invalidation-flow")
            out = {"results": [{"pk": slug, "slug": slug}]}
        elif method == "GET" and path == "/crypto/certificatekeypairs/":
            out = {"results": [{"pk": "k1"}]}
        elif method == "GET" and path == "/propertymappings/provider/scope/":
            out = {"results": self.scopes}
        elif method == "GET" and path == "/providers/oauth2/":
            out = {"results": [p for p in self.providers if p["name"] == name]}
        elif method in ("POST", "PUT") and path.startswith("/providers/oauth2/"):
            out = {"pk": 7, "client_id": "client", "client_secret": "secret", **body}
            if method == "POST":
                self.providers.append(out)
        elif method == "GET" and path == "/core/applications/":
            out = {"results": self.apps}
        elif method in ("POST", "PUT") and path.startswith("/core/applications/"):
            out = {"pk": "a1", **body}
            self.apps = [out]
        elif method == "GET" and path == "/policies/bindings/":
            out = {"results": []}
        else:
            out = {}
        return Response(json.dumps(out).encode())

    def posted(self, path):
        return [body for method, called, _, body in self.calls if method == "POST" and called == path]


def run_setup(fake, **env):
    environ = {
        "AUTHENTIK_URL": "https://ak.invalid", "AUTHENTIK_TOKEN": "token",
        "AUTHENTIK_PUBLIC_URL": "https://ak.invalid", "REDIRECT_URI": "https://console.invalid/auth/callback", **env,
    }
    with mock.patch.dict(os.environ, environ, clear=True), mock.patch("urllib.request.urlopen", fake.urlopen), \
            contextlib.redirect_stdout(io.StringIO()):
        runpy.run_path(str(SCRIPT), run_name="__main__")


class ScopeMappings(unittest.TestCase):
    def test_an_extra_mapping_for_a_wanted_scope_does_not_stop_setup(self):
        custom = {"pk": "s9", "scope_name": "profile", "managed": None, "name": "profile with groups"}
        fake = FakeAuthentik(scopes=[custom, *DEFAULT_SCOPES])
        run_setup(fake)
        [provider] = fake.posted("/providers/oauth2/")
        self.assertEqual(sorted(provider["property_mappings"]), ["s1", "s2", "s3"], "Authentik's own mappings are used")

    def test_a_missing_scope_mapping_is_named(self):
        fake = FakeAuthentik(scopes=[s for s in DEFAULT_SCOPES if s["scope_name"] != "email"])
        with self.assertRaises(SystemExit) as stopped:
            run_setup(fake)
        self.assertRegex(str(stopped.exception.code), r"missing.*email")
        self.assertNotIn("openid", str(stopped.exception.code), "only the missing scope is named")


class NameLookups(unittest.TestCase):
    def test_a_rerun_finds_a_group_and_provider_whose_names_need_escaping(self):
        name = "CI & Release Runners #1+"
        fake = FakeAuthentik(
            groups=[{"pk": "g1", "name": name}],
            providers=[{"pk": 7, "name": f"Provider for {name}", "client_id": "client", "client_secret": "secret"}],
        )
        run_setup(fake, GROUP_NAME=name, APP_NAME=name)
        self.assertEqual(fake.posted("/core/groups/"), [], "the existing group is reused")
        self.assertEqual(fake.posted("/providers/oauth2/"), [], "the existing provider is updated, not duplicated")


if __name__ == "__main__":
    unittest.main()
