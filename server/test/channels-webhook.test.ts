import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import { v4 as uuid } from 'uuid';
import app from '../src/app.js';
import db from '../src/db/schema.js';

let server: http.Server;
let base: string;
const estId = uuid();
const ifoodChannelId = uuid();
const websiteChannelId = uuid();
const SECRET = 'segredo-webhook-teste';

const post = (path: string, body: any, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

/** Assinatura HMAC-SHA256 igual à que o provedor envia (sobre o corpo cru). */
function sign(body: any, secret: string = SECRET): string {
  return crypto.createHmac('sha256', secret).update(Buffer.from(JSON.stringify(body))).digest('hex');
}

beforeAll(async () => {
  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estId, 'Bar Webhook', 'bar-webhook');
  db.prepare("INSERT INTO channels (id, establishment_id, name, type, webhook_secret, active) VALUES (?,?,?,?,?,1)")
    .run(ifoodChannelId, estId, 'iFood', 'ifood', SECRET);
  db.prepare("INSERT INTO channels (id, establishment_id, name, type, webhook_secret, active) VALUES (?,?,?,?,?,1)")
    .run(websiteChannelId, estId, 'Site', 'website', SECRET);

  server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => new Promise<void>(resolve => {
  server.close(() => resolve());
}));

describe('B5 — webhook responde 403 genérico (sem oráculo de existência)', () => {
  it('reprodução do pentest: canal inexistente sem assinatura → 403 (antes: 404)', async () => {
    const res = await post(`/api/channels/webhook/ifood/${uuid()}`, {});
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Assinatura inválida' });
  });

  it('canal real sem assinatura e canal real com assinatura errada dão o MESMO 403', async () => {
    const noSig = await post(`/api/channels/webhook/ifood/${ifoodChannelId}`, {});
    const badSig = await post(`/api/channels/webhook/ifood/${ifoodChannelId}`, {},
      { 'x-ifood-signature': 'assinatura-errada' });
    expect(noSig.status).toBe(403);
    expect(badSig.status).toBe(403);
    expect(await noSig.json()).toEqual(await badSig.json());
  });

  it('inexistente e existente-com-assinatura-errada são indistinguíveis', async () => {
    const missing = await post(`/api/channels/webhook/ifood/${uuid()}`, {},
      { 'x-ifood-signature': 'assinatura-errada' });
    const existent = await post(`/api/channels/webhook/ifood/${ifoodChannelId}`, {},
      { 'x-ifood-signature': 'assinatura-errada' });
    expect(missing.status).toBe(403);
    expect(existent.status).toBe(403);
    expect(await missing.json()).toEqual(await existent.json());
  });

  it('assinatura HMAC válida continua aceita (200)', async () => {
    const body = {};
    const res = await post(`/api/channels/webhook/ifood/${ifoodChannelId}`, body,
      { 'x-ifood-signature': sign(body) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'received' });
  });

  it('outros provedores (rappi/food99/uber) seguem o mesmo padrão', async () => {
    for (const type of ['rappi', 'food99', 'uber']) {
      const res = await post(`/api/channels/webhook/${type}/${uuid()}`, {});
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Assinatura inválida' });
    }
  });

  it('webhook legado: sem assinatura → 403 antes da busca; inválida → 403; válida → 200 e cria o pedido', async () => {
    const missing = await post(`/api/channels/webhook/website/${uuid()}`, {});
    expect(missing.status).toBe(403);

    const badSig = await post(`/api/channels/webhook/website/${websiteChannelId}`, {},
      { 'x-signature': 'errada' });
    expect(badSig.status).toBe(403);
    expect(await missing.json()).toEqual(await badSig.json());

    const body = { id: `pedido-${uuid()}`, customer: { name: 'Cliente Webhook' }, total: 42.5, items: [] };
    const ok = await post(`/api/channels/webhook/website/${websiteChannelId}`, body,
      { 'x-signature': sign(body) });
    expect(ok.status).toBe(200);
    const data = await ok.json();
    expect(data.status).toBe('received');
    expect(data.order_id).toBeTruthy();
    const order = db.prepare('SELECT id, channel FROM orders WHERE id = ?').get(data.order_id) as any;
    expect(order?.channel).toBe('website');
  });
});
