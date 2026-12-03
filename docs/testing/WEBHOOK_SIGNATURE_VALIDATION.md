# Webhook signature and replay validation

## Protocol

Generic webhooks use a versioned HMAC-SHA256 signature over an unambiguous,
newline-separated message:

```
v1
<unix timestamp seconds>
<nonce, 32 lowercase hex characters>
<HTTP method, uppercase>
<request path including query string>
<event id>
<sha256 hex of the exact raw body bytes>
```

Headers:

| Header | Meaning |
| --- | --- |
| `x-acp-signature` | `v1=sha256=<hex>` |
| `x-acp-timestamp` | Unix seconds |
| `x-acp-nonce` | 128-bit random nonce, hex |
| `x-acp-event-id` | Stable alert event ID; reused across retries |
| `x-acp-key-id` | Signing key identifier (default `v1`) |
| `x-acp-event` | `alert` for alert deliveries |

A new nonce and timestamp are generated for every delivery attempt. The event
ID remains stable so a receiver can deduplicate retries.

## Receiver requirements

1. Read the exact raw body bytes before JSON parsing.
2. Verify HMAC with the key selected by `x-acp-key-id`.
3. Use constant-time comparison.
4. Reject timestamps outside a configured clock-skew window (default 300s).
5. Persist nonces for at least the skew window and reject duplicates.
6. Persist event IDs if duplicate suppression must survive receiver restart.
7. Return a 2xx only when the message was accepted for processing.

A reproducible example is [examples/webhook-receiver.mjs](../examples/webhook-receiver.mjs).
It verifies signature, timestamp, nonce and event ID, and documents that its
in-memory state does **not** provide replay protection across restarts.

## What was verified

Automated tests (`tests/unit/webhook-signature.test.ts`):

- valid signature accepted;
- modified body rejected;
- wrong signing key rejected;
- unknown key identifier rejected;
- stale and future timestamps rejected;
- malformed signature/nonce rejected;
- replayed nonce rejected;
- key rotation by key ID works.

Notification integration (`tests/integration/alerts.test.ts`):

- signed delivery emits versioned signature, timestamp, nonce and key ID;
- a 5xx retry keeps the same event ID and uses a different nonce;
- a 4xx is permanent and a 5xx is retried;
- delivery state and attempt history remain honest.

## Not verified

- A real third-party receiver implementation.
- Persistence of nonces/event IDs across receiver restarts in a production
  deployment. The example explicitly does not claim that.
- Slack incoming webhooks do **not** use this generic signature scheme; Slack's
  own endpoint authentication is used. See [REAL_SLACK_VALIDATION.md](REAL_SLACK_VALIDATION.md).

## Key rotation

Add a new key ID at the receiver, then update the channel with the new signing
secret and `signingSecretId`. Keep the old key at the receiver until all
in-flight retries have expired. The signature header always includes the key ID.
