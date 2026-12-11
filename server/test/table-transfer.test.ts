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

async function makeTable(token: string, name: string): Promise<any> {
  const res = await req('POST', '/api/tables', { name, seats: 4 }, token);
  expect(res.status).toBe(201);
  return res.json();
}

async function openOrder(token: string, tableId: string): Promise<any> {
  const res = await req('POST', '/api/tables/orders', { table_id: tableId }, token);
  expect(res.status).toBe(201);
  return res.json();
}

beforeAll(async () => {
  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estA, 'Bar A', 'bar-a');
  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estB, 'Bar B', 'bar-b');

  const insertUser = db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)');
  insertUser.run(uuid(), estA, 'Admin A', 'admin-a@transfer.test', bcrypt.hashSync('Senha123', 10), 'admin');
  insertUser.run(uuid(), estA, 'Garcom A', 'waiter-a@transfer.test', bcrypt.hashSync('Senha123', 10), 'waiter');
  insertUser.run(uuid(), estB, 'Admin B', 'admin-b@transfer.test', bcrypt.hashSync('Senha123', 10), 'admin');

  server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => new Promise<void>(resolve => {
  server.close(() => resolve());
}));

describe('Transferência de comanda (POST /api/tables/orders/:id/transfer)', () => {
  let adminA: string;
  let waiterA: string;
  let adminB: string;

  beforeAll(async () => {
    adminA = await login('admin-a@transfer.test', 'Senha123');
    waiterA = await login('waiter-a@transfer.test', 'Senha123');
    adminB = await login('admin-b@transfer.test', 'Senha123');
  });

  it('transfere a comanda aberta: origem libera, destino ocupa, itens e total preservados', async () => {
    const t1 = await makeTable(adminA, 'Mesa T1');
    const t2 = await makeTable(adminA, 'Mesa T2');
    const order = await openOrder(adminA, t1.id);
    await req('POST', `/api/tables/orders/${order.id}/items`, { product_name: 'Chopp', quantity: 2, price: 12 }, adminA);

    const res = await req('POST', `/api/tables/orders/${order.id}/transfer`, { to_table_id: t2.id }, adminA);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.table_id).toBe(t2.id);
    expect(data.from_table_id).toBe(t1.id);

    const detail = await (await req('GET', `/api/tables/orders/${order.id}`, undefined, adminA)).json();
    expect(detail.table_id).toBe(t2.id);
    expect(detail.status).toBe('open');
    expect(Number(detail.total)).toBe(24);
    expect(detail.items).toHaveLength(1);
    expect(detail.items[0].product_name).toBe('Chopp');

    const tables = await (await req('GET', '/api/tables', undefined, adminA)).json();
    expect(tables.find((t: any) => t.id === t1.id).status).toBe('free');
    expect(tables.find((t: any) => t.id === t2.id).status).toBe('occupied');
  });

  it('garçom pode transferir (mesmo papel do fechamento de conta)', async () => {
    const t1 = await makeTable(adminA, 'Mesa T3');
    const t2 = await makeTable(adminA, 'Mesa T4');
    const order = await openOrder(adminA, t1.id);
    const res = await req('POST', `/api/tables/orders/${order.id}/transfer`, { to_table_id: t2.id }, waiterA);
    expect(res.status).toBe(200);
  });

  it('mesa de destino inexistente responde 404', async () => {
    const t1 = await makeTable(adminA, 'Mesa T5');
    const order = await openOrder(adminA, t1.id);
    const res = await req('POST', `/api/tables/orders/${order.id}/transfer`, { to_table_id: uuid() }, adminA);
    expect(res.status).toBe(404);
  });

  it('mesa de destino ocupada (com comanda aberta) responde 409', async () => {
    const t1 = await makeTable(adminA, 'Mesa T6');
    const t2 = await makeTable(adminA, 'Mesa T7');
    await openOrder(adminA, t2.id);
    const order = await openOrder(adminA, t1.id);
    const res = await req('POST', `/api/tables/orders/${order.id}/transfer`, { to_table_id: t2.id }, adminA);
    expect(res.status).toBe(409);
  });

  it('mesa de destino suja/reservada responde 409', async () => {
    const t1 = await makeTable(adminA, 'Mesa T8');
    const t2 = await makeTable(adminA, 'Mesa T9');
    await req('PATCH', `/api/tables/${t2.id}/status`, { status: 'dirty' }, adminA);
    const order = await openOrder(adminA, t1.id);
    const res = await req('POST', `/api/tables/orders/${order.id}/transfer`, { to_table_id: t2.id }, adminA);
    expect(res.status).toBe(409);
  });

  it('transferir para a própria mesa responde 400', async () => {
    const t1 = await makeTable(adminA, 'Mesa T10');
    const order = await openOrder(adminA, t1.id);
    const res = await req('POST', `/api/tables/orders/${order.id}/transfer`, { to_table_id: t1.id }, adminA);
    expect(res.status).toBe(400);
  });

  it('comanda fechada não pode ser transferida (409)', async () => {
    const t1 = await makeTable(adminA, 'Mesa T11');
    const t2 = await makeTable(adminA, 'Mesa T12');
    const order = await openOrder(adminA, t1.id);
    const closed = await req('POST', `/api/tables/orders/${order.id}/close`, { payment_method: 'pix' }, adminA);
    expect(closed.status).toBe(200);
    const res = await req('POST', `/api/tables/orders/${order.id}/transfer`, { to_table_id: t2.id }, adminA);
    expect(res.status).toBe(409);
  });

  it('mesa de destino de outro estabelecimento responde 404 (isolamento de tenant)', async () => {
    const t1 = await makeTable(adminA, 'Mesa T13');
    const tB = await makeTable(adminB, 'Mesa Outro Bar');
    const order = await openOrder(adminA, t1.id);
    const res = await req('POST', `/api/tables/orders/${order.id}/transfer`, { to_table_id: tB.id }, adminA);
    expect(res.status).toBe(404);
    // A comanda continua na mesa de origem, aberta.
    const detail = await (await req('GET', `/api/tables/orders/${order.id}`, undefined, adminA)).json();
    expect(detail.table_id).toBe(t1.id);
    expect(detail.status).toBe('open');
  });

  it('comanda de outro estabelecimento responde 404 (isolamento de tenant)', async () => {
    const tB = await makeTable(adminB, 'Mesa Outro Bar 2');
    const orderB = await openOrder(adminB, tB.id);
    const t1 = await makeTable(adminA, 'Mesa T14');
    const res = await req('POST', `/api/tables/orders/${orderB.id}/transfer`, { to_table_id: t1.id }, adminA);
    expect(res.status).toBe(404);
  });

  it('sem to_table_id responde 400', async () => {
    const t1 = await makeTable(adminA, 'Mesa T15');
    const order = await openOrder(adminA, t1.id);
    const res = await req('POST', `/api/tables/orders/${order.id}/transfer`, {}, adminA);
    expect(res.status).toBe(400);
  });

  it('sem autenticação responde 401', async () => {
    const res = await req('POST', `/api/tables/orders/${uuid()}/transfer`, { to_table_id: uuid() });
    expect(res.status).toBe(401);
  });
});
