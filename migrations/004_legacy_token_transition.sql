-- Legacy tokens must get a transition window from the upgrade, not from their
-- original creation date (which could already be more than 90 days old).
UPDATE api_tokens
SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+90 days')
WHERE legacy = 1
  AND (
    expires_at IS NULL
    OR expires_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+90 days')
  );
