# MSPK Auth Server Python Client (`mspk-auth-client`)

Zero-dependency Python client for MSPK Auth Server with automatic HMAC-SHA256 request signing.

> **Security Warning:** This SDK and your `MSPK_API_SECRET` must **only** be used in your backend server. Never expose API secrets in frontend or mobile apps — always load credentials from server `.env` / environment variables.

## Usage

```python
import os
from mspk_auth_client import AuthClient

client = AuthClient(
    api_key=os.environ["MSPK_API_KEY"],
    api_secret=os.environ["MSPK_API_SECRET"],
)
resp = client.login("user@example.com", "password")

# Hosted Redirect 2FA & Step-Up
step_up = client.create_mfa_step_up_challenge(
    access_token,
    redirect_uri="https://app.example.com/mfa/callback",
    action="confirm_payout",
    state="state123",
)
# Redirect user to step_up["mfa_redirect_url"], then on callback:
proof = client.exchange_mfa_code(callback_code)
```
