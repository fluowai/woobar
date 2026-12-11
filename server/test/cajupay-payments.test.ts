import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'http';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { v4 as uuid } from 'uuid';
import app from '../src/app.js';
import db from '../src/db/schema.js';
import { reconcilePendingCajuPayPayments } from '../src/services/payments/service.js';

let server: http.Server;
let base: string;

const estId = uuid();
const estNoKeysId = uuid();
const estNoWebhookSecretId = uuid();
const adminId = uuid();
const adminNoKeysId = uuid();
const orderId = uuid();
const orderSmallId = uuid();

const CAJU_KEY = 'gpk_test_abcdefghij1234567890';
const CAJU_SECRET = 'gsk_test_abcdefghij1234567890';
const CAJU_WEBHOOK_SECRET = 'cwhsec_test_abcdefghij1234567890';

const realFetch = globalThis.fetch;

// Mock seletivo: só intercepta a API da CajuPay; o resto (chamadas HTTP
// ao próprio servidor de teste) passa pelo fetch real.
let cajupayMock: ((url: string, init: any) => any) | null = null;
let lastCajuPayRequest: { url: string; init: any } | null = null;

const jsonRes = (status: number, body: any) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }) as any;

const req = (method: string, path: string, body?: any, token?: string, headers?: Record<string, string>) =>
  fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(headers || {}),
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });

async function login(email: string, password: string): Promise<string> {
  const res = await req('POST', '/api/auth/login', { email, password });
  expect(res.status).toBe(200);
  const data = await res.json();
  return data.token;
}

function sign(secret: string, timestamp: number, rawBody: string): string {
  const hmac = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `t=${timestamp},v1=${hmac}`;
}

function insertPayment(id: string, establishmentId: string, order: string | null, externalId: string) {
  db.prepare(`
    INSERT INTO payments (id, establishment_id, order_id, provider, external_id, status, method, amount, qr_code, qr_code_base64, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))
  `).run(id, establishmentId, order, 'cajupay', externalId, 'pending', 'pix', 55.0, '000201pix', 'aGVsbG8=');
}

beforeAll(async () => {
  vi.stubGlobal('fetch', async (url: any, init?: any) => {
    if (String(url).startsWith('https://api.cajupay.com.br')) {
      lastCajuPayRequest = { url: String(url), init };
      if (!cajupayMock) throw new Error(`Mock CajuPay não configurado para ${url}`);
      return cajupayMock(String(url), init);
    }
    return realFetch(url, init);
  });

  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estId, 'Bar CajuPay Teste', 'bar-cajupay-teste');
  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estNoKeysId, 'Bar CajuPay Sem Chaves', 'bar-cajupay-sem-chaves');
  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estNoWebhookSecretId, 'Bar CajuPay Sem Webhook Secret', 'bar-cajupay-sem-secret');

  db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)')
    .run(adminId, estId, 'Admin CajuPay', 'admin@caju.test', bcrypt.hashSync('Senha123', 10), 'admin');
  db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)')
    .run(adminNoKeysId, estNoKeysId, 'Admin CajuPay Sem Chaves', 'admin2@caju.test', bcrypt.hashSync('Senha123', 10), 'admin');

  db.prepare(`
    INSERT INTO orders (id, establishment_id, customer_name, customer_phone, items_json, total, status, payment_method, payment_status, channel, payment_token)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `).run(orderId, estId, 'Cliente CajuPay', '48999998888', '[]', 55.0, 'pending', 'pix', 'unpaid', 'kiosk', 'tok-caju-123');
  db.prepare(`
    INSERT INTO orders (id, establishment_id, customer_name, items_json, total, status, payment_method, payment_status, channel, payment_token)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `).run(orderSmallId, estId, 'Cliente Valor Baixo', '[]', 1.0, 'pending', 'pix', 'unpaid', 'kiosk', 'tok-caju-small');

  db.prepare(`
    INSERT INTO payment_settings (establishment_id, provider, cajupay_api_key, cajupay_api_secret, cajupay_webhook_secret, active)
    VALUES (?,?,?,?,?,1)
  `).run(estId, 'cajupay', CAJU_KEY, CAJU_SECRET, CAJU_WEBHOOK_SECRET);
  db.prepare(`
    INSERT INTO payment_settings (establishment_id, provider, active) VALUES (?,?,1)
  `).run(estNoKeysId, 'cajupay');
  db.prepare(`
    INSERT INTO payment_settings (establishment_id, provider, cajupay_api_key, cajupay_api_secret, active)
    VALUES (?,?,?,?,1)
  `).run(estNoWebhookSecretId, 'cajupay', CAJU_KEY, CAJU_SECRET);

  server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => {
  vi.unstubAllGlobals();
  return new Promise<void>(resolve => {
    server.close(() => resolve());
  });
});

describe('CajuPay — configurações por estabelecimento', () => {
  it('aceita provider cajupay e mascara os segredos no GET', async () => {
    const adminToken = await login('admin@caju.test', 'Senha123');
    const saveRes = await req('PUT', '/api/payments/settings', {
      provider: 'cajupay',
      cajupay_api_key: CAJU_KEY,
      cajupay_api_secret: CAJU_SECRET,
      cajupay_webhook_secret: CAJU_WEBHOOK_SECRET,
      active: 1,
    }, adminToken);
    expect(saveRes.status).toBe(200);

    const getRes = await req('GET', '/api/payments/settings', undefined, adminToken);
    const settings = await getRes.json();
    expect(settings.provider).toBe('cajupay');
    expect(settings.cajupay_api_key).toBe(CAJU_KEY);
    expect(settings.cajupay_api_secret).toBe('***');
    expect(settings.cajupay_webhook_secret).toBe('***');
    expect(settings.has_cajupay_credentials).toBe(true);
  });

  it('rejeita provider desconhecido', async () => {
    const adminToken = await login('admin@caju.test', 'Senha123');
    const res = await req('PUT', '/api/payments/settings', { provider: 'asgardpay' }, adminToken);
    expect(res.status).toBe(400);
  });
});

describe('CajuPay — criação de cobrança PIX', () => {
  it('cria cobrança via POST /api/payments/pix com headers e amount_cents corretos', async () => {
    const adminToken = await login('admin@caju.test', 'Senha123');
    cajupayMock = (url: string, init: any) => {
      expect(url).toBe('https://api.cajupay.com.br/api/payments/pix');
      expect(init.method).toBe('POST');
      expect(init.headers['X-API-Key']).toBe(CAJU_KEY);
      expect(init.headers['X-API-Secret']).toBe(CAJU_SECRET);
      expect(init.headers['Idempotency-Key']).toBeTruthy();
      const body = JSON.parse(init.body);
      expect(body.amount_cents).toBe(5500);
      expect(body.currency).toBe('BRL');
      expect(body.customer_ref).toBe(orderId);
      expect(body.consumer.name).toBe('Cliente CajuPay');
      expect(body.consumer.phone).toBe('48999998888');
      return jsonRes(201, {
        payment_id: 'cj-pay-001',
        pix_copy_paste: '00020126580014BR.GOV.BCB.PIX0136cj-pay-00152040000530398654055.005802BR5913BAR TESTE6009SAO PAULO62070503***6304',
        pix_qr_code: 'aGVsbG8tcXItY29kZQ==',
        pix_key: 'financeiro@bar.test',
        status: 'pending',
      });
    };

    const res = await req('POST', `/api/payments/pix/order/${orderId}`, { payer_name: 'Cliente CajuPay' }, adminToken);
    expect(res.status).toBe(201);
    const payment = await res.json();
    expect(payment.provider).toBe('cajupay');
    expect(payment.external_id).toBe('cj-pay-001');
    expect(payment.status).toBe('pending');
    expect(payment.amount).toBe(55.0);
    expect(payment.qr_code).toContain('BR.GOV.BCB.PIX');
    expect(payment.qr_code_base64).toBe('aGVsbG8tcXItY29kZQ==');
    expect(lastCajuPayRequest).not.toBeNull();
  });

  it('recusa valor abaixo do mínimo da CajuPay (R$ 2,00)', async () => {
    const adminToken = await login('admin@caju.test', 'Senha123');
    cajupayMock = () => { throw new Error('não deveria chamar a CajuPay com valor inválido'); };
    const res = await req('POST', `/api/payments/pix/order/${orderSmallId}`, {}, adminToken);
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toMatch(/R\$ 2,00/);
  });

  it('sem credenciais, fora de produção, usa o simulador local (provider cajupay)', async () => {
    const adminToken = await login('admin2@caju.test', 'Senha123');
    const orderNoKeys = uuid();
    db.prepare(`
      INSERT INTO orders (id, establishment_id, customer_name, items_json, total, status, payment_method, payment_status, channel)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(orderNoKeys, estNoKeysId, 'Cliente Sem Chaves', '[]', 20.0, 'pending', 'pix', 'unpaid', 'kiosk');
    cajupayMock = () => { throw new Error('não deveria chamar a CajuPay sem credenciais'); };
    const res = await req('POST', `/api/payments/pix/order/${orderNoKeys}`, {}, adminToken);
    expect(res.status).toBe(201);
    const payment = await res.json();
    expect(payment.provider).toBe('cajupay');
    expect(payment.external_id).toMatch(/^sim_/);
    expect(payment.qr_code.length).toBeGreaterThan(20);
  });
});

describe('CajuPay — webhook pix.payment.paid', () => {
  // Payload REAL da CajuPay (módulo 12): o ID do pagamento vem em
  // `data.object.cajupay_payment_id` — é o `payment_id` da criação.
  // `id` do envelope é o ID do *evento*, não do pagamento.
  function webhookBody(paymentId: string, type = 'pix.payment.paid', idField = 'cajupay_payment_id') {
    return {
      id: `evt-${paymentId}`,
      type,
      api_version: '2026-11-18',
      created: Math.floor(Date.now() / 1000),
      data: { object: { [idField]: paymentId, status: 'paid', amount_cents: 5500, currency: 'BRL' } },
    };
  }

  it('aprova o pagamento com o payload real (data.object.cajupay_payment_id)', async () => {
    const paymentId = uuid();
    insertPayment(paymentId, estId, orderId, 'cj-webhook-real-payload');
    cajupayMock = (url: string) => {
      expect(url).toBe('https://api.cajupay.com.br/api/payments/cj-webhook-real-payload');
      return jsonRes(200, { payment_id: 'cj-webhook-real-payload', status: 'paid' });
    };

    const body = webhookBody('cj-webhook-real-payload');
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const res = await req('POST', '/api/payments/webhook/cajupay', raw, undefined, {
      'X-CajuPay-Signature': sign(CAJU_WEBHOOK_SECRET, ts, raw),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.received).toBe(true);
    expect(data.status).toBe('approved');

    const payment = db.prepare('SELECT status FROM payments WHERE id = ?').get(paymentId) as any;
    expect(payment.status).toBe('approved');
    const order = db.prepare('SELECT payment_status, status FROM orders WHERE id = ?').get(orderId) as any;
    expect(order.payment_status).toBe('paid');
    expect(order.status).toBe('preparing');
  });

  it('aceita o fallback data.object.payment_id (payload antigo / simulador)', async () => {
    const paymentId = uuid();
    insertPayment(paymentId, estId, orderId, 'cj-webhook-fallback');
    cajupayMock = (url: string) => {
      expect(url).toBe('https://api.cajupay.com.br/api/payments/cj-webhook-fallback');
      return jsonRes(200, { payment_id: 'cj-webhook-fallback', status: 'paid' });
    };

    const body = webhookBody('cj-webhook-fallback', 'pix.payment.paid', 'payment_id');
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const res = await req('POST', '/api/payments/webhook/cajupay', raw, undefined, {
      'X-CajuPay-Signature': sign(CAJU_WEBHOOK_SECRET, ts, raw),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('approved');
    const payment = db.prepare('SELECT status FROM payments WHERE id = ?').get(paymentId) as any;
    expect(payment.status).toBe('approved');
  });

  it('não confunde o ID do evento (envelope id) com o ID do pagamento', async () => {
    const paymentId = uuid();
    insertPayment(paymentId, estId, orderId, 'cj-webhook-event-id');
    cajupayMock = () => { throw new Error('não deveria revalidar sem ID de pagamento'); };

    // data.object sem nenhum campo de ID: só o envelope tem `id` (evento).
    const body = {
      id: 'evt-cj-webhook-event-id',
      type: 'pix.payment.paid',
      api_version: '2026-11-18',
      created: Math.floor(Date.now() / 1000),
      data: { object: { status: 'paid' } },
    };
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const res = await req('POST', '/api/payments/webhook/cajupay', raw, undefined, {
      'X-CajuPay-Signature': sign(CAJU_WEBHOOK_SECRET, ts, raw),
    });
    expect(res.status).toBe(401);
    const data = await res.json();
    expect(data.status).toBe('missing_payment_id');
    const payment = db.prepare('SELECT status FROM payments WHERE id = ?').get(paymentId) as any;
    expect(payment.status).toBe('pending');
  });

  it('aprova o pagamento com assinatura válida e revalidação na API', async () => {
    const paymentId = uuid();
    insertPayment(paymentId, estId, orderId, 'cj-webhook-ok');
    cajupayMock = (url: string) => {
      expect(url).toBe('https://api.cajupay.com.br/api/payments/cj-webhook-ok');
      return jsonRes(200, { payment_id: 'cj-webhook-ok', status: 'paid' });
    };

    const body = webhookBody('cj-webhook-ok');
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const res = await req('POST', '/api/payments/webhook/cajupay', raw, undefined, {
      'X-CajuPay-Signature': sign(CAJU_WEBHOOK_SECRET, ts, raw),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.received).toBe(true);
    expect(data.status).toBe('approved');

    const payment = db.prepare('SELECT status FROM payments WHERE id = ?').get(paymentId) as any;
    expect(payment.status).toBe('approved');
    const order = db.prepare('SELECT payment_status, status FROM orders WHERE id = ?').get(orderId) as any;
    expect(order.payment_status).toBe('paid');
    expect(order.status).toBe('preparing');
  });

  it('rejeita assinatura inválida com 401 e não aprova', async () => {
    const paymentId = uuid();
    insertPayment(paymentId, estId, orderId, 'cj-webhook-bad-sig');
    cajupayMock = () => { throw new Error('não deveria revalidar com assinatura inválida'); };

    const body = webhookBody('cj-webhook-bad-sig');
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const res = await req('POST', '/api/payments/webhook/cajupay', raw, undefined, {
      'X-CajuPay-Signature': sign('cwhsec_errado', ts, raw),
    });
    expect(res.status).toBe(401);
    const payment = db.prepare('SELECT status FROM payments WHERE id = ?').get(paymentId) as any;
    expect(payment.status).toBe('pending');
  });

  it('rejeita timestamp fora da tolerância de 5 minutos (replay)', async () => {
    const paymentId = uuid();
    insertPayment(paymentId, estId, orderId, 'cj-webhook-stale');
    cajupayMock = () => { throw new Error('não deveria revalidar com timestamp expirado'); };

    const body = webhookBody('cj-webhook-stale');
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000) - 3600;
    const res = await req('POST', '/api/payments/webhook/cajupay', raw, undefined, {
      'X-CajuPay-Signature': sign(CAJU_WEBHOOK_SECRET, ts, raw),
    });
    expect(res.status).toBe(401);
    const payment = db.prepare('SELECT status FROM payments WHERE id = ?').get(paymentId) as any;
    expect(payment.status).toBe('pending');
  });

  it('rejeita webhook sem segredo configurado no estabelecimento', async () => {
    const paymentId = uuid();
    insertPayment(paymentId, estNoWebhookSecretId, null, 'cj-webhook-no-secret');
    cajupayMock = () => { throw new Error('não deveria revalidar sem segredo'); };

    const body = webhookBody('cj-webhook-no-secret');
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const res = await req('POST', '/api/payments/webhook/cajupay', raw, undefined, {
      'X-CajuPay-Signature': sign(CAJU_WEBHOOK_SECRET, ts, raw),
    });
    expect(res.status).toBe(401);
  });

  it('não aprova quando a revalidação diz que ainda está pendente', async () => {
    const paymentId = uuid();
    insertPayment(paymentId, estId, orderId, 'cj-webhook-still-pending');
    cajupayMock = () => jsonRes(200, { payment_id: 'cj-webhook-still-pending', status: 'pending' });

    const body = webhookBody('cj-webhook-still-pending');
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const res = await req('POST', '/api/payments/webhook/cajupay', raw, undefined, {
      'X-CajuPay-Signature': sign(CAJU_WEBHOOK_SECRET, ts, raw),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('pending');
    const payment = db.prepare('SELECT status FROM payments WHERE id = ?').get(paymentId) as any;
    expect(payment.status).toBe('pending');
  });
});

describe('CajuPay — webhook pix.payment.refunded', () => {
  function refundBody(externalId: string) {
    return {
      id: `evt-refund-${externalId}`,
      type: 'pix.payment.refunded',
      api_version: '2026-11-18',
      created: Math.floor(Date.now() / 1000),
      data: { object: { cajupay_payment_id: externalId, status: 'refunded', amount_cents: 5500, currency: 'BRL' } },
    };
  }

  async function postRefund(externalId: string) {
    const raw = JSON.stringify(refundBody(externalId));
    const ts = Math.floor(Date.now() / 1000);
    return req('POST', '/api/payments/webhook/cajupay', raw, undefined, {
      'X-CajuPay-Signature': sign(CAJU_WEBHOOK_SECRET, ts, raw),
    });
  }

  it('marca refunded um pagamento já aprovado (pago e depois reembolsado)', async () => {
    const paymentId = uuid();
    insertPayment(paymentId, estId, orderId, 'cj-refund-after-paid');
    db.prepare("UPDATE payments SET status = 'approved', paid_at = datetime('now') WHERE id = ?").run(paymentId);
    cajupayMock = () => { throw new Error('refund não precisa revalidar na API'); };

    const res = await postRefund('cj-refund-after-paid');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.received).toBe(true);
    expect(data.status).toBe('refunded');
    const payment = db.prepare('SELECT status FROM payments WHERE id = ?').get(paymentId) as any;
    expect(payment.status).toBe('refunded');
  });

  it('marca refunded um pagamento ainda pendente', async () => {
    const paymentId = uuid();
    insertPayment(paymentId, estId, orderId, 'cj-refund-pending');
    cajupayMock = () => { throw new Error('refund não precisa revalidar na API'); };

    const res = await postRefund('cj-refund-pending');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('refunded');
    const payment = db.prepare('SELECT status FROM payments WHERE id = ?').get(paymentId) as any;
    expect(payment.status).toBe('refunded');
  });
});

describe('CajuPay — reconciliação por polling', () => {
  it('aprova pagamento pendente quando o GET retorna paid', async () => {
    const paymentId = uuid();
    insertPayment(paymentId, estId, orderId, 'cj-reconcile-paid');
    // Despacha por URL: outros pendentes do arquivo ficam pendentes.
    cajupayMock = (url: string) => {
      if (url.endsWith('/cj-reconcile-paid')) return jsonRes(200, { payment_id: 'cj-reconcile-paid', status: 'paid' });
      return jsonRes(200, { payment_id: 'outro', status: 'pending' });
    };

    const result = await reconcilePendingCajuPayPayments();
    expect(result.checked).toBeGreaterThanOrEqual(1);
    expect(result.approved).toBeGreaterThanOrEqual(1);
    const payment = db.prepare('SELECT status FROM payments WHERE id = ?').get(paymentId) as any;
    expect(payment.status).toBe('approved');
  });

  it('mantém pendente quando o GET retorna pending', async () => {
    const paymentId = uuid();
    insertPayment(paymentId, estId, orderId, 'cj-reconcile-pending');
    cajupayMock = () => jsonRes(200, { payment_id: 'cj-reconcile-pending', status: 'pending' });

    const result = await reconcilePendingCajuPayPayments();
    expect(result.checked).toBeGreaterThanOrEqual(1);
    const payment = db.prepare('SELECT status FROM payments WHERE id = ?').get(paymentId) as any;
    expect(payment.status).toBe('pending');
  });
});

describe('B7 — cobrança pública exige o token do pedido (via header)', () => {
  it('aceita o token via header X-Order-Token', async () => {
    cajupayMock = () => jsonRes(201, {
      payment_id: 'cj-public-header',
      pix_copy_paste: '00020126580014BR.GOV.BCB.PIX0136cj-public-header52040000530398654055.005802BR5913BAR TESTE6009SAO PAULO62070503***6304',
      pix_qr_code: 'aGVsbG8tcXItY29kZQ==',
      status: 'pending',
    });
    const res = await req('POST', `/api/payments/public/pix/order/${orderId}`, {
      payer_name: 'Cliente Totem',
    }, undefined, { 'X-Order-Token': 'tok-caju-123' });
    expect(res.status).toBe(201);
    const payment = await res.json();
    expect(payment.provider).toBe('cajupay');
    expect(payment.external_id).toBe('cj-public-header');
  });

  it('recusa sem token e com token errado', async () => {
    const noToken = await req('POST', `/api/payments/public/pix/order/${orderId}`, { payer_name: 'Cliente Totem' });
    expect(noToken.status).toBe(401);
    const wrong = await req('POST', `/api/payments/public/pix/order/${orderId}`, { payer_name: 'Cliente Totem' }, undefined, { 'X-Order-Token': 'errado' });
    expect(wrong.status).toBe(401);
  });
});
