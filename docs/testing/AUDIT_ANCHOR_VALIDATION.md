# Audit integrity and external anchoring validation

## Local keyed integrity

- Audit entries are HMAC-SHA256 over `prev_hash + "." + canonical JSON(payload)`.
- The HMAC key lives outside SQLite. A dedicated `AUDIT_HMAC_KEY` or
  `AUDIT_HMAC_KEYS` is preferred; otherwise a domain-separated audit key is
  derived from the configured encryption key ring.
- Each HMAC row records `hash_version = hmac-sha256:v1` and a `key_id`.
- Legacy SHA-256 rows remain verifiable so existing databases do not need their
  history rewritten.
- Key rotation is supported by retaining old keys for verification and changing
  the active key ID.
- Verification fails if a row's key ID cannot be resolved.

Verified by `tests/integration/audit.test.ts`:

- valid keyed chain;
- rotation with old/new keys;
- missing key detection;
- modified entry detection;
- deleted-entry chain break;
- tail truncation against an anchored head;
- metadata redaction.

## External anchor adapter

Anchor table fields:

- organization ID;
- monotonically increasing sequence;
- head audit ID and head hash;
- audit key ID;
- canonical payload;
- status: `pending`, `anchored`, `failed`;
- attempts, external reference, last error, created/anchored timestamps.

The worker enqueues `audit.anchor` every five minutes. A pending/failed anchor
for the same head is retried instead of creating a duplicate head. Delivery is
signed with `AUDIT_ANCHOR_SECRET` and includes `AUDIT_ANCHOR_KEY_ID` and a
timestamp.

Verified by `tests/integration/audit-anchor.test.ts` against a **local** HTTP
sink:

- signature is HMAC-SHA256 over `timestamp.body`;
- organization, sequence, head ID and head hash are delivered;
- 2xx acknowledgement and external reference are persisted;
- an already anchored head is not duplicated;
- a failed delivery is recorded and retried with the same head;
- no sink configured leaves the anchor pending and reports `configured: false`.

## Independent receiver: VERIFIED; certified WORM: NOT VERIFIED

A separate Node.js receiver process was used to verify delivery outside the test
process. It validated the timestamp, key ID and HMAC, rejected a deliberately
wrong signature with HTTP 401, and accepted the retried anchor with HTTP 201.
The anchor rows recorded `failed` then `anchored` with attempts 1 then 2, and the
final chain verified with `anchoredHeadId` equal to the current head. Full
evidence: [EXTERNAL_ANCHOR_LIVE_VALIDATION.md](EXTERNAL_ANCHOR_LIVE_VALIDATION.md).

No certified WORM store was available: no object-lock/immutable-blob credential,
Docker is not installed, and the MinIO community downloads now return HTTP 410.
The receiver's JSONL file is append-only by application convention, not
storage-level immutability. A production WORM drill must prove that overwrite,
delete and retention shortening all fail with the control-plane credential.

Do not claim resistance to a privileged host attacker while the signing key and
all evidence remain controlled by that host. The honest claim is:

> Keyed local audit integrity detects ordinary edits/deletions and keyed-chain
> mismatches. External anchor delivery is verified against an independent HTTP
> receiver, including signature rejection and retry. Storage-level WORM
> immutability is not verified. Tail rollback is detected against the latest
> anchored head recorded in the database.

## Recovery checks

- After backup/restore, the audit chain is re-verified with the configured key
  ring; a missing/changed key fails verification rather than silently passing.
- After restart, the worker re-anchors only if the head changed.
- If an anchor delivery fails, the audit chain remains locally valid and the
  anchor is marked failed with retry history.
- If the database is rolled back behind an anchored head, verification fails
  with “Current audit head is behind the anchored head”.
