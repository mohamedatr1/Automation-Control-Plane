# Security model

## Assets

- Provider API keys and notification webhook URLs (secrets).
- User credentials, sessions and API tokens.
- Workflow metadata, execution error text and optional execution payloads (potentially customer data).
- Incident evidence, approval decisions and audit history.
- The availability and integrity of operational controls.

## Trust boundaries

| Boundary | Untrusted input | Controls |
| --- | --- | --- |
| Browser → API | Every field, cookie, header, URL param | Zod validation, CSRF, origin check, rate limits, body size limit, authz in services. |
| API → n8n | Provider responses, error text, pagination cursors, IDs | Response schema validation, size caps, URL policy, timeout, no redirects, redaction/truncation before storage/rendering. |
| API → webhook | Receiver responses, redirects, DNS | HTTPS requirement (unless dev), DNS/IP policy, no redirects, HMAC signatures, response caps, delivery state truthfulness. |
| Operator → audit | Administrative actions | Append-only DB triggers, hash chain, verification command/API. |
| Database file → operator | At-rest credentials | AES-256-GCM envelope encryption, key separate from DB. |

## Authentication

- Passwords are hashed with **scrypt** (N=16384, r=8, p=1, 64-byte key, random salt) using `node:crypto`. Password policy: at least 12 characters, rejects common passwords and the email local part.
- Sessions use a random 32-byte token; only its SHA-256 hash is stored. Cookie: `HttpOnly`, `SameSite=Strict`, `Secure` in production, path `/`, configurable TTL.
- Session CSRF token is random per session and must be sent in `x-csrf-token` for cookie-authenticated mutations. Origin is checked when present.
- Login is rate-limited by IP and account, with a DB-backed lockout after repeated failures. Failed and successful logins are audited.
- API tokens are random, hashed at rest, revocable, and optionally read-only. Bearer auth is exempt from CSRF but read-only tokens cannot mutate.
- Setup is closed once any user exists. In production `SETUP_TOKEN` is mandatory; without it setup is refused.

## Authorization

- Roles per environment: viewer < operator < approver < manager. Global admins bypass.
- Team owners are implicit managers; team members implicit viewers; explicit environment grants override.
- Authorization is checked in the service layer for reads and writes, not only in routes or UI.
- Requesters cannot approve their own actions unless policy explicitly allows it. The policy's approver role is checked again at decision time.
- Read-only API tokens are blocked at the HTTP boundary before any service call.

## Injection and XSS

- All SQL uses prepared statements with bound parameters. Dynamic `IN` lists are generated from fixed counts, never interpolated values.
- LIKE searches escape `%`, `_` and `\` and use an explicit `ESCAPE` clause.
- The React console renders provider text as text, never `dangerouslySetInnerHTML`. Slack payloads escape `&`, `<`, `>`.
- Content-Security-Policy: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`. Styles need inline because React style props are used; no inline scripts are allowed. Fonts are bundled locally and may be emitted as data URIs by the build.
- Security headers include nosniff, frame denial, referrer policy, permissions policy and HSTS when cookies are secure.

## SSRF and outbound requests

Provider and webhook URLs are user-supplied. Controls:

1. Only `http`/`https`; no embedded credentials.
2. `ALLOW_INSECURE_HTTP` must be explicitly enabled (development only; production refuses).
3. Private/loopback/link-local/reserved IPv4 and IPv6 destinations are blocked unless `ALLOW_PRIVATE_NETWORK=true` (documented exception for internal n8n).
4. DNS validation happens at connection time and at request time. The undici agent uses a custom `lookup` that validates the address actually connected to, closing the resolve-then-connect DNS-rebinding gap.
5. Redirects are not followed; a 3xx is a failure.
6. Per-request timeouts, response-size caps and a client-side minimum request interval.
7. Optional `EGRESS_ALLOWLIST` restricts hosts.
8. Self-signed TLS is per-connection and off by default.

Residual risk: if `ALLOW_PRIVATE_NETWORK=true`, a manager can point a connection at an internal HTTP service. Manage connection creation as a privileged capability; use the allowlist and network segmentation.

## Secrets

- Provider API keys and webhook URLs are encrypted with AES-256-GCM. The envelope carries a key ID, IV, auth tag and ciphertext; AAD binds the version and key ID.
- Credentials are never returned by the API. Audit metadata includes names and URLs (URLs are redacted in notification channel updates) but never API keys or webhook URLs in plaintext. Logs redact authorization/cookie headers and common secret patterns.
- The encryption key must live outside the database and backups. A backup without the key cannot decrypt credentials.
- Key rotation: old keys can remain configured via `APP_ENCRYPTION_KEYS`; new writes use `APP_ENCRYPTION_KEY_ID`. There is no automated re-wrap UI in v1 — re-saving a credential re-encrypts it with the active key. Treat this as an operational procedure, not a one-click rotation.

## Audit integrity

- `audit_log` and `incident_events` have `BEFORE UPDATE` and `BEFORE DELETE` triggers that abort.
- Each audit row stores `prev_hash` and `hash = SHA-256(prev_hash + canonical JSON(payload))`.
- `npm run verify:audit` and `POST /api/v1/audit/verify` recompute the chain. Verification writes its own audit entry.
- A privileged actor with raw DB access can drop triggers, recompute the unkeyed SHA-256 chain, and tamper without detection. The chain detects naive edits/deletions, not a capable DB writer. It cannot detect truncation of the tail from hashes alone. Export the head hash and count to external storage if that threat matters; a keyed HMAC/anchor is the planned hardening.

## Notification webhook security

- Generic webhooks support an HMAC-SHA256 signature: `X-ACP-Signature: sha256=<hex>` over the exact JSON body. The secret is encrypted at rest. The signature has no timestamp/nonce, so a captured delivery can be replayed; restrict receiver exposure and add timestamp verification if needed.
- Slack incoming webhook URLs are themselves secrets; they are encrypted and never shown after creation.
- Delivery distinguishes accepted, delivered, failed and unknown. A timeout is not treated as failure or success.
- Retries are bounded; permanent 4xx responses fail immediately.

## Logging and data handling

- Structured JSON logs redact authorization, cookies, API key headers, passwords and common secret patterns.
- Provider errors and execution data are sanitized, redacted for token patterns, truncated and stored as untrusted text.
- Execution payload storage is off by default. When enabled, payloads are redacted recursively and byte-truncated. Error detail follows the n8n instance's redaction policy; `N8N_REVEAL_EXECUTION_DATA=true` is an explicit opt-in requiring `execution:reveal` and should be used only when policy permits.
- Audit metadata is deep-redacted by key name (password, secret, token, api key, authorization, cookie, credential, webhook URL, DSN).

## Rate limiting and abuse

- Login: per-IP and per-account fixed windows plus DB-backed lockout.
- Setup: bounded attempts.
- Authenticated mutations: per-user fixed window.
- Provider calls: client-side spacing and `429` handling.
- Limitation: in-process only. A multi-process deployment must move limits to shared storage or the edge.

## Deployment hardening checklist

- [ ] `NODE_ENV=production`, `COOKIE_SECURE=true`, HTTPS origin.
- [ ] Unique `APP_ENCRYPTION_KEY` in a secret manager; backups stored separately.
- [ ] `SETUP_TOKEN` set for first boot; removed/rotated afterwards.
- [ ] `ALLOW_INSECURE_HTTP=false`.
- [ ] `ALLOW_PRIVATE_NETWORK` only if required for internal n8n; document it.
- [ ] Reverse proxy trusts only your proxy; set `TRUST_PROXY` accordingly.
- [ ] Service runs as a non-root user; data directory permissions restricted.
- [ ] Backups scheduled and restore tested.
- [ ] Monitoring on `/api/health`, dead-letter jobs, sync failures and disk.
- [ ] Least-privilege environment roles; approval policy reviewed.
- [ ] Provider API keys scoped to required operations; rotate on staff changes.

## Reporting a vulnerability

Do not open a public issue. Use the repository's private security advisory feature. Include reproduction steps, affected version, impact and any suggested remediation. See [SECURITY.md](../SECURITY.md).

## Known security limitations

- No MFA, SSO, SCIM or password-reset email flow in v1. Administrators reset passwords out of band; users can change their own password.
- No per-environment API token scoping beyond the user's roles and global read-only flag.
- In-process rate limiting and login lockout counters.
- No automated encryption key re-wrap.
- Provider execution payloads may contain sensitive data even after redaction if a secret appears in an unstructured field; keep payload storage off unless required.
- Audit chain detects modification/deletion of entries but not tail truncation without an external anchor.
