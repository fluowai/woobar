import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import bcrypt from 'bcryptjs';
import { v4 as uuid } from 'uuid';
import app from '../src/app.js';
import db from '../src/db/schema.js';

let server: http.Server;
let base: string;

const estA = uuid();
const estB = uuid();
const productA = { id: uuid(), name: 'Chopp A', price: 12.0 };
const productB = { id: uuid(), name: 'Chopp B', price: 15.0 };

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
  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estA, 'Bar A', 'bar-a');
  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estB, 'Bar B', 'bar-b');
  db.prepare('INSERT INTO products (id, establishment_id, name, price, active) VALUES (?,?,?,?,1)')
    .run(productA.id, estA, productA.name, productA.price);
  db.prepare('INSERT INTO products (id, establishment_id, name, price, active) VALUES (?,?,?,?,1)')
    .run(productB.id, estB, productB.name, productB.price);

  const insertUser = db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)');
  insertUser.run(uuid(), estA, 'Admin A', 'admin-a@kiosk.test', bcrypt.hashSync('Senha123', 10), 'admin');
  insertUser.run(uuid(), estA, 'Garcom A', 'waiter-a@kiosk.test', bcrypt.hashSync('Senha123', 10), 'waiter');
  insertUser.run(uuid(), null, 'Mega Admin', 'mega@kiosk.test', bcrypt.hashSync('Senha123', 10), 'superadmin');

  server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => new Promise<void>(resolve => {
  server.close(() => resolve());
}));

// #2 — Totem/cardápio: sem fallback para outro estabelecimento (G15)
describe('Totem / Cardápio sem fallback de estabelecimento', () => {
  it('GET /api/kiosk/catalog sem slug responde 404 (nunca cai para outro bar)', async () => {
    const res = await req('GET', '/api/kiosk/catalog');
    expect(res.status).toBe(404);
  });

  it('GET /api/kiosk/catalog com slug inexistente responde 404', async () => {
    const res = await req('GET', '/api/kiosk/catalog?slug=bar-que-nao-existe');
    expect(res.status).toBe(404);
  });

  it('GET /api/kiosk/catalog?slug=bar-a devolve só o cardápio do Bar A', async () => {
    const res = await req('GET', '/api/kiosk/catalog?slug=bar-a');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.establishment.slug).toBe('bar-a');
    expect(data.products.map((p: any) => p.name)).toEqual(['Chopp A']);
  });

  it('GET /api/kiosk/catalog?slug=bar-b devolve só o cardápio do Bar B', async () => {
    const res = await req('GET', '/api/kiosk/catalog?slug=bar-b');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.establishment.slug).toBe('bar-b');
    expect(data.products.map((p: any) => p.name)).toEqual(['Chopp B']);
  });

  it('POST /api/kiosk/orders sem slug responde 400', async () => {
    const res = await req('POST', '/api/kiosk/orders', {
      items: [{ product_id: productA.id, quantity: 1 }],
      payment_method: 'counter',
    });
    expect(res.status).toBe(400);
  });

  it('POST /api/kiosk/orders com slug válido cria o pedido no bar certo', async () => {
    const res = await req('POST', '/api/kiosk/orders', {
      slug: 'bar-a',
      items: [{ product_id: productA.id, quantity: 2 }],
      payment_method: 'counter',
      customer_name: 'Cliente Totem',
    });
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.order_number).toBeTruthy();
    expect(Number(data.total)).toBe(24);
  });
});

// Totem sem slug — estabelecimentos do usuário logado (fallback do front:
// 1 bar → usa direto; vários → seletor; anônimo → 401 e o front mostra
// o botão de login). Nunca devolve bar de outro usuário (G15).
describe('Totem sem slug — GET /api/kiosk/establishments', () => {
  let adminToken: string;
  let waiterToken: string;
  let megaToken: string;
  let noEstToken: string;

  beforeAll(async () => {
    db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)')
      .run(uuid(), null, 'Sem Bar', 'noest@kiosk.test', bcrypt.hashSync('Senha123', 10), 'admin');
    adminToken = await login('admin-a@kiosk.test', 'Senha123');
    waiterToken = await login('waiter-a@kiosk.test', 'Senha123');
    megaToken = await login('mega@kiosk.test', 'Senha123');
    noEstToken = await login('noest@kiosk.test', 'Senha123');
  });

  it('anônimo recebe 401', async () => {
    const res = await req('GET', '/api/kiosk/establishments');
    expect(res.status).toBe(401);
  });

  it('admin com um estabelecimento recebe só o dele', async () => {
    const res = await req('GET', '/api/kiosk/establishments', undefined, adminToken);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toHaveLength(1);
    expect(data[0].slug).toBe('bar-a');
  });

  it('garçom recebe o próprio estabelecimento (sem exigir papel admin)', async () => {
    const res = await req('GET', '/api/kiosk/establishments', undefined, waiterToken);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toHaveLength(1);
    expect(data[0].slug).toBe('bar-a');
  });

  it('superadmin recebe todos os estabelecimentos ativos', async () => {
    const res = await req('GET', '/api/kiosk/establishments', undefined, megaToken);
    expect(res.status).toBe(200);
    const slugs = (await res.json()).map((e: any) => e.slug).sort();
    expect(slugs).toEqual(['bar-a', 'bar-b']);
  });

  it('usuário sem estabelecimento recebe lista vazia', async () => {
    const res = await req('GET', '/api/kiosk/establishments', undefined, noEstToken);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });
});

// #4 — Criação de mesa via API
describe('Criação de mesa (POST /api/tables)', () => {
  let adminToken: string;
  let waiterToken: string;

  beforeAll(async () => {
    adminToken = await login('admin-a@kiosk.test', 'Senha123');
    waiterToken = await login('waiter-a@kiosk.test', 'Senha123');
  });

  it('admin cria mesa e ela aparece na listagem', async () => {
    const res = await req('POST', '/api/tables', { name: 'Mesa 1', seats: 4 }, adminToken);
    expect(res.status).toBe(201);
    const table = await res.json();
    expect(table.name).toBe('Mesa 1');
    expect(table.seats).toBe(4);
    expect(table.status).toBe('free');
    expect(table.establishment_id).toBe(estA);

    const list = await req('GET', '/api/tables', undefined, adminToken);
    expect(list.status).toBe(200);
    const tables = await list.json();
    expect(tables.some((t: any) => t.id === table.id)).toBe(true);
  });

  it('rejeita mesa sem nome e com lugares inválidos', async () => {
    const noName = await req('POST', '/api/tables', { seats: 4 }, adminToken);
    expect(noName.status).toBe(400);
    const noSeats = await req('POST', '/api/tables', { name: 'Mesa X', seats: 0 }, adminToken);
    expect(noSeats.status).toBe(400);
  });

  it('garçom não pode criar mesa (403)', async () => {
    const res = await req('POST', '/api/tables', { name: 'Mesa 2', seats: 2 }, waiterToken);
    expect(res.status).toBe(403);
  });
});

// #7 — Medição: endpoints do Painel Master SaaS devem responder rápido
// (a lentidão de 4–6 s vista na exploração não está nas queries: são COUNTs
// simples no SQLite. Se algum endpoint passar de 1 s aqui, há regressão.)
describe('Painel Master SaaS — tempo de resposta', () => {
  let megaToken: string;

  beforeAll(async () => {
    megaToken = await login('mega@kiosk.test', 'Senha123');
  });

  it.each([
    ['/api/saas/metrics', 'metrics'],
    ['/api/saas/tenants', 'tenants'],
    ['/api/saas/plans', 'plans'],
  ])('%s responde em menos de 1 s', async (path) => {
    const start = Date.now();
    const res = await req('GET', path, undefined, megaToken);
    const ms = Date.now() - start;
    expect(res.status).toBe(200);
    expect(ms).toBeLessThan(1000);
  });
});
