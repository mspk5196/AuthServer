import hashlib
import hmac
import json
import unittest
import urllib.parse
from unittest.mock import patch

from mspk_auth_client import AuthClient


class _MockResponse:
    def __init__(self, payload: dict):
        self._raw = json.dumps(payload).encode("utf-8")

    def read(self) -> bytes:
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class TestAuthClient(unittest.TestCase):
    def test_login_and_verify_token_hmac(self):
        api_key = "ak_py_123"
        api_secret = "as_py_secret_456"

        def fake_urlopen(req, timeout=15.0):
            raw_body = req.data or b""
            ts = req.get_header("X-timestamp")
            sig = req.get_header("X-signature")
            self.assertEqual(req.get_header("X-api-key"), api_key)

            pathname = urllib.parse.urlparse(req.full_url).path
            body_hash = hashlib.sha256(raw_body).hexdigest()
            msg = f"{req.get_method()}:{pathname}:{ts}:{body_hash}".encode("utf-8")
            expected = hmac.new(api_secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()
            self.assertEqual(sig, expected)

            if pathname.endswith("/auth/login"):
                return _MockResponse({"success": True, "mfa_required": True, "mfa_token": "tok-1"})
            return _MockResponse({"success": True, "valid": True, "user": {"id": "u-1"}})

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            client = AuthClient(api_key=api_key, api_secret=api_secret, base_url="https://auth.example.com/api/v1")
            login_resp = client.login("user@example.com", "pw123")
            self.assertTrue(login_resp["mfa_required"])
            self.assertEqual(login_resp["mfa_token"], "tok-1")

            verify_resp = client.verify_token("jwt-abc")
            self.assertTrue(verify_resp["valid"])
            self.assertEqual(verify_resp["user"]["id"], "u-1")


if __name__ == "__main__":
    unittest.main()
