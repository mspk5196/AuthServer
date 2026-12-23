# MSPK Auth Server Spring Boot Starter (`auth-client-spring-boot-starter`)

> **Security Warning:** This starter and your `MSPK_API_SECRET` must **only** be used on your backend server. Never embed secrets in frontend or mobile clients — always load them via environment variables / `.env` files.

## Configuration (`application.yml`)

```yaml
mspk:
  auth:
    base-url: https://cpanel-backend.mspkapps.in/api/v1
    api-key: ${MSPK_API_KEY}
    api-secret: ${MSPK_API_SECRET}
```

## Usage

```java
@RestController
public class AuthProxyController {
    private final AuthServerClient authClient;

    public AuthProxyController(AuthServerClient authClient) {
        this.authClient = authClient;
    }

    @PostMapping("/login")
    public Map<String, Object> login(@RequestBody Map<String, String> body) throws Exception {
        return authClient.login(body.get("email"), body.get("password"));
    }
}
```
