# Security policy

## Supported versions

Security fixes are provided for the current `1.x` release line. This is a self-hosted project; operators are responsible for applying updates.

## Reporting a vulnerability

Please use GitHub's **private security advisory** feature for this repository. Do not disclose the issue publicly before a fix is available.

Include:

- affected version/commit;
- deployment shape (single process, reverse proxy, `ALLOW_PRIVATE_NETWORK`, etc.);
- reproduction steps and prerequisites;
- impact (confidentiality, integrity, availability);
- any suggested remediation.

We aim to acknowledge reports within 5 business days. This is a community-maintained project without a paid security team; timelines are best effort and will be stated in the advisory.

## Scope

In scope:

- authentication/session/CSRF flaws;
- authorization bypass across environments or approval separation;
- credential exposure in API, logs, audit or backups;
- SSRF/egress policy bypass;
- SQL injection, XSS, unsafe deserialization;
- audit/incident-history tampering through the application;
- notification signature or delivery-state misrepresentation.

Out of scope:

- misconfiguration explicitly warned against (e.g. exposing the service without TLS, `ALLOW_PRIVATE_NETWORK=true` as a blanket allowance, sharing `APP_ENCRYPTION_KEY` with backups);
- denial of service from an authenticated administrator with database access;
- vulnerabilities in n8n, Slack, the browser or the host OS;
- findings that require modifying the database file directly (documented as detectable by audit verification, not preventable).

## Safe harbor

We will not pursue legal action for good-faith research that respects privacy, avoids destructive testing, does not access other users' data, and is reported privately with reasonable time to remediate.

## Operator responsibilities

- Keep `APP_ENCRYPTION_KEY` separate from backups.
- Use HTTPS, secure cookies and a trusted proxy configuration.
- Keep `SETUP_TOKEN` set during bootstrapping and rotate/remove it after.
- Grant manager/approver roles deliberately.
- Review the security limitations in [docs/security.md](docs/security.md).
