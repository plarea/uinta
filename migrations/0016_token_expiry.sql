-- Token expiry (issue #45). Nullable: NULL means the token never
-- expires (every token minted before this migration, and tokens minted
-- without an expiry). authenticate() (core/auth.js) and the OAuth
-- provider's resolveExternalToken (oauth.js) refuse a token whose
-- expires_at is at or before the current time. Magic-link tokens get a
-- default expiry at issuance; POST /api/v1/tokens accepts an optional
-- one. Only the expiry column is added here; existing rows are left
-- untouched.

ALTER TABLE core_api_tokens ADD COLUMN expires_at TEXT;
