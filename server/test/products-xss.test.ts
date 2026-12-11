import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import bcrypt from 'bcryptjs';
import { v4 as uuid } from 'uuid';
import app from '../src/app.js';
import db from '../src/db/schema.js';

let server: http.Server;
let base: string;

const estId = uuid();
const productId = uuid();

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
  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estId, 'Bar XSS', 'bar-xss');
  db.prepare('INSERT INTO products (id, establishment_id, name, description, price, active) VALUES (?,?,?,?,?,1)')
    .run(productId, estId, 'Chopp Pilsen 500ml', 'Chopp gelado', 12);
  db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)')
    .run(uuid(), estId, 'Admin', 'admin@xss.test', bcrypt.hashSync('Senha123', 10), 'admin');

  server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => new Promise<void>(resolve => {
  server.close(() => resolve());
}));

// M2 (pentest 2026-12-11): PUT /api/products/:id aceitava
// {"name":"<script>alert(1)</script>"} com 200 e o payload voltava cru em
// GET /api/products e no catálogo (XSS armazenado).
describe('M2 — XSS armazenado em nome/descrição de produto', () => {
  it('POST rejeita nome com <script> (400) e não persiste', async () => {
    const token = await login('admin@xss.test', 'Senha123');
    const res = await req('POST', '/api/products', {
      name: '<script>alert(1)</script>', price: 10,
    }, token);
    expect(res.status).toBe(400);

    const list = await req('GET', '/api/products', undefined, token);
    const products = await list.json();
    expect(products.some((p: any) => String(p.name).includes('<script>'))).toBe(false);
  });

  it('PUT rejeita o payload do pentest e mantém o nome original', async () => {
    const token = await login('admin@xss.test', 'Senha123');
    const res = await req('PUT', `/api/products/${productId}`, {
      name: '<script>alert(1)</script>',
    }, token);
    expect(res.status).toBe(400);

    const list = await req('GET', '/api/products', undefined, token);
    const products = await list.json();
    const product = products.find((p: any) => p.id === productId);
    expect(product.name).toBe('Chopp Pilsen 500ml');
  });

  it('POST e PUT rejeitam <img onerror> e tags na descrição', async () => {
    const token = await login('admin@xss.test', 'Senha123');
    const resPost = await req('POST', '/api/products', {
      name: 'Caipirinha', description: '<img src=x onerror=alert(1)>', price: 15,
    }, token);
    expect(resPost.status).toBe(400);

    const resPut = await req('PUT', `/api/products/${productId}`, {
      description: '<b>negrito</b>',
    }, token);
    expect(resPut.status).toBe(400);
  });

  it('aceita nome legítimo com aspas, & e acentos', async () => {
    const token = await login('admin@xss.test', 'Senha123');
    const res = await req('POST', '/api/products', {
      name: 'Caipirinha "Especial" & Limão', description: 'Com açúcar e gelo', price: 18,
    }, token);
    expect(res.status).toBe(201);

    const resPut = await req('PUT', `/api/products/${productId}`, {
      name: 'Chopp Pilsen 500ml — TESTE',
    }, token);
    expect(resPut.status).toBe(200);
  });
});
