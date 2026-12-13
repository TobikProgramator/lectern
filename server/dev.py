"""Local test without the host app: LECTERN_NOAUTH=1 LECTERN_DIR=/tmp/lectern-dev python dev.py [port]"""
import os
import pathlib
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import lectern_app


class H(BaseHTTPRequestHandler):
    def _go(self, m):
        if not lectern_app.handle(self, m):
            self.send_response(302); self.send_header("Location", "/lectern/"); self.end_headers()
    def do_GET(self):
        if self.path == "/_test/speech.wav":  # local testing only: speech instead of a microphone
            data = pathlib.Path(os.environ.get("LECTERN_TEST_AUDIO") or pathlib.Path(__file__).resolve().parent.parent / "testdata" / "hall.wav").read_bytes()
            self.send_response(200); self.send_header("Content-Type", "audio/wav"); self.send_header("Content-Length", str(len(data))); self.end_headers()
            return self.wfile.write(data)
        self._go("GET")
    def do_HEAD(self): self._go("HEAD")
    def do_POST(self): self._go("POST")
    def do_PUT(self): self._go("PUT")
    def do_DELETE(self): self._go("DELETE")


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8766
    print(f"http://127.0.0.1:{port}/lectern/")
    ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
