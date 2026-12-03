# Reverse proxy and TLS deployment drill

**Scope:** local controlled deployment. This is not a public hosted production
deployment.

## Topology

```
curl / browser
  -> HTTPS 127.0.0.1:4443 (Node validation proxy, self-signed cert)
  -> HTTP  127.0.0.1:4301 (production bundle, Secure cookies, trustProxy=1 hop)
  -> SQLite (dedicated drill database)
```

The validation proxy is `scripts/deploy/https-proxy.mjs`. It is deliberately
minimal and is **not** a production proxy. Use Caddy, nginx or another hardened
proxy for a real deployment.

## Configuration used

```powershell
$env:NODE_ENV='production'
$env:PORT='4301'
$env:HOST='127.0.0.1'
$env:APP_ORIGIN='https://localhost:4443'
$env:COOKIE_SECURE='true'
$env:TRUST_PROXY='true'
$env:TRUST_PROXY_HOPS='1'
$env:APP_ENCRYPTION_KEY='<32-byte base64>'
$env:AUDIT_HMAC_KEY='<32-byte base64>'
$env:SETUP_TOKEN='<one-time token>'
$env:MIGRATE_ON_START='true'
$env:WORKER_ENABLED='false'
$env:ALLOW_INSECURE_HTTP='false'
$env:ALLOW_PRIVATE_NETWORK='false'
node dist/server/index.js
```

Certificate generation (Windows validation only):

```powershell
$cert = New-SelfSignedCertificate -DnsName 'localhost','127.0.0.1' `
  -CertStoreLocation Cert:\CurrentUser\My -KeyExportPolicy Exportable
$pwd = ConvertTo-SecureString -String '<pfx-password>' -Force -AsPlainText
Export-PfxCertificate -Cert $cert -FilePath localhost.pfx -Password $pwd
```

The proxy overwrites `x-forwarded-for`, `x-forwarded-proto` and
`x-forwarded-host`; it never appends a client-supplied value.

## Observed results

| Check | Result |
| --- | --- |
| `GET https://localhost:4443/api/health` | 200 `application/json` |
| `GET https://localhost:4443/` | 200 `text/html` |
| `POST /api/setup` with token | 201 |
| Session cookie | `HttpOnly; Secure; SameSite=Strict; Path=/` |
| `Strict-Transport-Security` | present |
| `Content-Security-Policy` | present |
| `Cache-Control` on `/api/*` | `no-store` |
| `GET /api/auth/me` with cookie | 200 |
| CSRF/origin path | existing automated API tests; no weakening |

The self-signed certificate is only for local validation; curl needs `-k`.
HSTS with a self-signed cert should not be used in a real browser profile.

## Production guidance

- Terminate TLS at a hardened reverse proxy and forward only to loopback.
- Set `TRUST_PROXY=true` **only** behind a trusted proxy that overwrites
  forwarding headers. Set `TRUST_PROXY_HOPS` to the exact number of trusted
  proxies; never trust arbitrary client-supplied `X-Forwarded-For`.
- `COOKIE_SECURE=true` and an `https://` `APP_ORIGIN` are mandatory in
  production.
- Keep `ALLOW_PRIVATE_NETWORK=true` only when connecting to trusted internal
  n8n instances; treat connection creation as privileged.
- Run one process per SQLite database (see deployment guide).
- Back up the database and the encryption/audit keys separately.

## Not verified

- Public DNS, a real CA certificate, a hosted server, or external clients.
- Proxy-specific request-smuggling or HTTP/2 edge cases.
- systemd/Windows service supervision under sustained load.
