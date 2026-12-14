"""Exercise separate Vercel invocations without opening a port or calling a provider."""
import json
import os
import socket
import unittest
from http.client import HTTPConnection
from http.cookies import SimpleCookie
from unittest.mock import patch

from api.index import SESSION_COOKIE, handler


BASE = "https://models.example/team/v1"


def fake_provider(gateway, path, key, payload=None, timeout=12, anthropic=False):
    if gateway.base_url != BASE or gateway.auth_mode != "bearer":
        raise AssertionError("The provider configuration changed between requests")
    # Each test account has its own model, so swapped credentials are visible.
    model = {"first-test-key": "model-a", "second-test-key": "model-b"}[key]
    if path == "/v1/models":
        return {"data": [{"id": model, "free": True}]}
    if path != "/v1/chat/completions" or payload["model"] != model:
        raise AssertionError("Unexpected provider request")
    case = json.loads(payload["messages"][1]["content"])
    # A single response supplies the fields required by all six roles.
    reply = {
        "title": "Pilot review", "text": "Compare the setup time.",
        "position": "Run a trial", "nextStep": "Measure the first release.",
        "vote": "opposition" if case["gallerySubmissions"] else "defense",
        "reason": "Consider the available time.",
    }
    return {"choices": [{"message": {"content": json.dumps(reply)}}]}


class HostedHearingTests(unittest.TestCase):
    def setUp(self):
        for mock in (
            patch.dict(os.environ, {"VERDICT_SESSION_SECRET": "s" * 40, "AGENTROUTER_API_KEY": ""}),
            patch("socket.getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("1.1.1.1", 443))]),
            patch("agentrouter.request_api", fake_provider),
        ):
            mock.start()
            self.addCleanup(mock.stop)

    def request(self, browser, method, path, body=None, stream=False):
        headers = {"Origin": "https://court.example", "Content-Type": "application/json",
                   "Connection": "close", "Accept": "application/x-ndjson" if stream else "application/json"}
        if SESSION_COOKIE in browser:
            headers["Cookie"] = browser[SESSION_COOKIE].OutputString(attrs=[])
        # One socket pair and handler per request. Only the browser cookie survives.
        client, server = socket.socketpair()
        with client, server:
            connection = HTTPConnection("court.example")
            connection.sock = client
            connection.request(method, path, json.dumps(body) if body is not None else None, headers)
            handler(server, ("127.0.0.1", 0), None)
            server.shutdown(socket.SHUT_WR)
            with connection.getresponse() as response:
                raw = response.read()
                self.assertEqual(response.status, 200, raw)
                self.assertNotIn(b"-test-key", raw)
                if response.getheader("Set-Cookie"):
                    browser.clear()
                    browser.load(response.getheader("Set-Cookie"))
                    cookie = browser[SESSION_COOKIE]
                    self.assertTrue(cookie["httponly"] and cookie["secure"])
                    self.assertEqual(cookie["path"], "/api")
                    if cookie["max-age"] == "0":
                        del browser[SESSION_COOKIE]
                if stream:
                    self.assertEqual(response.headers.get_content_type(), "application/x-ndjson")
                    return [json.loads(line) for line in raw.splitlines()]
                return json.loads(raw)

    def connect(self, browser, key):
        state = self.request(browser, "POST", "/api/connection", {"baseUrl": BASE, "key": key})
        self.assertTrue(state["ready"])
        self.assertNotIn(key, browser[SESSION_COOKIE].value)
        return state

    def test_live_hearing_and_evidence_across_invocations(self):
        browser = SimpleCookie()
        state = self.connect(browser, "first-test-key")
        restored = self.request(browser, "GET", "/api/status")
        self.assertEqual(restored["providerId"], state["providerId"])
        self.assertEqual(restored["assignments"], state["assignments"])
        case = {"prompt": "Should we start a pilot?", "mode": "provider",
                "expectedProviderId": state["providerId"], "expectedAssignments": state["assignments"],
                "expectedAllowCredits": False, "expectedBaseUrl": BASE}
        events = self.request(browser, "POST", "/api/hearings", case, stream=True)
        self.assertEqual(events[-1]["type"], "complete", events[-1])
        self.assertEqual(sum(e["type"] == "argument" for e in events), 4)
        self.assertEqual(sum(e["type"] == "ballot" for e in events), 3)
        hearing = events[-1]["hearing"]
        self.assertEqual(hearing["verdict"]["winner"], "defense")

        case["interventions"] = ["The deadline is tomorrow."]
        route = f"/api/hearings/{hearing['id']}/interventions"
        updated = self.request(browser, "POST", route, case, stream=True)[-1]
        self.assertEqual(updated["type"], "complete", updated)
        self.assertEqual(updated["hearing"]["id"], hearing["id"])
        self.assertEqual(updated["hearing"]["verdict"]["winner"], "opposition")

    def test_browsers_connect_and_disconnect_independently(self):
        first, second = SimpleCookie(), SimpleCookie()
        self.connect(first, "first-test-key")
        self.assertFalse(self.request(second, "GET", "/api/status")["configured"])
        self.connect(second, "second-test-key")
        self.assertEqual(self.request(first, "GET", "/api/status")["model"], "model-a")
        self.request(first, "DELETE", "/api/connection")
        self.assertNotIn(SESSION_COOKIE, first)
        self.assertFalse(self.request(first, "GET", "/api/status")["configured"])
        self.assertEqual(self.request(second, "GET", "/api/status")["model"], "model-b")

    @patch.dict(os.environ, {"VERDICT_SESSION_SECRET": "", "AGENTROUTER_API_KEY": "unused"})
    def test_tab_session_needs_no_deployment_secret_or_shared_key(self):
        browser = SimpleCookie()
        status = self.request(browser, "GET", "/api/status")
        self.assertTrue(status["hosted"])
        self.assertEqual(status["sessionMode"], "tab")
        self.assertFalse(status["configured"])
        config = {"baseUrl": BASE, "key": "first-test-key"}
        state = self.request(browser, "POST", "/api/connection", config)
        self.assertFalse(browser)
        session = {**config, "version": 1, "assignments": state["overrides"],
                   "providerId": state["providerId"], "allowCredits": False}
        restored = self.request(browser, "POST", "/api/status", {"tabSession": session})
        self.assertEqual(restored["assignments"], state["assignments"])
        case = {"prompt": "Should we start a pilot?", "mode": "provider", "tabSession": session,
                "expectedProviderId": state["providerId"], "expectedAssignments": state["assignments"]}
        events = self.request(browser, "POST", "/api/hearings", case, stream=True)
        self.assertEqual(events[-1]["type"], "complete")
        self.assertNotIn("tabSession", events[-1]["hearing"])
        self.assertFalse(self.request(browser, "GET", "/api/status")["configured"])

    def test_stale_cookie_is_cleared_without_blocking_the_demo(self):
        browser = SimpleCookie()
        browser[SESSION_COOKIE] = "expired"
        demo = self.request(browser, "POST", "/api/hearings", {"prompt": "Should we use TypeScript?", "mode": "offline"})
        self.assertEqual(demo["mode"], "offline")
        self.assertNotIn(SESSION_COOKIE, browser)
