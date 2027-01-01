import http.server
from email import policy
from email.parser import BytesParser
from pathlib import Path


class Receiver(http.server.BaseHTTPRequestHandler):
    attempts = 0

    def do_POST(self):
        assert self.path == "/api/calls/demo/recordings"
        assert self.headers["Authorization"] == "Bearer callback-test"
        assert self.headers["Idempotency-Key"] == "demo"
        data = self.rfile.read(int(self.headers["Content-Length"]))
        message = BytesParser(policy=policy.default).parsebytes(
            b"Content-Type: " + self.headers["Content-Type"].encode() + b"\r\n\r\n" + data
        )
        fields = []
        for part in message.iter_parts():
            field = part.get_param("name", header="content-disposition")
            fields.append(field)
            name = part.get_filename() or "metadata.json"
            assert Path(name).name == name
            path = Path("/tmp") / name
            payload = part.get_payload(decode=True)
            if Receiver.attempts:
                assert path.read_bytes() == payload
            else:
                path.write_bytes(payload)
        assert sorted(fields) == ["metadata", "mix", "tracks", "tracks"]
        Receiver.attempts += 1
        self.send_response(503 if Receiver.attempts == 1 else 204)
        self.end_headers()
        if Receiver.attempts == 2:
            Path("/tmp/received").touch()


http.server.HTTPServer(("", 8000), Receiver).serve_forever()
