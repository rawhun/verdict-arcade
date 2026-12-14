"""Vercel Function adapter for the Verdict Arcade API."""
import base64
import hashlib
import ipaddress
import json
import os
import re
import socket
import threading
from http.cookies import CookieError, SimpleCookie
from urllib.parse import parse_qs, urlsplit

from cryptography.fernet import Fernet, InvalidToken

from agentrouter import (
    ROLES,
    Connection,
    ProviderError,
    credential,
    entered_endpoint,
    valid_model_id,
)
from engine import BadCase
from server import CourtHandler


SESSION_COOKIE = "verdict_session"
SESSION_TTL = 12 * 60 * 60
MAX_SESSION_COOKIE_SIZE = 3500
ALLOWED_ROUTE = re.compile(r"(?:status|connection|hearings(?:/[A-Za-z0-9_-]{1,64}/interventions)?)")


def _cipher():
    secret = os.environ.get("VERDICT_SESSION_SECRET", "")
    raw = secret.encode("utf-8")
    if len(raw) < 32:
        return None
    return Fernet(base64.urlsafe_b64encode(hashlib.sha256(raw).digest()))


def _encode_session(settings):
    cipher = _cipher()
    if cipher is None:
        raise ProviderError(
            "Set VERDICT_SESSION_SECRET in Vercel to enable secure provider sessions.",
            503,
        )
    state = {
        "version": 1,
        "providerId": settings.provider_id,
        "baseUrl": settings.gateway.base_url,
        "key": settings.key,
        "authMode": settings.gateway.auth_mode,
        "headerName": settings.gateway.header_name,
        "protocol": settings.gateway.protocol,
        "allowCredits": settings.allow_credits,
        "assignments": settings.manual,
    }
    token = cipher.encrypt(json.dumps(state, separators=(",", ":")).encode("utf-8")).decode("ascii")
    if len(token) > MAX_SESSION_COOKIE_SIZE:
        raise ProviderError("These settings exceed the encrypted cookie size limit. Try shorter model IDs or a shorter key.", 413)
    return token


def _decode_session(token):
    cipher = _cipher()
    if cipher is None:
        raise ProviderError(
            "Set VERDICT_SESSION_SECRET in Vercel to enable secure provider sessions.",
            503,
        )
    try:
        state = json.loads(cipher.decrypt(token.encode("ascii"), ttl=SESSION_TTL))
    except (InvalidToken, ValueError, UnicodeError, RecursionError):
        raise ProviderError("Your secure provider session expired. Reconnect in Model settings.", 401)
    return _validate_session(state)


def _validate_session(state):
    if not isinstance(state, dict) or state.get("version") != 1:
        raise ProviderError("Your secure provider session is invalid. Reconnect in Model settings.", 401)
    provider_id = state.get("providerId")
    assignments = state.get("assignments")
    if (not isinstance(provider_id, str) or not re.fullmatch(r"[a-f0-9]{32}", provider_id)
            or not isinstance(assignments, dict)
            or any(role not in ROLES or (model != "" and not valid_model_id(model))
                   for role, model in assignments.items())
            or not isinstance(state.get("allowCredits"), bool)):
        raise ProviderError("Your secure provider session is invalid. Reconnect in Model settings.", 401)
    return state


def _public_endpoint(endpoint):
    parts = urlsplit(endpoint.base_url)
    if parts.scheme != "https":
        raise BadCase("Vercel can connect only to public HTTPS model providers.")
    host = parts.hostname
    try:
        addresses = {ipaddress.ip_address(host)}
    except ValueError:
        if host == "localhost" or host.endswith((".localhost", ".local", ".internal")):
            raise BadCase("Vercel cannot connect to a local or private model provider.")
        try:
            results = socket.getaddrinfo(host, parts.port or 443, type=socket.SOCK_STREAM)
        except OSError:
            raise ProviderError("The provider hostname could not be resolved.", 400)
        addresses = {ipaddress.ip_address(result[4][0]) for result in results}
    if not addresses or any(not address.is_global or address.is_multicast for address in addresses):
        raise BadCase("Vercel can connect only to public HTTPS model providers.")
    # The transport uses these exact addresses throughout this invocation.
    return tuple(str(address) for address in sorted(addresses, key=lambda ip: ip.version))


class handler(CourtHandler):
    """The HTTP server may be shared. Keep all browser state on the request."""
    def parse_request(self):
        if not super().parse_request():
            return False
        location = urlsplit(self.path)
        if location.path.rstrip("/") in ("/api", "/api/index", "/api/index.py"):
            routes = parse_qs(location.query).get("route", [])
            route = routes[0] if len(routes) == 1 else ""
            self.path = "/api/" + route if ALLOWED_ROUTE.fullmatch(route) else "/api/not-found"
        return True

    def local_request(self, mutation=False):
        self._cookie = None
        self._use_cookie = _cipher() is not None
        self.settings = Connection(resolve_provider=_public_endpoint)
        self.hearing_slot = threading.BoundedSemaphore(1)
        if mutation:
            host = self.headers.get("Host", "").lower()
            origin = self.headers.get("Origin", "").lower()
            local = host.startswith(("localhost:", "127.0.0.1:", "[::1]:"))
            if (not host or (origin != "https://" + host and not (local and origin == "http://" + host))
                    or self.headers.get("Sec-Fetch-Site") == "cross-site"):
                raise ProviderError("Open Verdict Arcade from its own deployed address to change settings.", 403)
        if self.command == "DELETE":
            return
        cookies = SimpleCookie()
        try:
            cookies.load(self.headers.get("Cookie", ""))
        except (CookieError, ValueError):
            return
        if SESSION_COOKIE in cookies:
            try:
                self._restore(_decode_session(cookies[SESSION_COOKIE].value))
            except (BadCase, ProviderError):
                # A stale cookie should never break demos or prevent reconnecting.
                self._cookie = ""

    def _restore(self, state):
        settings = self.settings
        endpoint = entered_endpoint(state, settings.gateway)
        key = credential(state.get("key"), endpoint.auth_mode)
        settings.gateway = endpoint
        settings.key = key
        settings.source = "session"
        settings.provider_id = state["providerId"]
        settings.allow_credits = state["allowCredits"]
        settings.manual = state["assignments"].copy()

    def get_result(self, path):
        if path != "/api/status":
            raise ProviderError("This API route does not exist.", 404)
        if self.settings.provider_id:
            self.settings.configure({})
        super().get_result(path)

    def post_result(self, path, body):
        if "tabSession" in body:
            if self._use_cookie:
                raise ProviderError("Session settings changed. Reload the page and reconnect.", 409)
            self._restore(_validate_session(body.pop("tabSession")))
        if path == "/api/status":
            return self.get_result(path)
        super().post_result(path, body)

    def json_reply(self, payload, code=200):
        if code < 400 and "configured" in payload:
            payload.update(hosted=True, sessionMode="cookie" if self._use_cookie else "tab")
            if self.command == "DELETE":
                self._cookie = ""
            elif self._use_cookie and self.command == "POST" and urlsplit(self.path).path == "/api/connection":
                self._cookie = _encode_session(self.settings)
        super().json_reply(payload, code)

    def end_headers(self):
        cookie = getattr(self, "_cookie", None)
        if cookie is not None:
            self.send_header(
                "Set-Cookie",
                f"{SESSION_COOKIE}={cookie}; Path=/api; Max-Age={SESSION_TTL if cookie else 0}; "
                "HttpOnly; Secure; SameSite=Strict",
            )
        super().end_headers()
