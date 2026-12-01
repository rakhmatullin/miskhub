"""Test TLS SMTP message construction without sending any email."""
import http.client
import importlib.util
import json
from http.server import ThreadingHTTPServer
from threading import Thread
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("relay", Path(__file__).parents[1] / "tools/remarks-mail/relay.py")
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)


class RelayTest(unittest.TestCase):
    def setUp(self):
        self.envelope = {
            "host": "smtp.example.com", "port": 587, "login": "sender@example.com", "password": "test",
            "from": "sender@example.com", "fromName": "Исполнитель", "to": ["to@example.com"],
            "cc": ["copy@example.com"], "subject": "Предписание № 5", "body": "Текст письма.",
            "filename": "Предписание.pdf",
        }
        self.pdf = b"%PDF-1.7\n"

    def test_message_and_starttls(self):
        smtp = Mock()
        smtp.send_message.return_value = {"copy@example.com": (550, b"rejected")}
        with patch.object(relay.smtplib, "SMTP", return_value=smtp):
            self.assertEqual(relay.send_mail(self.envelope, self.pdf), ["copy@example.com"])
        self.assertEqual([call[0] for call in smtp.mock_calls],
                         ["ehlo", "starttls", "ehlo", "login", "send_message", "close"])
        call = smtp.send_message.call_args
        message = call.args[0]
        self.assertEqual(message["Subject"], self.envelope["subject"])
        self.assertEqual(call.kwargs["to_addrs"], ["to@example.com", "copy@example.com"])
        attachment = next(message.iter_attachments())
        self.assertEqual(attachment.get_filename(), "Предписание.pdf")
        self.assertEqual(attachment.get_payload(decode=True), self.pdf)

    def test_http_requires_paired_origin_and_token(self):
        smtp = Mock()
        smtp.send_message.return_value = {}
        boundary = "miskhub-test-boundary"
        body = (b"--" + boundary.encode() + b"\r\n"
                b'Content-Disposition: form-data; name="envelope"; filename="blob"\r\n'
                b"Content-Type: application/json\r\n\r\n" + json.dumps(self.envelope).encode()
                + b"\r\n--" + boundary.encode() + b"\r\n"
                b'Content-Disposition: form-data; name="pdf"; filename="rdt.pdf"\r\n'
                b"Content-Type: application/pdf\r\n\r\n" + self.pdf
                + b"\r\n--" + boundary.encode() + b"--\r\n")
        with ThreadingHTTPServer(("127.0.0.1", 0), relay.Handler) as server:
            server.token = b"fixture-token"
            Thread(target=server.serve_forever, daemon=True).start()
            try:
                with patch.object(relay, "PORT", server.server_port), patch.object(relay.smtplib, "SMTP", return_value=smtp):
                    conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=3)
                    headers = {"Origin": relay.ORIGIN, "Content-Type": "multipart/form-data; boundary=" + boundary}
                    conn.request("OPTIONS", "/send", headers={**headers, "Access-Control-Request-Method": "POST"})
                    response = conn.getresponse()
                    self.assertEqual(response.status, 204)
                    self.assertEqual(response.getheader("Access-Control-Allow-Origin"), relay.ORIGIN)
                    response.read()
                    conn.request("GET", "/session", headers={"Origin": "https://other.example"})
                    response = conn.getresponse()
                    self.assertEqual(response.status, 403)
                    response.read()
                    conn.request("GET", "/session", headers={"Origin": relay.ORIGIN})
                    response = conn.getresponse()
                    self.assertEqual(response.status, 200)
                    self.assertEqual(json.loads(response.read())["token"], "fixture-token")
                    conn.request("POST", "/send", body, headers)
                    response = conn.getresponse()
                    self.assertEqual(response.status, 403)
                    response.read()
                    conn.request("POST", "/send", body, {**headers, "X-MiskHub-Mail": "fixture-token"})
                    response = conn.getresponse()
                    self.assertEqual(response.status, 200)
                    self.assertEqual(json.loads(response.read()), {"ok": True, "rejected": []})
                    smtp.send_message.assert_called_once()
                    conn.close()
            finally:
                server.shutdown()

    def test_requires_tls_and_valid_envelope(self):
        for replacement in ({"port": 25}, {"subject": "Test\nBcc: hidden@example.com"}, {"to": []}):
            with self.subTest(replacement=replacement), self.assertRaises(relay.RequestError):
                relay.send_mail({**self.envelope, **replacement}, self.pdf)


if __name__ == "__main__":
    unittest.main()
