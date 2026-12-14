#!/usr/bin/env python3
"""Start the local Courtroom website with python3 server.py."""
import argparse
import json
import mimetypes
import re
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

from agentrouter import Connection, ProviderError, live_hearing, panel_expectations
from engine import BadCase, case_record, offline_hearing


PUBLIC = Path(__file__).resolve().parent / "public"
INTERVENTION = re.compile(r"/api/hearings/([A-Za-z0-9_-]{1,64})/interventions")


class CourtServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, handler):
        self.connection_settings = Connection()
        self.hearing_slot = threading.BoundedSemaphore(1)
        super().__init__(address, handler)


class CourtHandler(BaseHTTPRequestHandler):
    server_version = "Courtroom/1.0"

    def setup(self):
        super().setup()
        self.connection.settimeout(20)

    def log_message(self, fmt, *args):
        # Prompts, upstream errors and credentials stay out of request logs.
        pass

    def reply(self, code, raw, mime):
        self.send_response(code)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(raw)

    def json_reply(self, payload, code=200):
        self.reply(code, json.dumps(payload, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def local_request(self, mutation=False):
        self.settings = self.server.connection_settings
        self.hearing_slot = self.server.hearing_slot
        port = self.server.server_port
        authorities = {f"{host}:{port}" for host in ("localhost", "127.0.0.1", "[::1]")}
        if port == 80:
            authorities.update(("localhost", "127.0.0.1", "[::1]"))
        host = self.headers.get("Host", "").lower()
        if host not in authorities:
            raise ProviderError("Open the court using its localhost address.", 403)
        if mutation:
            origin = self.headers.get("Origin")
            if (origin and origin.lower() != "http://" + host) or self.headers.get("Sec-Fetch-Site") == "cross-site":
                raise ProviderError("Open the court directly to change this local session.", 403)

    def read_body(self):
        if self.headers.get_content_type() != "application/json":
            raise ProviderError("Send application/json to this endpoint.", 415)
        lengths = self.headers.get_all("Content-Length", [])
        if len(lengths) != 1 or not re.fullmatch(r"\d{1,7}", lengths[0]) or self.headers.get("Transfer-Encoding"):
            raise ProviderError("A valid content length is required.", 411)
        length = int(lengths[0])
        if not 0 < length <= 150_000:
            raise ProviderError("The request is empty or exceeds the size limit.", 413)
        try:
            body = json.loads(self.rfile.read(length))
        except (ValueError, RecursionError):
            raise BadCase("Send a valid JSON request.")
        if not isinstance(body, dict):
            raise BadCase("Send a JSON object.")
        return body

    def get_result(self, path):
        if path == "/api/status":
            self.json_reply(self.settings.status())
            return
        if path.startswith("/api/"):
            raise ProviderError("This API route does not exist.", 404)
        file = PUBLIC / ("index.html" if path == "/" else unquote(path).lstrip("/"))
        try:
            file = file.resolve()
            if PUBLIC not in file.parents or not file.is_file() or any(part.startswith(".") for part in file.relative_to(PUBLIC).parts):
                raise ProviderError("This page does not exist.", 404)
            raw = file.read_bytes()
        except (OSError, ValueError, RuntimeError):
            raise ProviderError("This file is unavailable.", 404)
        mime = mimetypes.guess_type(file.name)[0] or "application/octet-stream"
        if mime.startswith("text/") or mime == "application/javascript":
            mime += "; charset=utf-8"
        self.reply(200, raw, mime)

    def stream_hearing(self, record, settings, expected):
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
        self.send_header("Cache-Control", "no-store, no-transform")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

        def emit(event):
            line = json.dumps(event, ensure_ascii=False) + "\n"
            self.wfile.write(line.encode("utf-8"))
            self.wfile.flush()

        try:
            hearing = live_hearing(record, settings, emit, expected)
            emit({"type": "complete", "hearing": hearing})
        except (BadCase, ProviderError) as error:
            emit({"type": "error", "error": str(error)})
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            return
        except Exception:
            emit({"type": "error", "error": "The court could not complete this hearing."})

    def post_result(self, path, body):
        settings = self.settings
        if path == "/api/connection":
            self.json_reply(settings.configure(body))
            return
        match = INTERVENTION.fullmatch(path)
        if path != "/api/hearings" and not match:
            raise ProviderError("This API route does not exist.", 404)
        if match:
            if "id" in body and body["id"] != match.group(1):
                raise BadCase("The case identifier does not match the route.")
            body["id"] = match.group(1)
            if not body.get("interventions"):
                raise BadCase("Include the public submission in the case record.")
        record = case_record(body)
        mode = body.get("mode", settings.status()["mode"])
        if mode == "offline":
            result = offline_hearing(record)
        elif mode in ("agentrouter", "provider"):
            expected = panel_expectations(body)
            expected["mode"] = mode
            if not self.hearing_slot.acquire(blocking=False):
                raise ProviderError("A live hearing is in progress. Try again after it concludes.", 429)
            try:
                if "application/x-ndjson" in self.headers.get("Accept", "").lower():
                    self.stream_hearing(record, settings, expected)
                    return
                result = live_hearing(record, settings, expected=expected)
            finally:
                self.hearing_slot.release()
        else:
            raise BadCase("Choose a supported hearing mode.")
        self.json_reply(result)

    def dispatch(self):
        try:
            self.local_request(self.command in ("POST", "DELETE"))
            path = urlsplit(self.path).path
            if self.command in ("GET", "HEAD"):
                self.get_result(path)
            elif self.command == "POST":
                self.post_result(path, self.read_body())
            elif self.command == "DELETE" and path == "/api/connection":
                self.json_reply(self.settings.reset())
            else:
                raise ProviderError("This API route does not exist.", 404)
        except BadCase as error:
            self.json_reply({"error": str(error)}, 400)
        except ProviderError as error:
            self.json_reply({"error": str(error)}, error.status)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True
        except Exception:
            self.json_reply({"error": "The court could not complete this request."}, 500)

    do_GET = do_HEAD = do_POST = do_DELETE = dispatch


def main():
    parser = argparse.ArgumentParser(description="Serve the Courtroom website on this computer.")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--open", action="store_true", help="Open the courtroom in your default browser.")
    options = parser.parse_args()
    if not 0 <= options.port <= 65535:
        parser.error("--port must be between 0 and 65535")
    try:
        server = CourtServer(("127.0.0.1", options.port), CourtHandler)
    except (OSError, ValueError) as error:
        parser.exit(1, f"Could not start Courtroom: {error}\n")
    with server:
        url = f"http://localhost:{server.server_port}/"
        print(f"Verdict Arcade is listening at {url}", flush=True)
        if options.open:
            threading.Thread(target=webbrowser.open, args=(url,), daemon=True).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
