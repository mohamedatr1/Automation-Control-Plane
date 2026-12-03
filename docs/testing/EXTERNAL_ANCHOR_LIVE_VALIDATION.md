# External audit anchor — live delivery validation

**Status: independent HTTP delivery VERIFIED; certified WORM storage NOT VERIFIED.**

The anchor adapter was exercised against a separate Node.js receiver process,
not an in-process test server. The receiver verified the HMAC signature, rejected
a bad signature, appended accepted anchors to a JSONL file, and returned an
external reference.

This proves the delivery, signing, retry and acknowledgement path. It does **not**
prove storage-level immutability. The receiver's file is append-only by
application convention, not WORM.

## Setup

- Control plane database: a consistent `VACUUM INTO` copy of the live
  development database.
- Audit chain: 76 existing entries plus one synthetic `drill.anchor` entry.
- Encryption/audit key: the existing development key ring, passed explicitly so
  the copy verified against the original key.
- Receiver: separate `node` process on `127.0.0.1:4400`.
- Receiver checks:
  - `x-acp-anchor-timestamp` is within 300 seconds;
  - `x-acp-anchor-key-id` equals the configured key ID;
  - `x-acp-anchor-signature` equals
    `sha256=HMAC-SHA256(secret, timestamp + "." + raw body)`;
  - accepted payloads are appended to `anchors.jsonl`.
- `AUDIT_ANCHOR_URL`, `AUDIT_ANCHOR_SECRET`, `AUDIT_ANCHOR_KEY_ID=anchor-live`,
  `ALLOW_INSECURE_HTTP=true` and `ALLOW_PRIVATE_NETWORK=true` were set for the
  drill only.

## Results

Initial delivery:

```text
sequence: 12
head_id: 76
head_hash: 45fa404c57957d0e50d8757744c71eee2b59105e528dd4dc9787f7f0b01c4ba5
status: anchored
attempts: 1
external_ref: file-anchor-fadae1f87122eee8
detail: Anchor accepted with HTTP 201
```

The receiver stored the canonical payload and returned the same reference:

```json
{"receivedAt":"2026-12-03T19:22:08.751Z","timestamp":"1796325728","keyId":"anchor-live","ref":"file-anchor-fadae1f87122eee8","payload":{"anchoredAt":"2026-12-03T19:22:08.656Z","headHash":"45fa404c57957d0e50d8757744c71eee2b59105e528dd4dc9787f7f0b01c4ba5","headId":76,"keyId":"dev","organizationId":"default","sequence":12}}
```

Verification after delivery:

```json
{"ok":true,"checked":76,"brokenAtId":null,"reason":null,"gaps":0,"keyed":true,"anchoredHeadId":76,"anchorOk":true,"anchorReason":null}
```

Bad-signature retry:

```text
sequence: 13
head_id: 77
status: failed
attempts: 1
last_error: Anchor sink returned 401: {"error":"invalid signature","fresh":true,"keyId":"anchor-live"}
```

Retry with the correct secret reused the same head and sequence:

```text
sequence: 13
head_id: 77
status: anchored
attempts: 2
external_ref: file-anchor-8a0ebf2a7e93440e
detail: Anchor accepted with HTTP 201
```

Final verification:

```json
{"ok":true,"checked":77,"brokenAtId":null,"reason":null,"gaps":0,"keyed":true,"anchoredHeadId":77,"anchorOk":true,"anchorReason":null}
```

The receiver's accepted-anchor count was 2: one initial head and one retried
head. The rejected signature did not create a stored anchor.

## Why certified WORM was not tested

- No S3 Object Lock, Azure immutable blob, or WORM appliance credential was
  available.
- Docker is not installed on the host.
- The MinIO community server/client downloads now return HTTP 410; MinIO states
  that the open-source projects are archived and no longer served.
- A local file with application-level append-only writes is not WORM: the host
  administrator can rewrite it.

## Required production WORM drill

Use a real immutable sink with a separate write/control boundary:

1. Create a bucket/container with object lock or immutability enabled and a
   retention period (for example S3 Object Lock in governance or compliance
   mode).
2. Give the control plane a write-only credential that cannot delete or shorten
   retention.
3. Configure `AUDIT_ANCHOR_URL` to a receiver that writes each anchor as a new
   immutable object and returns an external reference.
4. Deliver an anchor and verify the object exists with the expected retention.
5. Attempt to overwrite and delete the object with the control-plane credential;
   both must fail.
6. Attempt to shorten or remove retention; it must fail.
7. Roll the database back behind the anchored head and confirm verification
   fails with “Current audit head is behind the anchored head”.
8. Record the provider, bucket, retention mode/period, object key, external
   reference and timestamps in the release evidence.

Until that drill is run, the honest claim is:

> External anchor delivery is verified against an independent HTTP receiver,
> including signature rejection and retry. Storage-level WORM immutability is
> **NOT VERIFIED**.
