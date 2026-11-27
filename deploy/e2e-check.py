#!/usr/bin/env python3
"""
End-to-end acceptance check against the deployed console.

Signs in through Authentik as a temporary user, then exercises the full runner
lifecycle: inventory, add, control, delete, cap enforcement and audit logging.

The temporary user is created in the access group at the start and deleted at the
end, so no lasting credential is introduced.

Env: AUTHENTIK_URL, AUTHENTIK_TOKEN, APP_URL. Optional: EXPECTED_REGISTRATION_URL, the
runner VM's REGISTRATION_URL, to check the GitHub target the console manages.
"""
import json
import secrets
import os
import subprocess
import sys
import time
import urllib.parse

import requests

AK = os.environ["AUTHENTIK_URL"].rstrip("/")
AK_TOKEN = os.environ["AUTHENTIK_TOKEN"]
APP = os.environ["APP_URL"].rstrip("/")
GROUP_NAME = os.environ.get("GROUP_NAME", "CI Runners")
TEST_USER = f"ci-console-e2e-{secrets.token_hex(8)}"
VERIFY = os.environ.get("CA_BUNDLE") or True
# Generated per run rather than hard-coded: the user exists only for the duration
# of this check and is deleted afterwards, so its password should never be a
# constant sitting in version control.
TEST_PASS = os.environ.get("TEST_PASS") or secrets.token_urlsafe(24)

ak_headers = {"Authorization": f"Bearer {AK_TOKEN}", "Content-Type": "application/json"}
PASS, FAIL = [], []


def check(name, ok, detail=""):
    (PASS if ok else FAIL).append(name)
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}{(' — ' + str(detail)) if detail else ''}")
    return ok


def ak_call(method, path, body=None):
    r = requests.request(
        method, f"{AK}/api/v3{path}", headers=ak_headers,
        data=json.dumps(body) if body is not None else None, verify=VERIFY, timeout=30,
    )
    if r.status_code >= 400:
        raise SystemExit(f"{method} {path} -> {r.status_code}\n{r.text}")
    return r.json() if r.text else {}


# ------------------------------------------------------- temporary test user

def ensure_test_user():
    existing = ak_call("GET", f"/core/users/?username={TEST_USER}")["results"]
    if existing:
        raise RuntimeError("Test username is already in use")
    groups = ak_call("GET", f"/core/groups/?name={urllib.parse.quote(GROUP_NAME)}")["results"]
    group = next(item for item in groups if item["name"] == GROUP_NAME)
    user = ak_call("POST", "/core/users/", {
        "username": TEST_USER, "name": "CI Console E2E",
        "email": f"{TEST_USER}@example.invalid", "is_active": True, "type": "internal",
    })
    try:
        ak_call("POST", f"/core/users/{user['pk']}/set_password/", {"password": TEST_PASS})
        ak_call("POST", f"/core/groups/{group['pk']}/add_user/", {"pk": user["pk"]})
    except BaseException:
        delete_test_user(user)
        raise
    return user


def delete_test_user(user):
    ak_call("DELETE", f"/core/users/{user['pk']}/")


# ------------------------------------------------------------- OIDC sign-in

def drive_flow(s, flow_url):
    """Runs one Authentik flow to completion, returning where it redirects next."""
    parsed = urllib.parse.urlparse(flow_url)
    slug = parsed.path.rstrip("/").split("/")[-1]
    exec_url = f"{AK}/api/v3/flows/executor/{slug}/?" + urllib.parse.urlencode(
        {"query": parsed.query}
    )

    stage = s.get(exec_url, headers={"Accept": "application/json"}, timeout=30).json()

    for _ in range(10):
        component = stage.get("component", "")
        if component == "xak-flow-redirect":
            # The executor hands back a path relative to Authentik, not an absolute URL.
            return urllib.parse.urljoin(AK, stage["to"])
        if component == "ak-stage-identification":
            payload = {"component": component, "uid_field": TEST_USER}
        elif component == "ak-stage-password":
            payload = {"component": component, "password": TEST_PASS}
        elif component == "ak-stage-consent":
            payload = {"component": component}
        elif component == "ak-stage-authenticator-validate":
            raise SystemExit("test user unexpectedly requires MFA")
        else:
            raise SystemExit(f"unexpected flow stage: {component}\n{json.dumps(stage)[:600]}")

        s.headers["X-authentik-CSRF"] = s.cookies.get("authentik_csrf", "")
        stage = s.post(
            exec_url, json=payload,
            headers={"Accept": "application/json", "Referer": f"{AK}/if/flow/{slug}/"},
            timeout=30,
        ).json()

    raise SystemExit(f"flow {slug} did not complete")


def sign_in():
    """
    Drives Authentik to obtain an application session cookie.

    A login can traverse more than one flow — authentication, then authorization
    (which shows a consent stage when the provider uses explicit consent) — so keep
    driving flows until Authentik sends us back to the application.
    """
    s = requests.Session()
    s.verify = VERIFY

    url = s.get(f"{APP}/auth/login", allow_redirects=True, timeout=30).url
    for _ in range(4):
        if "/if/flow/" not in url:
            return s, url
        url = drive_flow(s, url)
        # Following the redirect may land on another flow or on the app callback.
        r = s.get(url, allow_redirects=True, timeout=30)
        if urllib.parse.urlsplit(r.url).netloc == urllib.parse.urlsplit(APP).netloc:
            return s, r.url
        url = r.url

    raise SystemExit("sign-in did not return to the application")


def main():
    print("== Preparing temporary Authentik user")
    user = ensure_test_user()
    try:
        run()
    finally:
        delete_test_user(user)
        print("\n== Temporary user deleted")

    print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
    if FAIL:
        print("FAILED: " + ", ".join(FAIL))
        sys.exit(1)


def run():
    print("\n== Acceptance criterion 6: access is gated by Authentik SSO")
    anon = requests.Session()
    anon.verify = VERIFY
    r = anon.get(f"{APP}/api/inventory", timeout=30)
    check("unauthenticated API call is refused", r.status_code == 401, r.status_code)
    r = anon.get(f"{APP}/", allow_redirects=False, timeout=30)
    check("unauthenticated page redirects to sign-in",
          r.status_code == 302 and "/auth/login" in r.headers.get("location", ""))

    r = anon.get(f"{APP}/api/inventory",
                 headers={"X-Forwarded-User": "admin", "X-authentik-username": "admin",
                          "X-Remote-User": "admin"}, timeout=30)
    check("forged proxy identity headers do not authenticate", r.status_code == 401, r.status_code)

    s, final_url = sign_in()
    if not check("OIDC sign-in completes",
                 final_url.startswith(APP) and "crc_session" in s.cookies,
                 f"url={final_url} cookies={list(s.cookies.keys())}"):
        raise SystemExit(1)

    me_response = s.get(f"{APP}/api/me", timeout=30)
    me_response.raise_for_status()
    me = me_response.json()
    check("identity resolved from ID token", me["user"]["username"] == TEST_USER)
    check("group claim carried through", GROUP_NAME in me["user"]["groups"])

    response = s.get(f"{APP}/api/inventory", timeout=60)
    response.raise_for_status()
    inv = response.json()
    check_inventory(inv, me)
    # The console checks capacity before names, so the duplicate check needs a free
    # slot beyond the temporary runner to reach the name check.
    if not inv["cap"]["canCreate"] or inv["cap"]["remaining"] < 2:
        raise RuntimeError("The test deployment needs verified capacity for two runners")

    exercise_runner(s)


def check_inventory(inv, me):
    # The console reports its own target, so only an expected value can check it.
    expected_target = os.environ.get("EXPECTED_REGISTRATION_URL")
    if expected_target:
        check("console manages the expected GitHub target",
              inv["registrationUrl"] == expected_target, inv["registrationUrl"])
    else:
        print("  [SKIP] console target: set EXPECTED_REGISTRATION_URL to check it")
    check("external and legacy runners are protected",
          all(row["protectedRunner"] for row in inv["runners"]
              if not row.get("local") or row["local"].get("legacy") or not row["local"].get("managed")))
    check("protected runners offer no actions",
          all(not any(row["actions"].values()) for row in inv["runners"] if row["protectedRunner"]))
    check("headroom reports real VM resources", inv["headroom"]["cpus"] > 0
          and inv["headroom"]["memory"]["totalBytes"] > 0)
    # Without the VM's own headroom the console puts its own cap in its place.
    check("capacity reflects both caps", inv["headroom"].get("managedProtocol") == 1
          and inv["cap"]["limit"] == min(inv["headroom"]["cap"], me["cap"]))


def exercise_runner(session):
    name = f"e2e-{secrets.token_hex(8)}"
    origin = {"Origin": APP}
    runner_url = f"{APP}/api/runners/{name}"

    def inventory():
        response = session.get(f"{APP}/api/inventory", timeout=60)
        response.raise_for_status()
        return response.json()

    def owned_runner(registration_id):
        return next((row for row in inventory()["runners"]
                     if row["name"] == name and (row.get("local") or {}).get("registrationId") == registration_id), None)

    print(f"  temporary runner: {name}")
    response = session.post(f"{APP}/api/runners", json={"name": name, "labels": ["e2e"]},
                            headers=origin, timeout=300)
    registration_id = None
    try:
        response.raise_for_status()
        created = response.json()
        registration_id = created["registrationId"]
        if created.get("name") != name or type(registration_id) is not int or not created.get("ok"):
            raise RuntimeError("Create did not return the expected registration identity")
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            row = owned_runner(registration_id)
            if row and row["state"] == "online":
                break
            time.sleep(3)
        else:
            raise RuntimeError("The test runner did not come online")
        check("registered runner is online", True)

        refusals = [session.post(f"{APP}/api/runners", json={"name": duplicate}, headers=origin, timeout=60)
                    for duplicate in (name, name.upper())]
        errors = [r.json().get("error", "") if r.status_code == 409 else f"HTTP {r.status_code}" for r in refusals]
        check("duplicate runner refused, whatever the case of its name",
              all("already exists" in error for error in errors), "; ".join(errors))
        for action, expected in (("stop", "inactive"), ("start", "active"), ("restart", "active")):
            response = session.post(f"{runner_url}/{action}", headers=origin, timeout=330)
            response.raise_for_status()
            check(f"{action} returns {expected}", response.json().get("active") == expected)
        if os.environ.get("REBOOT_TEST") == "1":
            verify_reboot(lambda: owned_runner(registration_id))
    finally:
        if type(registration_id) is int:
            row = owned_runner(registration_id)
            if not row:
                raise RuntimeError(f"Ownership of runner {name} could not be confirmed; review cleanup manually")
        else:
            # A create that failed may still have provisioned part of the runner.
            row = next((row for row in inventory()["runners"] if row["name"] == name), None)
            if row and not row["actions"]["delete"]:
                raise RuntimeError(f"Manual cleanup needed: the console cannot delete runner {name}")
        if row:
            response = session.delete(runner_url, headers=origin, timeout=660)
            response.raise_for_status()
            after = inventory()
            check("both sides confirm removal", response.json().get("ok") and not after["warnings"] and
                  all(row["name"] != name for row in after["runners"]))

    audit = session.get(f"{APP}/api/audit?limit=100", timeout=30)
    audit.raise_for_status()
    actions = {entry["action"] for entry in audit.json()["entries"]
               if entry["actor"]["username"] == TEST_USER and entry["target"] == name
               and entry["outcome"] == "success"}
    check("successful mutations were logged with the test identity",
          {"runner.create", "runner.stop", "runner.start", "runner.restart", "runner.delete"} <= actions)


def verify_reboot(owned_runner):
    host = os.environ["REBOOT_SSH_HOST"]
    ssh = ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=5", "--", host]
    boot_id_command = ["cat", "/proc/sys/kernel/random/boot_id"]
    previous = subprocess.check_output(ssh + boot_id_command, timeout=15)
    subprocess.run(ssh + ["sudo", "-n", "systemctl", "--no-block", "reboot"], check=True, timeout=15)
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline:
        try:
            current = subprocess.check_output(ssh + boot_id_command, timeout=15, stderr=subprocess.DEVNULL)
            if current != previous:
                row = owned_runner()
                if row and row["state"] == "online" and row["local"]["enabled"] == "enabled":
                    check("VM rebooted and the same runner returned online", True)
                    return
        except (subprocess.SubprocessError, requests.RequestException):
            pass
        time.sleep(5)
    check("VM rebooted and the same runner returned online", False)


if __name__ == "__main__":
    main()
