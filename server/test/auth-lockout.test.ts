import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import bcrypt from 'bcryptjs';
import { v4 as uuid } from 'uuid';
import app from '../src/app.js';
import db from '../src/db/schema.js';

let server: http.Server;
let base: string;
const estId = uuid();

const post = (path: string, body: any) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const login = (email: string, password: string) => post('/api/auth/login', { email, password });

beforeAll(async () => {
  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estId, 'Bar Lockout', 'bar-lockout');
  db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)')
    .run(uuid(), estId, 'Dono', 'dono@lockout.test', bcrypt.hashSync('Senha123', 10), 'admin');

  server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => new Promise<void>(resolve => {
  server.close(() => resolve());
}));

describe('B4 — bloqueio progressivo de login', () => {
  it('5 falhas travam a conta: a 6ª tentativa (mesmo com a senha certa) dá 429', async () => {
    for (let i = 1; i <= 5; i++) {
      expect((await login('dono@lockout.test', 'Errada999')).status).toBe(401);
    }

    const withRightPassword = await login('dono@lockout.test', 'Senha123');
    expect(withRightPassword.status).toBe(429);
    expect(withRightPassword.headers.get('Retry-After')).toBeTruthy();
    expect((await withRightPassword.json()).error).toMatch(/Muitas tentativas/);

    const withWrongPassword = await login('dono@lockout.test', 'Errada999');
    expect(withWrongPassword.status).toBe(429);
  });

  it('e-mail inexistente trava igual (sem enumeração)', async () => {
    for (let i = 1; i <= 5; i++) {
      expect((await login('ninguem@lockout.test', 'Errada999')).status).toBe(401);
    }
    const locked = await login('ninguem@lockout.test', 'Qualquer999');
    expect(locked.status).toBe(429);
    expect((await locked.json()).error).toMatch(/Muitas tentativas/);
  });

  it('expirado o bloqueio, o login volta a funcionar e o contador zera', async () => {
    db.prepare("UPDATE login_attempts SET locked_until = datetime('now', '-1 minute') WHERE email = ?")
      .run('dono@lockout.test');

    const ok = await login('dono@lockout.test', 'Senha123');
    expect(ok.status).toBe(200);

    // Contador zerado pelo sucesso: uma falha isolada não trava de novo.
    expect((await login('dono@lockout.test', 'Errada999')).status).toBe(401);
    expect(db.prepare('SELECT failed_count FROM login_attempts WHERE email = ?').get('dono@lockout.test') as any)
      .toMatchObject({ failed_count: 1 });
  });
});
