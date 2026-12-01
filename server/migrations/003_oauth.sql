-- Apps (like Claude) that registered themselves to connect to the MCP server (OAuth dynamic client registration).
CREATE TABLE oauth_clients (
  client_id           text PRIMARY KEY,
  client_secret_hash  bytea,                -- NULL for public clients that rely on PKCE alone
  client_name         text NOT NULL,
  redirect_uris       text[] NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- Short-lived, single-use authorization codes (only their hash is stored).
CREATE TABLE oauth_codes (
  code_hash       bytea PRIMARY KEY,
  client_id       text NOT NULL REFERENCES oauth_clients ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  redirect_uri    text NOT NULL,
  code_challenge  text NOT NULL,
  expires_at      timestamptz NOT NULL
);

-- Bearer tokens for the API and MCP server: OAuth access/refresh tokens and personal access tokens.
-- Only a SHA-256 hash is stored.
CREATE TABLE api_tokens (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash    bytea NOT NULL UNIQUE,
  user_id       uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  client_id     text REFERENCES oauth_clients ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('access', 'refresh', 'personal')),
  name          text NOT NULL DEFAULT '',
  expires_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  CHECK ((kind = 'personal') = (client_id IS NULL))
);
CREATE INDEX ON api_tokens (user_id);
