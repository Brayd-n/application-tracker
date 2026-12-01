import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { hash, SESSION_COOKIE, userForToken } from './auth.ts';

// OAuth 2.1 authorization server for the MCP endpoint, following the MCP authorization spec:
// protected-resource + authorization-server metadata, dynamic client registration (RFC 7591),
// authorization code + PKCE (S256 only), refresh-token rotation, and token revocation (RFC 7009).
// Users sign in with Google as usual, then approve the app on a consent screen.

const ACCESS_TTL = 3600; // seconds
const REFRESH_DAYS = 60;
const CODE_TTL = 300; // seconds
const MAX_PERSONAL_TOKENS = 10;

const b64url = (b: Buffer) => b.toString('base64url');
export const newToken = (prefix: 'ata' | 'atr' | 'atp') => `${prefix}_${b64url(randomBytes(32))}`;
const s256 = (v: string) => b64url(createHash('sha256').update(v).digest());

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// https everywhere, plus http on loopback for local apps such as Claude Code (RFC 8252).
export function validRedirectUri(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.length > 2000) return false;
  try {
    const u = new URL(raw);
    if (u.hash || u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

async function issueTokens(pool: pg.Pool, userId: string, clientId: string) {
  const access = newToken('ata');
  const refresh = newToken('atr');
  await pool.query(
    `INSERT INTO api_tokens (token_hash, user_id, client_id, kind, expires_at) VALUES
       ($1, $3, $4, 'access', now() + make_interval(secs => ${ACCESS_TTL})),
       ($2, $3, $4, 'refresh', now() + interval '${REFRESH_DAYS} days')`,
    [hash(access), hash(refresh), userId, clientId],
  );
  await pool.query("DELETE FROM api_tokens WHERE user_id = $1 AND kind <> 'personal' AND expires_at < now()", [userId]);
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope: 'tracker' };
}

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Application Tracker</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/legal.css"></head>
<body class="consent"><main>${body}</main></body></html>`;
}

type AuthRequest = { client: { client_id: string; client_name: string }; redirect_uri: string; state?: string; code_challenge: string };

export function oauthRoutes(app: FastifyInstance, pool: pg.Pool, cfg: { origin: string }) {
  const resource = `${cfg.origin}/mcp`;
  const noStore = (reply: FastifyReply) => reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
  const tokenError = (reply: FastifyReply, error: string, description: string, status = 400) =>
    noStore(reply).code(status).send({ error, error_description: description });

  // ── Discovery ──
  const resourceMetadata = async () => ({
    resource,
    authorization_servers: [cfg.origin],
    bearer_methods_supported: ['header'],
    scopes_supported: ['tracker'],
    resource_name: 'Application Tracker',
  });
  app.get('/.well-known/oauth-protected-resource', resourceMetadata);
  app.get('/.well-known/oauth-protected-resource/mcp', resourceMetadata);
  app.get('/.well-known/oauth-authorization-server', async () => ({
    issuer: cfg.origin,
    authorization_endpoint: `${cfg.origin}/oauth/authorize`,
    token_endpoint: `${cfg.origin}/oauth/token`,
    registration_endpoint: `${cfg.origin}/oauth/register`,
    revocation_endpoint: `${cfg.origin}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: ['tracker'],
    service_documentation: 'https://github.com/Brayd-n/application-tracker#connect-claude',
  }));

  // ── Dynamic client registration ──
  app.post('/oauth/register', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5 || !uris.every(validRedirectUri)) {
      return reply.code(400).send({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must be 1-5 https (or loopback http) URLs.' });
    }
    const method = typeof body.token_endpoint_auth_method === 'string' ? body.token_endpoint_auth_method : 'none';
    if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) {
      return reply.code(400).send({ error: 'invalid_client_metadata', error_description: 'Unsupported token_endpoint_auth_method.' });
    }
    const name = (typeof body.client_name === 'string' && body.client_name.trim().slice(0, 100)) || 'Unnamed app';
    const clientId = `atc_${b64url(randomBytes(16))}`;
    const secret = method === 'none' ? null : b64url(randomBytes(32));
    await pool.query('INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris) VALUES ($1, $2, $3, $4)', [
      clientId,
      secret ? hash(secret) : null,
      name,
      uris,
    ]);
    return noStore(reply).code(201).send({
      client_id: clientId,
      ...(secret && { client_secret: secret, client_secret_expires_at: 0 }),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name,
      redirect_uris: uris,
      token_endpoint_auth_method: method,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  });

  // Checks an authorization request. Problems with the client or redirect URI are shown on our own page
  // (never redirected to an unverified URI); other problems are sent back to the app.
  async function check(q: Record<string, string | undefined>): Promise<{ ok: AuthRequest } | { page: string } | { redirect: string }> {
    const { rows } = await pool.query('SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = $1', [q.client_id ?? '']);
    const client = rows[0];
    if (!client) return { page: 'This app is not registered. Try connecting again from the app.' };
    if (!q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri)) return { page: "The app's return address doesn't match its registration." };
    const back = (error: string) => {
      const u = new URL(q.redirect_uri!);
      u.searchParams.set('error', error);
      if (q.state) u.searchParams.set('state', q.state);
      u.searchParams.set('iss', cfg.origin);
      return { redirect: u.toString() };
    };
    if (q.response_type !== 'code') return back('unsupported_response_type');
    if (!q.code_challenge || q.code_challenge_method !== 'S256' || !/^[\w-]{43,128}$/.test(q.code_challenge)) return back('invalid_request');
    if (q.resource && q.resource.replace(/\/$/, '') !== resource && q.resource.replace(/\/$/, '') !== cfg.origin) return back('invalid_target');
    return { ok: { client, redirect_uri: q.redirect_uri, state: q.state, code_challenge: q.code_challenge } };
  }

  const consentCsp = (redirectUri: string) =>
    `default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self' ${new URL(redirectUri).origin}; frame-ancestors 'none'; base-uri 'none'`;
  const authLimit = { rateLimit: { max: 30, timeWindow: '1 minute' } };

  app.get('/oauth/authorize', { config: authLimit }, async (req: FastifyRequest, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const result = await check(q);
    if ('page' in result) return reply.code(400).type('text/html').send(page("Can't connect", `<h1>Can't connect</h1><p>${esc(result.page)}</p>`));
    if ('redirect' in result) return reply.redirect(result.redirect);
    const user = await userForToken(pool, req.cookies[SESSION_COOKIE]);
    if (!user) return reply.redirect(`/auth/google?next=${encodeURIComponent(req.url)}`);

    const { client, redirect_uri, state, code_challenge } = result.ok;
    const hidden = { client_id: client.client_id, redirect_uri, state: state ?? '', code_challenge, code_challenge_method: 'S256', response_type: 'code', resource: q.resource ?? '' };
    return reply
      .type('text/html')
      .header('Content-Security-Policy', consentCsp(redirect_uri))
      .header('Cache-Control', 'no-store')
      .send(
        page(
          'Connect an app',
          `<img class="consent-logo" src="/favicon.svg" alt="" width="48" height="48">
<h1>Allow <strong>${esc(client.client_name)}</strong> to access your Application Tracker?</h1>
<p class="who">Signed in as ${esc(user.email)}</p>
<ul class="scopes"><li>View your applications and interviews</li><li>Add and update applications and interviews</li></ul>
<p class="fine">You'll return to <strong>${esc(new URL(redirect_uri).host)}</strong>. Disconnect it anytime in Settings.</p>
<form method="post" action="/oauth/authorize">
${Object.entries(hidden).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join('\n')}
<div class="buttons"><button name="decision" value="deny">Cancel</button><button name="decision" value="allow" class="primary">Allow</button></div>
</form>`,
        ),
      );
  });

  // The consent form posts here (same-origin; the global Origin check applies).
  app.post('/oauth/authorize', { config: authLimit }, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const result = await check(body);
    if ('page' in result) return reply.code(400).type('text/html').send(page("Can't connect", `<h1>Can't connect</h1><p>${esc(result.page)}</p>`));
    if ('redirect' in result) return reply.redirect(result.redirect, 303);
    const user = await userForToken(pool, req.cookies[SESSION_COOKIE]);
    if (!user) return reply.code(401).type('text/html').send(page('Signed out', '<h1>Please sign in again</h1>'));

    const { client, redirect_uri, state, code_challenge } = result.ok;
    const u = new URL(redirect_uri);
    if (body.decision === 'allow') {
      const code = b64url(randomBytes(32));
      await pool.query(
        `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => ${CODE_TTL}))`,
        [hash(code), client.client_id, user.id, redirect_uri, code_challenge],
      );
      u.searchParams.set('code', code);
    } else {
      u.searchParams.set('error', 'access_denied');
    }
    if (state) u.searchParams.set('state', state);
    u.searchParams.set('iss', cfg.origin);
    return reply.header('Content-Security-Policy', consentCsp(redirect_uri)).redirect(u.toString(), 303);
  });

  // Authenticates the client at the token/revoke endpoints. Public clients (no secret) rely on PKCE.
  async function clientFor(req: FastifyRequest, body: Record<string, string | undefined>) {
    let id = body.client_id;
    let secret = body.client_secret;
    const basic = /^Basic\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (basic) [id, secret] = Buffer.from(basic, 'base64').toString().split(':').map(decodeURIComponent);
    const { rows } = await pool.query('SELECT client_id, client_secret_hash FROM oauth_clients WHERE client_id = $1', [id ?? '']);
    const client = rows[0];
    if (!client) return null;
    if (client.client_secret_hash && (!secret || !hash(secret).equals(client.client_secret_hash))) return null;
    return client.client_id as string;
  }

  app.post('/oauth/token', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const clientId = await clientFor(req, body);
    if (!clientId) return tokenError(reply, 'invalid_client', 'Unknown client or wrong secret.', 401);

    if (body.grant_type === 'authorization_code') {
      // Deleting the row is what makes a code single-use, even under concurrent requests.
      const { rows } = await pool.query('DELETE FROM oauth_codes WHERE code_hash = $1 RETURNING *', [hash(body.code ?? '')]);
      const code = rows[0];
      if (!code || code.expires_at < new Date() || code.client_id !== clientId || code.redirect_uri !== body.redirect_uri) {
        return tokenError(reply, 'invalid_grant', 'The code is invalid, expired, or was already used.');
      }
      if (!body.code_verifier || s256(body.code_verifier) !== code.code_challenge) return tokenError(reply, 'invalid_grant', 'PKCE verification failed.');
      return noStore(reply).send(await issueTokens(pool, code.user_id, clientId));
    }

    if (body.grant_type === 'refresh_token') {
      // Refresh tokens rotate: each one works once and is replaced by a new pair.
      const { rows } = await pool.query(
        "DELETE FROM api_tokens WHERE token_hash = $1 AND kind = 'refresh' AND expires_at > now() RETURNING user_id, client_id",
        [hash(body.refresh_token ?? '')],
      );
      if (!rows[0] || rows[0].client_id !== clientId) return tokenError(reply, 'invalid_grant', 'The refresh token is invalid or expired.');
      return noStore(reply).send(await issueTokens(pool, rows[0].user_id, clientId));
    }

    return tokenError(reply, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
  });

  app.post('/oauth/revoke', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const clientId = await clientFor(req, body);
    if (!clientId) return tokenError(reply, 'invalid_client', 'Unknown client or wrong secret.', 401);
    await pool.query('DELETE FROM api_tokens WHERE token_hash = $1 AND client_id = $2', [hash(body.token ?? ''), clientId]);
    return noStore(reply).send({}); // RFC 7009: same answer whether or not the token existed
  });
}

// Settings page: personal access tokens and connected apps. Browser session only (see BROWSER_ONLY in auth.ts).
export function tokenApiRoutes(api: FastifyInstance, pool: pg.Pool) {
  api.get('/tokens', async (req) => {
    const personal = await pool.query(
      "SELECT id, name, created_at, last_used_at FROM api_tokens WHERE user_id = $1 AND kind = 'personal' ORDER BY created_at DESC",
      [req.user.id],
    );
    const connections = await pool.query(
      `SELECT c.client_id, c.client_name, min(t.created_at) AS connected_at, max(t.last_used_at) AS last_used_at
       FROM api_tokens t JOIN oauth_clients c ON c.client_id = t.client_id
       WHERE t.user_id = $1 GROUP BY c.client_id, c.client_name ORDER BY connected_at DESC`,
      [req.user.id],
    );
    return { personal: personal.rows, connections: connections.rows };
  });

  api.post(
    '/tokens',
    { schema: { body: { type: 'object', additionalProperties: false, properties: { name: { type: 'string', maxLength: 100 } } } } },
    async (req, reply) => {
      const { rows } = await pool.query("SELECT count(*)::int AS n FROM api_tokens WHERE user_id = $1 AND kind = 'personal'", [req.user.id]);
      if (rows[0].n >= MAX_PERSONAL_TOKENS) return reply.code(400).send({ error: `You can have at most ${MAX_PERSONAL_TOKENS} tokens. Revoke one first.` });
      const token = newToken('atp');
      const name = ((req.body as { name?: string })?.name ?? '').trim() || 'Personal token';
      const r = await pool.query("INSERT INTO api_tokens (token_hash, user_id, kind, name) VALUES ($1, $2, 'personal', $3) RETURNING id", [hash(token), req.user.id, name]);
      return reply.code(201).send({ id: r.rows[0].id, name, token }); // shown once; only the hash is kept
    },
  );

  api.delete('/tokens/:id', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } }, required: ['id'] } } }, async (req, reply) => {
    const { rowCount } = await pool.query("DELETE FROM api_tokens WHERE id = $1 AND user_id = $2 AND kind = 'personal'", [(req.params as { id: string }).id, req.user.id]);
    return rowCount ? { ok: true } : reply.code(404).send({ error: 'Not found.' });
  });

  api.delete('/connections/:clientId', async (req, reply) => {
    const { rowCount } = await pool.query('DELETE FROM api_tokens WHERE client_id = $1 AND user_id = $2', [(req.params as { clientId: string }).clientId, req.user.id]);
    await pool.query('DELETE FROM oauth_codes WHERE client_id = $1 AND user_id = $2', [(req.params as { clientId: string }).clientId, req.user.id]);
    return rowCount ? { ok: true } : reply.code(404).send({ error: 'Not found.' });
  });
}
