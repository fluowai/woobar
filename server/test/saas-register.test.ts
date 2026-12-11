import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'http';
import jwt from 'jsonwebtoken';
import { v4 as uuid } from 'uuid';
import app from '../src/app.js';
import db from '../src/db/schema.js';
import { createEmailVerification } from '../src/lib/email-verification.js';

let server: http.Server;
let base: string;

const post = (path: string, body: any, authToken?: string) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    },
    body: JSON.stringify(body),
  });

const registerBody = (overrides: any = {}) => ({
  establishment_name: 'Bar M3 Teste',
  slug: 'bar-m3-teste',
  owner_name: 'Dona M3',
  owner_email: 'dona@m3.test',
  password: 'Senha123',
  phone: '(48) 99999-0000',
  plan_slug: 'pro',
  ...overrides,
});

beforeAll(async () => {
  server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => new Promise<void>(resolve => {
  server.close(() => resolve());
}));

describe('M3 — registro público com verificação de e-mail', () => {
  it('cria a conta PENDENTE, sem token, e o login é bloqueado até confirmar', async () => {
    const res = await post('/api/saas/register', registerBody());
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.requires_email_verification).toBe(true);
    expect(body).not.toHaveProperty('token');
    expect(body.email).toBe('dona@m3.test');

    const user = db.prepare('SELECT id, status FROM users WHERE email = ?').get('dona@m3.test') as any;
    expect(user.status).toBe('pending_verification');

    const login = await post('/api/auth/login', { email: 'dona@m3.test', password: 'Senha123' });
    expect(login.status).toBe(403);
    expect((await login.json()).error).toMatch(/Confirme seu e-mail/);
  });

  it('B1: e-mail cadastrado e slug em uso devolvem a MESMA mensagem genérica', async () => {
    const byEmail = await post('/api/saas/register', registerBody({ slug: 'slug-novo-m3' }));
    expect(byEmail.status).toBe(400);
    const emailErr = (await byEmail.json()).error;

    const bySlug = await post('/api/saas/register', registerBody({ owner_email: 'outra@m3.test' }));
    expect(bySlug.status).toBe(400);
    const slugErr = (await bySlug.json()).error;

    const both = await post('/api/saas/register', registerBody());
    expect(both.status).toBe(400);
    const bothErr = (await both.json()).error;

    expect(emailErr).toBe(slugErr);
    expect(slugErr).toBe(bothErr);
    expect(emailErr).not.toMatch(/e-mail já está cadastrado/i);
    expect(emailErr).not.toMatch(/slug/i);

    // Nenhum tenant foi criado pelas tentativas em conflito
    const count = (db.prepare('SELECT COUNT(*) c FROM establishments WHERE slug = ?').get('slug-novo-m3') as any).c;
    expect(count).toBe(0);
  });

  it('verify-email com token inválido → 400 genérico', async () => {
    const res = await post('/api/saas/verify-email', { token: 'token-inexistente' });
    expect(res.status).toBe(400);
  });

  it('verify-email com token válido ativa a conta e devolve JWT de 2h + refresh', async () => {
    const user = db.prepare('SELECT id FROM users WHERE email = ?').get('dona@m3.test') as any;
    const token = createEmailVerification(user.id);

    const res = await post('/api/saas/verify-email', { token });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.token).toBeTruthy();
    expect(body.refreshToken).toBeTruthy();

    // M3: JWT do registro alinhado ao do login — 2h, não 7 dias.
    const decoded = jwt.decode(body.token) as any;
    expect(decoded.exp - decoded.iat).toBe(7200);

    const after = db.prepare('SELECT status FROM users WHERE email = ?').get('dona@m3.test') as any;
    expect(after.status).toBe('active');

    // Token reutilizado não vale mais (single-use)
    const reuse = await post('/api/saas/verify-email', { token });
    expect(reuse.status).toBe(400);

    // Login agora funciona
    const login = await post('/api/auth/login', { email: 'dona@m3.test', password: 'Senha123' });
    expect(login.status).toBe(200);
  });

  it('resend-verification responde igual para pendente, inexistente e ativa (sem enumeração)', async () => {
    // Conta pendente nova (outro registro não é possível: o limite de 5/h
    // do /register já foi usado — cria a pendência direto no banco).
    const estId = uuid();
    const pendingId = uuid();
    db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estId, 'Bar Resend', 'bar-resend');
    db.prepare("INSERT INTO users (id, establishment_id, name, email, password_hash, role, status) VALUES (?,?,?,?,?,'admin','pending_verification')")
      .run(pendingId, estId, 'Pendente', 'pendente@m3.test', 'hash-falso');

    const pending = await post('/api/saas/resend-verification', { email: 'pendente@m3.test' });
    const unknown = await post('/api/saas/resend-verification', { email: 'ninguem@m3.test' });
    const active = await post('/api/saas/resend-verification', { email: 'dona@m3.test' });

    expect(pending.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(active.status).toBe(200);
    const b1 = await pending.json();
    const b2 = await unknown.json();
    const b3 = await active.json();
    expect(b1).toEqual(b2);
    expect(b2).toEqual(b3);
  });

  it('CAPTCHA: com chave configurada e token inválido, o registro é recusado', async () => {
    const realFetch = globalThis.fetch;
    process.env.CAPTCHA_SECRET_KEY = 'chave-teste';
    process.env.CAPTCHA_PROVIDER = 'turnstile';
    try {
      // O fetch do teste (para o servidor local) passa; só o do provedor é simulado.
      vi.stubGlobal('fetch', async (url: any, init: any) => {
        if (String(url).includes('127.0.0.1')) return realFetch(url, init);
        return new Response(JSON.stringify({ success: false }), { status: 200 });
      });
      const res = await post('/api/saas/register', registerBody({
        slug: 'bar-captcha-m3',
        owner_email: 'captcha@m3.test',
        captcha_token: 'token-falso',
      }));
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/Verificação de segurança/);
      expect(db.prepare('SELECT id FROM users WHERE email = ?').get('captcha@m3.test')).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      delete process.env.CAPTCHA_SECRET_KEY;
      delete process.env.CAPTCHA_PROVIDER;
    }
  });
});
