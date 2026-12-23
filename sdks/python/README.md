# MSPK Auth Server Python Client (`mspk-auth-client`)

Zero-dependency Python client for MSPK Auth Server with automatic HMAC-SHA256 request signing.

## Usage

```python
from mspk_auth_client import AuthClient

client = AuthClient(api_key="ak_...", api_secret="as_...")
resp = client.login("user@example.com", "password")
```
