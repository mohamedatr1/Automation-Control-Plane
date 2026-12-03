-- API token lifecycle: mandatory expiry, rotation lineage, legacy transition.
ALTER TABLE api_tokens ADD COLUMN expires_at TEXT;
ALTER TABLE api_tokens ADD COLUMN legacy INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0,1));
ALTER TABLE api_tokens ADD COLUMN rotated_from TEXT;
ALTER TABLE api_tokens ADD COLUMN scopes_json TEXT NOT NULL DEFAULT '[]';

-- Existing tokens cannot remain non-expiring forever. Give them a bounded
-- transition window from their original creation date and mark them legacy so
-- the console and admin endpoints surface them prominently.
UPDATE api_tokens
SET legacy = 1,
    expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+90 days')
WHERE expires_at IS NULL;

CREATE INDEX api_tokens_expiry ON api_tokens (expires_at);
CREATE INDEX api_tokens_user_expiry ON api_tokens (user_id, expires_at);
