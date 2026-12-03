import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createHarness, addUser, type TestHarness } from '../helpers/harness';
import { buildServer } from '../../src/server/api/server';

let h: TestHarness;
let app: FastifyInstance;

const PASSWORD = 'Correct-Horse-Battery-9';

function cookieFrom(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') throw new Error('no set-cookie');
  return value.split(';')[0]!;
}

async function login(email: string): Promise<{ cookie: string; csrf: string; body: unknown }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: PASSWORD },
  });
  if (response.statusCode !== 200) throw new Error(`login failed: ${response.statusCode} ${response.body}`);
  const body = response.json() as { csrfToken: string };
  return { cookie: cookieFrom(response), csrf: body.csrfToken, body };
}

beforeEach(async () => {
  h = createHarness();
  app = await buildServer(h.ctx);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  h.cleanup();
});

describe('authentication and server-enforced authorization', () => {
  it('serves health and reports that setup is complete', async () => {
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ status: 'ok', setupRequired: false });
    const setup = await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: { name: 'X', email: 'x@example.com', password: PASSWORD, teamName: 'X' },
    });
    expect(setup.statusCode).toBe(409);
  });

  it('creates a session and exposes the CSRF token', async () => {
    const session = await login(h.admin.email);
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: session.cookie },
    });
    expect(me.statusCode).toBe(200);
    const body = me.json() as { user: { email: string }; csrfToken: string; environments: unknown[] };
    expect(body.user.email).toBe(h.admin.email);
    expect(body.csrfToken).toBe(session.csrf);
    expect(body.environments).toHaveLength(1);
  });

  it('rejects cookie-authenticated mutations without CSRF', async () => {
    const session = await login(h.admin.email);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/environments',
      headers: { cookie: session.cookie },
      payload: { teamId: h.team.id, name: 'No CSRF' },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toMatch(/CSRF/i);
  });

  it('accepts a CSRF-protected admin mutation and records it', async () => {
    const session = await login(h.admin.email);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/environments',
      headers: { cookie: session.cookie, 'x-csrf-token': session.csrf },
      payload: { teamId: h.team.id, name: 'Second Environment' },
    });
    expect(response.statusCode).toBe(201);
    const audit = h.ctx.db
      .prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'environment.created'")
      .get() as { c: number };
    expect(audit.c).toBe(1);
  });

  it('denies a viewer at the API boundary even with a valid session', async () => {
    const viewer = addUser(h.ctx, 'viewer');
    const session = await login(viewer.user.email);
    const read = await app.inject({
      method: 'GET',
      url: '/api/v1/environments',
      headers: { cookie: session.cookie },
    });
    expect(read.statusCode).toBe(200);
    const write = await app.inject({
      method: 'POST',
      url: '/api/v1/environments',
      headers: { cookie: session.cookie, 'x-csrf-token': session.csrf },
      payload: { teamId: h.team.id, name: 'Viewer Attempt' },
    });
    expect(write.statusCode).toBe(403);
  });

  it('does not leak another team environment to an unrelated user', async () => {
    const outsiderId = `usr-${Math.random().toString(36).slice(2)}`;
    const now = new Date().toISOString();
    h.ctx.db
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, is_admin, is_active, created_at, updated_at)
         VALUES (?, ?, 'Outsider', ?, 0, 1, ?, ?)`,
      )
      .run(outsiderId, 'outsider@example.com', h.admin.password_hash, now, now);
    const session = await login('outsider@example.com');
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/environments/${h.environment.id}`,
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(404);
  });

  it('supports read-only API tokens and blocks mutation', async () => {
    const session = await login(h.admin.email);
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/tokens',
      headers: { cookie: session.cookie, 'x-csrf-token': session.csrf },
      payload: { name: 'CI read', readOnly: true },
    });
    expect(created.statusCode).toBe(201);
    const token = created.json() as { plaintext: string; readOnly: boolean };
    expect(token.readOnly).toBe(true);

    const read = await app.inject({
      method: 'GET',
      url: '/api/v1/workflows',
      headers: { authorization: `Bearer ${token.plaintext}` },
    });
    expect(read.statusCode).toBe(200);

    const write = await app.inject({
      method: 'POST',
      url: '/api/v1/environments',
      headers: { authorization: `Bearer ${token.plaintext}` },
      payload: { teamId: h.team.id, name: 'Token Attempt' },
    });
    expect(write.statusCode).toBe(403);
    expect(write.json().error.message).toMatch(/read-only/i);

    const invalid = await app.inject({
      method: 'GET',
      url: '/api/v1/workflows',
      headers: { authorization: 'Bearer invalid-token' },
    });
    expect(invalid.statusCode).toBe(401);
  });

  it('locks an account after repeated failed passwords', async () => {
    const victim = addUser(h.ctx, 'viewer');
    let lastStatus = 0;
    for (let i = 0; i < 9; i += 1) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: victim.user.email, password: 'wrong-password-here' },
      });
      lastStatus = response.statusCode;
      if (i < 8) expect(response.statusCode).toBe(401);
    }
    expect(lastStatus).toBe(401);
    const row = h.ctx.db
      .prepare('SELECT failed_login_count, locked_until FROM users WHERE id = ?')
      .get(victim.user.id) as { failed_login_count: number; locked_until: string | null };
    expect(row.failed_login_count).toBeGreaterThanOrEqual(8);
    expect(row.locked_until).not.toBeNull();
  });

  it('treats archived environments as inaccessible by direct id', async () => {
    const session = await login(h.admin.email);
    h.ctx.db
      .prepare('UPDATE environments SET archived_at = ? WHERE id = ?')
      .run(new Date().toISOString(), h.environment.id);
    const environment = await app.inject({
      method: 'GET',
      url: `/api/v1/environments/${h.environment.id}`,
      headers: { cookie: session.cookie },
    });
    expect(environment.statusCode).toBe(404);
    const connections = await app.inject({
      method: 'GET',
      url: `/api/v1/environments/${h.environment.id}/connections`,
      headers: { cookie: session.cookie },
    });
    expect(connections.statusCode).toBe(404);
  });

  it('requires an administrator for system status and audit verification', async () => {
    const viewer = addUser(h.ctx, 'manager');
    const session = await login(viewer.user.email);
    const status = await app.inject({
      method: 'GET',
      url: '/api/v1/system/status',
      headers: { cookie: session.cookie },
    });
    expect(status.statusCode).toBe(403);
    const verify = await app.inject({
      method: 'POST',
      url: '/api/v1/audit/verify',
      headers: { cookie: session.cookie, 'x-csrf-token': session.csrf },
    });
    expect(verify.statusCode).toBe(403);
  });

  it('verifies the audit chain as an administrator', async () => {
    const session = await login(h.admin.email);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/audit/verify',
      headers: { cookie: session.cookie, 'x-csrf-token': session.csrf },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true });
  });
});
