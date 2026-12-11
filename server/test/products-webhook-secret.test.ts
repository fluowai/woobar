import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import bcrypt from 'bcryptjs';
import { v4 as uuid } from 'uuid';
import app from '../src/app.js';
import db from '../src/db/schema.js';

let server: http.Server;
let base: string;

const estId = uuid();

const req = (method: string, path: string, body?: any, token?: string) =>
  fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

async function login(email: string, password: string): Promise<string> {
  const res = await req('POST', '/api/auth/login', { email, password });
  expect(res.status).toBe(200);
  const data = await res.json();
  return data.token;
}

beforeAll(async () => {
  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estId, 'Bar B2', 'bar-b2');
  // Produto com webhook_secret preenchido (hoje é null em produção, mas o
  // vazamento aconteceria no dia em que o campo fosse usado).
  db.prepare(`INSERT INTO products
    (id, establishment_id, name, description, price, webhook_secret, active)
    VALUES (?,?,?,?,?,?,1)`)
    .run(uuid(), estId, 'Chopp Pilsen 500ml', 'Chopp gelado', 12, 'segredo-teste-b2');
  db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)')
    .run(uuid(), estId, 'Admin', 'admin@b2.test', bcrypt.hashSync('Senha123', 10), 'admin');

  server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => new Promise<void>(resolve => {
  server.close(() => resolve());
}));

// B2 (pentest 2026-12-11): GET /api/products usava `SELECT p.*` e devolvia
// `webhook_secret` por produto (null no demo, mas segredo real se o campo
// fosse preenchido no futuro).
describe('B2 — GET /api/products não expõe webhook_secret', () => {
  it('não devolve a chave webhook_secret nem o valor, mesmo com o campo preenchido', async () => {
    const token = await login('admin@b2.test', 'Senha123');
    const res = await req('GET', '/api/products', undefined, token);
    expect(res.status).toBe(200);
    const products = await res.json();
    expect(products).toHaveLength(1);
    expect(products[0]).not.toHaveProperty('webhook_secret');
    expect(JSON.stringify(products)).not.toContain('segredo-teste-b2');
  });

  it('continua devolvendo todos os campos que o front usa', async () => {
    const token = await login('admin@b2.test', 'Senha123');
    const res = await req('GET', '/api/products', undefined, token);
    const products = await res.json();
    const p = products[0];
    expect(p.name).toBe('Chopp Pilsen 500ml');
    expect(p.description).toBe('Chopp gelado');
    expect(p.price).toBe(12);
    expect(p).toHaveProperty('id');
    expect(p).toHaveProperty('establishment_id');
    expect(p).toHaveProperty('category_id');
    expect(p).toHaveProperty('image');
    expect(p).toHaveProperty('active');
    expect(p).toHaveProperty('ncm');
    expect(p).toHaveProperty('cfop');
    expect(p).toHaveProperty('csosn');
    expect(p).toHaveProperty('origin');
    expect(p).toHaveProperty('unit');
    expect(p).toHaveProperty('created_at');
    expect(p).toHaveProperty('category_name');
  });
});
