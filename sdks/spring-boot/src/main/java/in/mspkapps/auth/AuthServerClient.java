package in.mspkapps.auth;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.util.HexFormat;
import java.util.Map;

public class AuthServerClient {
    private final String baseUrl;
    private final String apiKey;
    private final String apiSecret;
    private final HttpClient httpClient;
    private final ObjectMapper objectMapper;

    public AuthServerClient(AuthServerProperties props) {
        if (props.getApiKey() == null || props.getApiKey().isBlank()) {
            throw new IllegalArgumentException("mspk.auth.api-key is required");
        }
        if (props.getApiSecret() == null || props.getApiSecret().isBlank()) {
            throw new IllegalArgumentException("mspk.auth.api-secret is required");
        }
        this.baseUrl = props.getBaseUrl().replaceAll("/+$", "");
        this.apiKey = props.getApiKey().trim();
        this.apiSecret = props.getApiSecret().trim();
        this.httpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(15)).build();
        this.objectMapper = new ObjectMapper();
    }

    public String sign(String method, String pathname, String timestamp, byte[] rawBody) throws Exception {
        byte[] bodyHash = MessageDigest.getInstance("SHA-256").digest(rawBody);
        String message = method.toUpperCase() + ":" + pathname + ":" + timestamp + ":" + HexFormat.of().formatHex(bodyHash);
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(apiSecret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        return HexFormat.of().formatHex(mac.doFinal(message.getBytes(StandardCharsets.UTF_8)));
    }

    public Map<String, Object> request(String method, String endpoint, Object body, String bearerToken) throws Exception {
        String normalizedEndpoint = endpoint.startsWith("/") ? endpoint : "/" + endpoint;
        String fullUrl = baseUrl + "/" + apiKey + normalizedEndpoint;
        URI uri = URI.create(fullUrl);
        String pathname = uri.getPath();

        byte[] rawBody = body != null
                ? objectMapper.writeValueAsString(body).getBytes(StandardCharsets.UTF_8)
                : new byte[0];

        String timestamp = String.valueOf(Instant.now().getEpochSecond());
        String signature = sign(method, pathname, timestamp, rawBody);

        HttpRequest.Builder builder = HttpRequest.newBuilder()
                .uri(uri)
                .timeout(Duration.ofSeconds(15))
                .header("Content-Type", "application/json")
                .header("X-API-Key", apiKey)
                .header("X-Timestamp", timestamp)
                .header("X-Signature", signature);

        if (bearerToken != null && !bearerToken.isBlank()) {
            builder.header("Authorization", "Bearer " + bearerToken);
        }

        HttpRequest.BodyPublisher publisher = rawBody.length > 0
                ? HttpRequest.BodyPublishers.ofByteArray(rawBody)
                : HttpRequest.BodyPublishers.noBody();

        HttpRequest req = builder.method(method.toUpperCase(), publisher).build();
        HttpResponse<String> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString());

        Map<String, Object> parsed = resp.body() != null && !resp.body().isBlank()
                ? objectMapper.readValue(resp.body(), new TypeReference<>() {})
                : Map.of();

        if (resp.statusCode() >= 400) {
            throw new RuntimeException("AuthServer error (" + resp.statusCode() + "): " + parsed.getOrDefault("message", resp.body()));
        }
        return parsed;
    }

    public Map<String, Object> login(String email, String password) throws Exception {
        return request("POST", "/auth/login", Map.of("email", email, "password", password), null);
    }

    public Map<String, Object> loginWithRedirect(String email, String password, String redirectUri, String state) throws Exception {
        Map<String, Object> body = new java.util.HashMap<>();
        body.put("email", email);
        body.put("password", password);
        if (redirectUri != null && !redirectUri.isBlank()) body.put("redirect_uri", redirectUri);
        if (state != null && !state.isBlank()) body.put("state", state);
        return request("POST", "/auth/login", body, null);
    }

    public Map<String, Object> createMfaStepUpChallenge(String accessToken, String redirectUri, String action, String state, boolean requireSetup) throws Exception {
        Map<String, Object> body = new java.util.HashMap<>();
        body.put("redirect_uri", redirectUri);
        body.put("require_setup", requireSetup);
        if (action != null && !action.isBlank()) body.put("action", action);
        if (state != null && !state.isBlank()) body.put("state", state);
        return request("POST", "/auth/mfa/challenge", body, accessToken);
    }

    public Map<String, Object> exchangeMfaCode(String code) throws Exception {
        return request("POST", "/auth/mfa/exchange", Map.of("code", code), null);
    }

    public Map<String, Object> verifyMfa(String mfaToken, String code) throws Exception {
        return request("POST", "/auth/mfa/verify", Map.of("mfa_token", mfaToken, "code", code), null);
    }

    public Map<String, Object> verifyToken(String token) throws Exception {
        return request("POST", "/auth/verify-token", Map.of("token", token), null);
    }

    public Map<String, Object> getProfile(String accessToken) throws Exception {
        return request("GET", "/user/profile", null, accessToken);
    }
}
