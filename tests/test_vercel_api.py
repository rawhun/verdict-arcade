import json
import http.client
import os
import threading
import time
import unittest
from http.server import HTTPServer
from unittest.mock import patch

from agentrouter import Connection, Endpoint, ProviderError
from api.index import SESSION_TTL, _cipher, _decode_session, _encode_session, _public_endpoint, handler
from engine import BadCase


class VercelApiTests(unittest.TestCase):
    def setUp(self):
        self.secret = patch.dict(os.environ, {"VERDICT_SESSION_SECRET": "test-secret-value-" * 3})
        self.secret.start()
        self.addCleanup(self.secret.stop)

    def test_rewritten_status_route_returns_json(self):
        server = HTTPServer(("127.0.0.1", 0), handler)
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

        connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        self.addCleanup(connection.close)
        connection.request("GET", "/api/index?route=status")
        response = connection.getresponse()

        self.assertEqual(response.status, 200)
        self.assertEqual(response.getheader("Content-Type"), "application/json; charset=utf-8")
        self.assertEqual(json.loads(response.read())["mode"], "offline")

    def test_rewritten_hearing_route_runs_offline_demo(self):
        server = HTTPServer(("127.0.0.1", 0), handler)
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

        connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        self.addCleanup(connection.close)
        payload = json.dumps({
            "prompt": "Should we use TypeScript for our next project?",
            "mode": "offline",
        })
        origin = f"http://127.0.0.1:{server.server_port}"
        connection.request(
            "POST",
            "/api/index?route=hearings",
            body=payload,
            headers={
                "Content-Type": "application/json",
                "Origin": origin,
                "Sec-Fetch-Site": "same-origin",
            },
        )
        response = connection.getresponse()
        hearing = json.loads(response.read())

        self.assertEqual(response.status, 200)
        self.assertEqual(hearing["mode"], "offline")
        self.assertEqual(len(hearing["jurors"]), 3)

    def test_encrypted_session_round_trips_without_exposing_provider_key(self):
        settings = Connection()
        settings.provider_id = "a" * 32
        settings.key = "sensitive-provider-key"
        settings.manual = {"chief": "model-a", "defense": ""}
        settings.allow_credits = True

        token = _encode_session(settings)
        state = _decode_session(token)

        self.assertNotIn(settings.key, token)
        self.assertEqual(state["key"], settings.key)
        self.assertEqual(state["assignments"], settings.manual)

    def test_invalid_session_returns_auth_error(self):
        with self.assertRaises(ProviderError) as raised:
            _decode_session("not-a-valid-session")
        self.assertEqual(raised.exception.status, 401)

    def test_expired_session_returns_auth_error(self):
        token = _cipher().encrypt_at_time(b"{}", int(time.time()) - SESSION_TTL - 1).decode("ascii")
        with self.assertRaises(ProviderError) as raised:
            _decode_session(token)
        self.assertEqual(raised.exception.status, 401)

    def test_private_provider_address_is_rejected(self):
        with self.assertRaises(BadCase):
            _public_endpoint(Endpoint("https://127.0.0.1/v1"))

    def test_cross_origin_mutation_is_rejected(self):
        server = HTTPServer(("127.0.0.1", 0), handler)
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

        connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        self.addCleanup(connection.close)
        connection.request(
            "POST",
            "/api/index?route=connection",
            body="{}",
            headers={
                "Content-Type": "application/json",
                "Origin": "https://attacker.example",
                "Sec-Fetch-Site": "cross-site",
            },
        )
        response = connection.getresponse()

        self.assertEqual(response.status, 403)
        self.assertIn("own deployed address", json.loads(response.read())["error"])


if __name__ == "__main__":
    unittest.main()
