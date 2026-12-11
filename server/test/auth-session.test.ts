import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { v4 as uuid } from 'uuid';
import app from '../src/app.js';
import db from '../src/db/schema.js';

let server: http.Server;
let base: string;
const estId = uuid();
const userId = uuid();

const post = (path: string, body: any, authToken?: string) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    },
    body: JSON.stringify(body),
  });

const get = (path: string, authToken?: string) =>
  fetch(`${base}${path}`, {
    headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
  });

async function login(password = 'Senha123') {
  const res = await post('/api/auth/login', { email: 'dono@session.test', password });
  expect(res.status).toBe(200);
  return res.json();
}

beforeAll(async () => {
  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estId, 'Bar Session', 'bar-session');
  db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)')
    .run(userId, estId, 'Dono', 'dono@session.test', bcrypt.hashSync('Senha123', 10), 'admin');

  server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => new Promise<void>(resolve => {
  server.close(() => resolve());
}));

describe('M1 — logout invalida o access token', () => {
  it('reprodução do pentest: após logout 200, /me com o token dá 401', async () => {
    // 1. login → token + refresh
    const { token: token1, refreshToken: refresh1 } = await login();
    expect((await get('/api/auth/me', token1)).status).toBe(200);

    // 2. refresh → token novo + refresh novo
    const ref = await post('/api/auth/refresh', { refreshToken: refresh1 });
    expect(ref.status).toBe(200);
    const { token: token2, refreshToken: refresh2 } = await ref.json();

    // 3. logout com o token novo + refresh novo → 200
    const out = await post('/api/auth/logout', { refreshToken: refresh2 }, token2);
    expect(out.status).toBe(200);

    // 4. refresh após logout → 401 (já funcionava)
    expect((await post('/api/auth/refresh', { refreshToken: refresh2 })).status).toBe(401);

    // 5. access token NOVO após logout → 401 (antes: 200 — achado M1)
    expect((await get('/api/auth/me', token2)).status).toBe(401);

    // 6. access token ORIGINAL após logout → 401 (antes: 200 — achado M1)
    expect((await get('/api/auth/me', token1)).status).toBe(401);
  });

  it('logout sem refreshToken no body ainda invalida o access token', async () => {
    const { token } = await login();
    expect((await post('/api/auth/logout', {}, token)).status).toBe(200);
    expect((await get('/api/auth/me', token)).status).toBe(401);
  });

  it('logout de um usuário não invalida o token de outro usuário', async () => {
    const otherId = uuid();
    db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)')
      .run(otherId, estId, 'Outro', 'outro@session.test', bcrypt.hashSync('Senha123', 10), 'admin');
    const a = await login();
    const bRes = await post('/api/auth/login', { email: 'outro@session.test', password: 'Senha123' });
    expect(bRes.status).toBe(200);
    const b = await bRes.json();

    expect((await post('/api/auth/logout', {}, a.token)).status).toBe(200);
    expect((await get('/api/auth/me', a.token)).status).toBe(401);
    expect((await get('/api/auth/me', b.token)).status).toBe(200);
  });

  it('token legado sem jti/tv (emitido antes do deploy) continua válido até expirar', async () => {
    // Transição sem derrubar sessões ativas no deploy: tokens antigos não
    // têm como ser revogados, mas expiram sozinhos em ≤2h.
    const legacy = jwt.sign(
      { id: userId, name: 'Dono', email: 'dono@session.test', role: 'admin', establishment_id: estId },
      'test-secret-0123456789abcdef0123456789abcdef',
      { expiresIn: '2h' },
    );
    expect((await get('/api/auth/me', legacy)).status).toBe(200);
  });
});

describe('M1 — troca de senha invalida todas as sessões', () => {
  it('token e refresh antigos dão 401 após a troca; senha nova funciona', async () => {
    const { token, refreshToken } = await login();

    const change = await post('/api/auth/change-password',
      { current_password: 'Senha123', new_password: 'NovaSenha456' }, token);
    expect(change.status).toBe(200);

    // Sessão antiga morta nos dois vetores
    expect((await get('/api/auth/me', token)).status).toBe(401);
    expect((await post('/api/auth/refresh', { refreshToken })).status).toBe(401);

    // Senha antiga não entra mais; senha nova entra
    expect((await post('/api/auth/login', { email: 'dono@session.test', password: 'Senha123' })).status).toBe(401);
    const fresh = await login('NovaSenha456');
    expect((await get('/api/auth/me', fresh.token)).status).toBe(200);

    // Restaura a senha para os demais testes do arquivo
    const back = await post('/api/auth/change-password',
      { current_password: 'NovaSenha456', new_password: 'Senha123' }, fresh.token);
    expect(back.status).toBe(200);
  });

  it('senha atual errada → 401 e a sessão continua válida', async () => {
    const { token } = await login();
    const change = await post('/api/auth/change-password',
      { current_password: 'Errada999', new_password: 'NovaSenha456' }, token);
    expect(change.status).toBe(401);
    expect((await get('/api/auth/me', token)).status).toBe(200);
  });

  it('senha nova fraca → 400', async () => {
    const { token } = await login();
    const change = await post('/api/auth/change-password',
      { current_password: 'Senha123', new_password: 'curta' }, token);
    expect(change.status).toBe(400);
    expect((await get('/api/auth/me', token)).status).toBe(200);
  });
});
