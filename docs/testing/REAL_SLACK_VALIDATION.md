# Real Slack validation status

**Status: NOT VERIFIED.**

No dedicated Slack test workspace or authorized incoming-webhook credential was
available in this environment. No message was sent to a real Slack workspace,
and no fake success is claimed.

## What is implemented

- Slack incoming-webhook channel type using the official `hooks.slack.com`
  endpoint in production.
- Credential stored with AES-256-GCM and never returned by the API.
- Operator-initiated test message through the channel.
- Delivery status distinguishes:
  - `accepted` — Slack returned a 2xx. This means Slack accepted the request,
    **not** that a human read it.
  - `failed` — permanent 4xx or retry budget exhausted.
  - `unknown` — timeout/interruption where delivery cannot be confirmed.
- 429 and 5xx responses are retried with bounded backoff; 4xx failures are
  permanent.
- Delivery attempts and response excerpts are recorded (secrets redacted).
- Alert deduplication/cooldowns prevent uncontrolled duplicate alerts for the
  same event/channel.

## What was verified locally

Automated tests use a local HTTP receiver to exercise:

- successful acceptance;
- 5xx retry and eventual success;
- 4xx permanent failure;
- delivery attempt history;
- signed generic-webhook headers (not Slack's own authentication).

These tests do **not** prove a real Slack workspace, Slack's rate limiting, or
Slack-side rendering.

## Required live drill when a credential is available

1. Create a dedicated private Slack workspace/channel; never use a customer
   channel.
2. Create an incoming webhook for that channel.
3. Add it as a `slack_webhook` channel in a test environment.
4. Use **Test channel** and confirm the message arrives.
5. Trigger a real alert rule and confirm the alert payload/links.
6. Revoke the webhook in Slack and confirm the next delivery is recorded as a
   permanent failure (not success).
7. Reconnect with a new webhook and confirm delivery resumes.
8. Exercise a 429/5xx path if Slack returns one; otherwise record it as not
   induced.

## How to unblock this check

Provide a dedicated Slack incoming-webhook URL (not a customer channel) and the
drill above can be run. No Slack credential is currently configured in the
control plane or the process environment.

Until this drill is run, the release must say “Slack-compatible delivery is
tested against a local receiver; real Slack delivery is not verified.”
