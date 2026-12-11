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
  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estId, 'Bar Lockout 2', 'bar-lockout-2');
  db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)')
    .run(uuid(), estId, 'Dono', 'dono2@lockout.test', bcrypt.hashSync('Senha123', 10), 'admin');

  server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => new Promise<void>(resolve => {
  server.close(() => resolve());
}));

function minutesUntilLocked(email: string): number {
  const row = db.prepare('SELECT locked_until FROM login_attempts WHERE email = ?').get(email) as any;
  if (!row?.locked_until) return 0;
  return (new Date(`${row.locked_until.replace(' ', 'T')}Z`).getTime() - Date.now()) / 60000;
}

describe('B4 — bloqueio progressivo: reset e duração crescente', () => {
  it('login com sucesso no meio zera o contador (3 falhas + acerto + 3 falhas não travam)', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await login('dono2@lockout.test', 'Errada999')).status).toBe(401);
    }
    expect((await login('dono2@lockout.test', 'Senha123')).status).toBe(200);
    for (let i = 0; i < 3; i++) {
      expect((await login('dono2@lockout.test', 'Errada999')).status).toBe(401);
    }
    // 3 falhas após o reset: ainda sem bloqueio — a 4ª e a 5ª também passam
    // com 401; só a 6ª tentativa trava.
    expect((await login('dono2@lockout.test', 'Errada999')).status).toBe(401);
    expect((await login('dono2@lockout.test', 'Errada999')).status).toBe(401);
    expect((await login('dono2@lockout.test', 'Senha123')).status).toBe(429);
  });

  it('a duração do bloqueio dobra a cada 5 falhas: 10ª → ~30 min, 15ª → ~60 min', async () => {
    const email = 'prog@lockout.test';
    db.prepare(`INSERT INTO login_attempts (email, failed_count, locked_until, last_failed_at)
      VALUES (?, 9, datetime('now', '-1 minute'), datetime('now'))`).run(email);
    expect((await login(email, 'Errada999')).status).toBe(401);
    const first = minutesUntilLocked(email);
    expect(first).toBeGreaterThan(25);
    expect(first).toBeLessThan(35);

    db.prepare("UPDATE login_attempts SET failed_count = 14, locked_until = datetime('now', '-1 minute') WHERE email = ?").run(email);
    expect((await login(email, 'Errada999')).status).toBe(401);
    const second = minutesUntilLocked(email);
    expect(second).toBeGreaterThan(55);
    expect(second).toBeLessThan(65);
  });
});
