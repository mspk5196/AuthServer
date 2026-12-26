import hashlib
import hmac
import json
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Optional

DEFAULT_BASE_URL = "https://cpanel-backend.mspkapps.in/api/v1"


class AuthServerError(Exception):
    def __init__(self, message: str, status_code: int = 500, code: Optional[str] = None, raw: Optional[Dict[str, Any]] = None):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.raw = raw or {}


class AuthClient:
    """Zero-dependency HTTP + HMAC-SHA256 client for MSPK Auth Server."""

    def __init__(self, api_key: str, api_secret: str, base_url: str = DEFAULT_BASE_URL, timeout: float = 15.0):
        if not api_key or not api_key.strip():
            raise ValueError("api_key is required")
        if not api_secret or not api_secret.strip():
            raise ValueError("api_secret is required")
        self.api_key = api_key.strip()
        self.api_secret = api_secret.strip()
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    def sign(self, method: str, pathname: str, timestamp: str, raw_body: bytes) -> str:
        body_hash = hashlib.sha256(raw_body).hexdigest()
        message = f"{method.upper()}:{pathname}:{timestamp}:{body_hash}".encode("utf-8")
        return hmac.new(self.api_secret.encode("utf-8"), message, hashlib.sha256).hexdigest()

    def request(
        self,
        method: str,
        endpoint: str,
        payload: Optional[Dict[str, Any]] = None,
        bearer_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        if not endpoint.startswith("/"):
            endpoint = "/" + endpoint
        full_url = f"{self.base_url}/{self.api_key}{endpoint}"
        pathname = urllib.parse.urlparse(full_url).path

        raw_body = b""
        if payload is not None:
            raw_body = json.dumps(payload, separators=(",", ":")).encode("utf-8")

        timestamp = str(int(time.time()))
        signature = self.sign(method, pathname, timestamp, raw_body)

        headers = {
            "Content-Type": "application/json",
            "X-API-Key": self.api_key,
            "X-Timestamp": timestamp,
            "X-Signature": signature,
        }
        if bearer_token:
            headers["Authorization"] = f"Bearer {bearer_token}"

        req = urllib.request.Request(
            full_url,
            data=raw_body if raw_body else None,
            headers=headers,
            method=method.upper(),
        )

        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw_resp = resp.read().decode("utf-8")
                return json.loads(raw_resp) if raw_resp else {}
        except urllib.error.HTTPError as exc:
            err_text = exc.read().decode("utf-8", errors="replace")
            try:
                err_json = json.loads(err_text)
            except Exception:
                err_json = {}
            raise AuthServerError(
                err_json.get("message") or err_text or "Request failed",
                status_code=exc.code,
                code=err_json.get("error"),
                raw=err_json,
            ) from exc

    def register(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        return self.request("POST", "/auth/register", payload)

    def login(
        self,
        email: str,
        password: str,
        redirect_uri: Optional[str] = None,
        state: Optional[str] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {"email": email, "password": password}
        if redirect_uri:
            payload["redirect_uri"] = redirect_uri
        if state:
            payload["state"] = state
        return self.request("POST", "/auth/login", payload)

    def create_mfa_step_up_challenge(
        self,
        access_token: str,
        redirect_uri: str,
        action: Optional[str] = None,
        state: Optional[str] = None,
        require_setup: bool = False,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "redirect_uri": redirect_uri,
            "require_setup": require_setup,
        }
        if action:
            payload["action"] = action
        if state:
            payload["state"] = state
        return self.request("POST", "/auth/mfa/challenge", payload, bearer_token=access_token)

    def exchange_mfa_code(self, code: str) -> Dict[str, Any]:
        return self.request("POST", "/auth/mfa/exchange", {"code": code})

    def verify_mfa(self, mfa_token: str, code: str) -> Dict[str, Any]:
        return self.request("POST", "/auth/mfa/verify", {"mfa_token": mfa_token, "code": code})

    def setup_mfa_onboarding(self, mfa_token: str) -> Dict[str, Any]:
        return self.request("POST", "/auth/mfa/setup-onboarding", {"mfa_token": mfa_token})

    def confirm_mfa_onboarding(self, mfa_token: str, code: str) -> Dict[str, Any]:
        return self.request("POST", "/auth/mfa/confirm-onboarding", {"mfa_token": mfa_token, "code": code})

    def verify_token(self, token: str) -> Dict[str, Any]:
        return self.request("POST", "/auth/verify-token", {"token": token})

    def refresh_token(self, refresh_token: str) -> Dict[str, Any]:
        return self.request("POST", "/auth/refresh-token", {"refresh_token": refresh_token})

    def request_password_reset(self, email: str) -> Dict[str, Any]:
        return self.request("POST", "/auth/request-password-reset", {"email": email})

    def get_profile(self, access_token: str) -> Dict[str, Any]:
        return self.request("GET", "/user/profile", bearer_token=access_token)

    def update_profile(self, access_token: str, updates: Dict[str, Any]) -> Dict[str, Any]:
        return self.request("PATCH", "/user/profile", payload=updates, bearer_token=access_token)

    def send_mail(self, to: str, subject: str, html: str) -> Dict[str, Any]:
        return self.request("POST", "/mail/send", {"to": to, "subject": subject, "html": html})
