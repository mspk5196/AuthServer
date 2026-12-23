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
```
