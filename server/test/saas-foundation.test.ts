import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import bcrypt from 'bcryptjs';
import { v4 as uuid } from 'uuid';
import app from '../src/app.js';
import db from '../src/db/schema.js';
import { buildTicketsPdf } from '../src/lib/ticket-pdf.js';
import { signCode, verifySignedCode } from '../src/lib/signed-code.js';

let server: http.Server;
let base: string;
const suffix = uuid().slice(0, 8);
const megaEmail = `mega-${suffix}@saas.test`;

const req = async (method: string, path: string, body?: any, token?: string) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
};

async function login(email: string) {
  const res = await req('POST', '/api/auth/login', { email, password: 'Senha123' });
  expect(res.status).toBe(200);
  return res.json.token as string;
}

beforeAll(async () => {
  db.prepare("INSERT INTO users (id, establishment_id, name, email, password_hash, role, status) VALUES (?, NULL, 'Mega', ?, ?, 'mega_admin', 'active')")
    .run(uuid(), megaEmail, bcrypt.hashSync('Senha123', 10));
  server = app.listen(0);
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

describe('fundação SaaS: revenda white-label e isolamento', () => {
  it('mega cria duas revendas; cada uma só enxerga os próprios restaurantes', async () => {
    const mega = await login(megaEmail);
    const mkReseller = async (name: string) => {
      const slug = `${name}-${suffix}`;
      const res = await req('POST', '/api/resellers', {
        name, slug, domain: `${slug}.example.com`, primary_color: '#ff6600', commission_pct: 20,
        admin_name: `Admin ${name}`, admin_email: `${slug}@saas.test`, admin_password: 'Senha123',
      }, mega);
      expect(res.status).toBe(201);
      return { id: res.json.id, slug, token: await login(`${slug}@saas.test`) };
    };
    const a = await mkReseller('revenda-a');
    const b = await mkReseller('revenda-b');

    const tenant = await req('POST', '/api/resellers/me/tenants', {
      name: 'Bar da Revenda A', slug: `bar-a-${suffix}`,
      admin_name: 'Dono A', admin_email: `dono-a-${suffix}@saas.test`, admin_password: 'Senha123',
    }, a.token);
    expect(tenant.status).toBe(201);

    const panelA = await req('GET', '/api/resellers/me', undefined, a.token);
    expect(panelA.status).toBe(200);
    expect(panelA.json.tenants).toHaveLength(1);
    expect(panelA.json.reseller.slug).toBe(a.slug);

    const panelB = await req('GET', '/api/resellers/me', undefined, b.token);
    expect(panelB.json.tenants).toHaveLength(0);

    // Revenda B não impersona restaurante da A nem lista usuários dele.
    const impersonate = await req('POST', `/api/resellers/me/tenants/${tenant.json.id}/impersonate`, {}, b.token);
    expect(impersonate.status).toBe(403);
    const usersB = await req('GET', '/api/users', undefined, b.token);
    expect(JSON.stringify(usersB.json)).not.toContain(`dono-a-${suffix}`);

    // Tema público resolve pelo domínio.
    const theme = await req('GET', `/api/resellers/theme?domain=${a.slug}.example.com`);
    expect(theme.status).toBe(200);
    expect(theme.json.primary_color).toBe('#ff6600');

    // Revenda não cria mega_admin nem outra revenda.
    const forbidden = await req('POST', '/api/users', {
      name: 'Xis', email: `x-${suffix}@saas.test`, password: 'Senha123', role: 'mega_admin', establishment_id: tenant.json.id,
    }, a.token);
    expect(forbidden.status, JSON.stringify(forbidden.json)).toBe(403);
  });
});

describe('cargos novos, fichas e ingressos', () => {
  it('caixa vende ficha digital, portaria valida uma vez só, PDF sai', async () => {
    const estId = uuid();
    db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estId, 'Bar Fichas', `bar-fichas-${suffix}`);
    db.prepare('INSERT INTO establishment_settings (establishment_id, name) VALUES (?,?)').run(estId, 'Bar Fichas');
    const mkUser = (role: string) => {
      const email = `${role}-${suffix}@saas.test`;
      db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role, status) VALUES (?,?,?,?,?,?,?)')
        .run(uuid(), estId, role, email, bcrypt.hashSync('Senha123', 10), role, 'active');
      return email;
    };
    db.prepare('INSERT INTO products (id, establishment_id, name, price, active) VALUES (?,?,?,?,1)').run(uuid(), estId, 'Cerveja', 12);
    const cashier = await login(mkUser('cashier'));
    const door = await login(mkUser('door'));
    const promoterEmail = mkUser('promoter');
    const promoter = db.prepare('SELECT id FROM users WHERE email = ?').get(promoterEmail) as any;

    const sell = await req('POST', '/api/tokens/sell', {
      items: [{ name: 'Cerveja', price: 12, quantity: 2 }],
      payment_method: 'pix', delivery_channel: 'whatsapp', buyer_phone: '48999998888',
    }, cashier);
    // Sem instância WhatsApp o envio falha de forma honesta, mas a venda existe.
    expect(sell.status, JSON.stringify(sell.json)).toBe(201);
    expect(sell.json.codes).toHaveLength(2);
    expect(sell.json.whatsapp.sent).toBe(false);
    const code = sell.json.codes[0].code;
    expect(verifySignedCode(code)?.est).toBe(estId);

    const pdf = await fetch(`${base}${sell.json.pdf_url}`, { headers: { Authorization: `Bearer ${cashier}` } });
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toContain('application/pdf');
    const pdfText = Buffer.from(await pdf.arrayBuffer()).toString('latin1');
    expect(pdfText.startsWith('%PDF')).toBe(true);

    const first = await req('POST', '/api/tokens/validate', { code }, door);
    expect(first.json.status).toBe('valid');
    const second = await req('POST', '/api/tokens/validate', { code }, door);
    expect(second.json.status).toBe('used');

    // Código assinado de outro estabelecimento não valida.
    const foreign = signCode({ t: 'bar_token', id: uuid(), est: uuid() });
    const foreignRes = await req('POST', '/api/tokens/validate', { code: foreign }, door);
    expect(foreignRes.json.status).toBe('invalid');

    // Ingresso com lote + promotor + check-in de portaria.
    const admin = await login(mkUser('admin'));
    const event = await req('POST', '/api/events', { title: 'Show Teste', date: '2026-12-20' }, admin);
    expect(event.status).toBe(201);
    const lot = await req('POST', `/api/events/${event.json.id}/tickets`, {
      name: 'Pista', price: 50, available: 2, lot_name: 'Lote 1',
    }, admin);
    expect(lot.status).toBe(201);
    const ticketSell = await req('POST', '/api/events/sell', {
      event_id: event.json.id, ticket_type_id: lot.json.id, quantity: 2,
      buyer_name: 'Comprador', promoter_id: promoter.id,
    }, cashier);
    expect(ticketSell.status).toBe(201);
    const oversell = await req('POST', '/api/events/sell', {
      event_id: event.json.id, ticket_type_id: lot.json.id, quantity: 1, buyer_name: 'Tarde',
    }, cashier);
    expect(oversell.status).toBe(400);

    const checkin = await req('POST', '/api/events/validate', { code: ticketSell.json.code }, door);
    expect(checkin.json.status).toBe('valid');
    const again = await req('POST', '/api/events/validate', { code: ticketSell.json.code }, door);
    expect(again.json.status).toBe('used');

    const report = await req('GET', `/api/events/${event.json.id}/report`, undefined, admin);
    expect(report.status).toBe(200);
    expect(report.json.by_promoter[0].promoter_id).toBe(promoter.id);
    expect(report.json.lots[0].sold).toBe(2);
  });

  it('catálogo de pagamentos tem 5+ provedores e marketplace não finge homologação', async () => {
    const estId = uuid();
    db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estId, 'Bar Pay', `bar-pay-${suffix}`);
    const email = `pay-admin-${suffix}@saas.test`;
    db.prepare("INSERT INTO users (id, establishment_id, name, email, password_hash, role, status) VALUES (?,?,?,?,?,'admin','active')")
      .run(uuid(), estId, 'Admin', email, bcrypt.hashSync('Senha123', 10));
    const admin = await login(email);

    const providers = await req('GET', '/api/payments/providers', undefined, admin);
    expect(providers.status).toBe(200);
    expect(providers.json.length).toBeGreaterThanOrEqual(5);
    expect(providers.json.find((p: any) => p.id === 'cielo').stage).toBe('on_demand');

    const saved = await req('PUT', '/api/payments/providers/pagbank', {
      credentials: { token: 'segredo-teste' }, public_key: 'pk-teste', active: true,
    }, admin);
    expect(saved.status).toBe(200);
    expect(saved.json.provider.configured).toBe(true);
    expect(JSON.stringify(saved.json)).not.toContain('segredo-teste');
    const stored = db.prepare("SELECT credentials_encrypted FROM payment_provider_configs WHERE establishment_id = ? AND provider = 'pagbank'").get(estId) as any;
    expect(stored.credentials_encrypted).not.toContain('segredo-teste');

    const marketplaces = await req('GET', '/api/channels/marketplaces/status', undefined, admin);
    expect(marketplaces.status).toBe(200);
    const ifood = marketplaces.json.find((m: any) => m.type === 'ifood');
    expect(ifood.live).toBe(false);
    expect(ifood.checklist.length).toBeGreaterThan(3);
  });

  it('PDF de ficha é gerado com QR vetorial', () => {
    const pdf = buildTicketsPdf([{ establishment: 'Bar', title: 'Ficha', code: 'WB1.teste.assinatura' }]);
    expect(pdf.toString('latin1').startsWith('%PDF')).toBe(true);
    expect(pdf.length).toBeGreaterThan(1000);
  });
});
