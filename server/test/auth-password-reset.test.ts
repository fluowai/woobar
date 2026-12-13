import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import bcrypt from 'bcryptjs';
import { v4 as uuid } from 'uuid';
import app from '../src/app.js';
import db from '../src/db/schema.js';
import { bootstrapMegaAdmin } from '../src/db/bootstrap-admin.js';
import { createPasswordResetToken } from '../src/lib/password-reset.js';

let server: http.Server;
let base: string;
const megaId = uuid();
const email = 'mega.admin@reset.test';

const post = (path: string, body: any, authToken?: string) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role, status) VALUES (?,NULL,?,?,?,?,?)')
    .run(megaId, 'Mega Admin', email, bcrypt.hashSync('SenhaAntiga123', 10), 'superadmin', 'active');
  server = app.listen(0);
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

describe('reset de senha do Mega Admin', () => {
  it('bootstrap não sobrescreve a senha existente', async () => {
    bootstrapMegaAdmin(email, 'SenhaDoAmbiente123');
    const login = await post('/api/auth/login', { email, password: 'SenhaAntiga123' });
    expect(login.status).toBe(200);
    const envLogin = await post('/api/auth/login', { email, password: 'SenhaDoAmbiente123' });
    expect(envLogin.status).toBe(401);
  });

  it('token de uso único troca a senha, revoga sessão e permite login novo', async () => {
    const login = await post('/api/auth/login', { email, password: 'SenhaAntiga123' });
    const { token: sessionToken } = await login.json();

    const token = createPasswordResetToken(megaId);
    const reset = await post('/api/auth/reset-password', { token, new_password: 'SenhaNovaSegura123' });
    expect(reset.status).toBe(200);
    expect((await reset.json()).email).toBe(email);

    const me = await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${sessionToken}` } });
    expect(me.status).toBe(401);
    expect((await post('/api/auth/login', { email, password: 'SenhaAntiga123' })).status).toBe(401);
    expect((await post('/api/auth/login', { email, password: 'SenhaNovaSegura123' })).status).toBe(200);

    const reuse = await post('/api/auth/reset-password', { token, new_password: 'OutraSenhaSegura123' });
    expect(reuse.status).toBe(400);
  });

  it('token expirado ou inválido não troca a senha', async () => {
    const token = createPasswordResetToken(megaId);
    db.prepare("UPDATE password_resets SET expires_at = datetime('now', '-1 minute') WHERE user_id = ?").run(megaId);
    expect((await post('/api/auth/reset-password', { token, new_password: 'SenhaExpirada123' })).status).toBe(400);
    expect((await post('/api/auth/reset-password', { token: 'x'.repeat(64), new_password: 'SenhaInvalida123' })).status).toBe(400);
    expect((await post('/api/auth/login', { email, password: 'SenhaNovaSegura123' })).status).toBe(200);
  });

  it('somente superadmin autenticado emite token pela API', async () => {
    expect((await post('/api/auth/password-reset-token', { email })).status).toBe(401);
    const login = await post('/api/auth/login', { email, password: 'SenhaNovaSegura123' });
    const { token: sessionToken } = await login.json();
    const issued = await post('/api/auth/password-reset-token', { email }, sessionToken);
    expect(issued.status).toBe(201);
    const body = await issued.json();
    expect(body.token).toHaveLength(64);
    expect(body.expires_in_minutes).toBe(30);
  });
});
