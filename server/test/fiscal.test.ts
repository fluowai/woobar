import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import bcrypt from 'bcryptjs';
import { v4 as uuid } from 'uuid';
import app from '../src/app.js';
import db, { initDatabase } from '../src/db/schema.js';
import { buildDanfeDocument, buildDanfeEscpos, formatChaveAcesso, saveFiscalSettings, getRawFiscalSettings, mapFiscalTaxGroup, DEFAULT_ICMS_RATE } from '../src/services/fiscal.js';

let server: http.Server;
let base: string;

const estId = uuid();
const otherEstId = uuid();
const adminId = uuid();
const waiterId = uuid();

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
  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(estId, 'Bar Fiscal Teste', 'bar-fiscal-teste');
  db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(otherEstId, 'Bar Outro Fiscal', 'bar-outro-fiscal');

  db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)')
    .run(adminId, estId, 'Admin Fiscal', 'admin@fiscal.test', bcrypt.hashSync('Senha123', 10), 'admin');
  db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)')
    .run(waiterId, estId, 'Garçom Fiscal', 'waiter@fiscal.test', bcrypt.hashSync('Senha123', 10), 'waiter');

  server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => new Promise<void>(resolve => {
  server.close(() => resolve());
}));

describe('Módulo Fiscal NFC-e (/api/fiscal)', () => {
  it('rejeita acesso a /api/fiscal/settings sem autenticação', async () => {
    const res = await req('GET', '/api/fiscal/settings');
    expect(res.status).toBe(401);
  });

  it('bloqueia garçom de acessar configurações fiscais', async () => {
    const waiterToken = await login('waiter@fiscal.test', 'Senha123');
    const res = await req('GET', '/api/fiscal/settings', undefined, waiterToken);
    expect(res.status).toBe(403);
  });

  it('permite admin consultar e salvar configurações fiscais', async () => {
    const adminToken = await login('admin@fiscal.test', 'Senha123');

    // Inicialmente vazio
    const getRes1 = await req('GET', '/api/fiscal/settings', undefined, adminToken);
    expect(getRes1.status).toBe(200);

    // Salva configurações
    const savePayload = {
      environment: 2,
      company_name: 'BAR TESTE LTDA',
      fantasy_name: 'WOOBAR TESTE',
      cnpj: '12.345.678/0001-90',
      ie: '123456789',
      crt: 1,
      uf: 'SP',
      ibge_code: 3550308,
      city: 'São Paulo',
      street: 'Av Paulista',
      number: '1000',
      neighborhood: 'Bela Vista',
      zip_code: '01310-100',
      csc: 'TOKEN_CSC_HOMOLOGACAO',
      csc_id: '000001',
      cert_pfx_base64: 'MII...MOCK_CERTIFICADO...',
      cert_password: 'senha_secreta_a1',
      serie: 1,
    };

    const putRes = await req('PUT', '/api/fiscal/settings', savePayload, adminToken);
    expect(putRes.status).toBe(200);
    const putData = await putRes.json();
    expect(putData.success).toBe(true);

    // Consulta e confirma que senha e base64 não são expostos
    const getRes2 = await req('GET', '/api/fiscal/settings', undefined, adminToken);
    expect(getRes2.status).toBe(200);
    const settings = await getRes2.json();
    expect(settings.company_name).toBe('BAR TESTE LTDA');
    expect(settings.cnpj).toBe('12345678000190');
    expect(settings.has_certificate).toBe(true);
    expect(settings.cert_password).toBe('***');
    expect(settings.cert_pfx_base64).toBe('***');
  });

  it('valida campos obrigatórios ao atualizar configurações fiscais', async () => {
    const adminToken = await login('admin@fiscal.test', 'Senha123');
    const invalidPayload = {
      company_name: 'X', // Muito curto
      cnpj: '123', // Inválido
    };
    const res = await req('PUT', '/api/fiscal/settings', invalidPayload, adminToken);
    expect(res.status).toBe(400);
  });

  it('rejeita emissão de pedido inexistente ou de outro estabelecimento', async () => {
    const adminToken = await login('admin@fiscal.test', 'Senha123');
    const res = await req('POST', `/api/fiscal/emit-order/${uuid()}`, {}, adminToken);
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain('não encontrado');
  });

  describe('grupo de imposto por CRT (mapFiscalTaxGroup)', () => {
    it('CRT 1 (Simples) usa CSOSN do produto, default 102, sem CST', () => {
      expect(mapFiscalTaxGroup(1, { csosn: '102' }, 37)).toEqual({ csosn: '102' });
      expect(mapFiscalTaxGroup(1, {}, 37)).toEqual({ csosn: '102' });
      expect(mapFiscalTaxGroup(1, { csosn: '500', cst: '00', icms_rate: 17 }, 37)).toEqual({ csosn: '500' });
    });

    it('CRT 2 (Simples — excesso de sublimite) também usa CSOSN', () => {
      expect(mapFiscalTaxGroup(2, { csosn: '102' }, 37)).toEqual({ csosn: '102' });
    });

    it('CRT 3 (Regime Normal) usa CST + ICMS, nunca CSOSN', () => {
      const group = mapFiscalTaxGroup(3, { csosn: '102', cst: '00', icms_rate: 17 }, 37);
      expect(group).toEqual({ cst: '00', mod_bc: '3', v_bc: 37, p_icms: 17, v_icms: 6.29 });
      expect(group).not.toHaveProperty('csosn');
    });

    it('CRT 3 usa CST e alíquota do produto quando informados', () => {
      expect(mapFiscalTaxGroup(3, { cst: '10', icms_rate: 12 }, 100))
        .toEqual({ cst: '10', mod_bc: '3', v_bc: 100, p_icms: 12, v_icms: 12 });
    });

    it('CRT 3 com produto sem dados fiscais usa CST 00 + alíquota padrão SC 17%', () => {
      expect(DEFAULT_ICMS_RATE).toBe(17);
      expect(mapFiscalTaxGroup(3, {}, 100))
        .toEqual({ cst: '00', mod_bc: '3', v_bc: 100, p_icms: 17, v_icms: 17 });
    });
  });

  describe('emissão por CRT (payload enviado ao sidecar)', () => {
    const realFetch = globalThis.fetch;
    const baseSettings = {
      environment: 2,
      company_name: 'BAR CRT TESTE LTDA',
      fantasy_name: 'BAR CRT',
      cnpj: '12.345.678/0001-90',
      ie: '123456789',
      uf: 'SC',
      ibge_code: 4204608,
      city: 'Criciúma',
      street: 'Rua Celestina Zilli Rovaris',
      number: '311',
      neighborhood: 'Centro',
      zip_code: '88802-210',
      csc: 'TOKEN_CSC_HOMOLOGACAO',
      csc_id: '000001',
      cert_pfx_base64: 'MII...MOCK_CERTIFICADO...',
      cert_password: 'senha_secreta_a1',
      serie: 1,
    };

    function stubSidecar(captured: any[]) {
      globalThis.fetch = (async (input: any, init?: any) => {
        const url = String(typeof input === 'string' ? input : input.url);
        if (url.includes('/nfce/emitir')) {
          captured.push(JSON.parse(String(init?.body || '{}')));
          return new Response(JSON.stringify({
            status: 'autorizada', codigo: '100', motivo: 'Autorizado o uso da NF-e',
            chave: '35261204037752000188650010000000011000000001',
            protocolo: '135260000000001', xml: '<procNFe/>', qrcode: 'https://example/qr',
            ambiente: 2,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return realFetch(input, init);
      }) as typeof fetch;
    }

    function setupEmitEstablishment(crt: number) {
      const eId = uuid();
      const aId = uuid();
      const pId = uuid();
      const oId = uuid();
      db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(eId, `Bar CRT ${crt}`, `bar-crt-${crt}-${eId.slice(0, 8)}`);
      db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)')
        .run(aId, eId, 'Admin CRT', `admin-crt${crt}-${eId.slice(0, 8)}@fiscal.test`, bcrypt.hashSync('Senha123', 10), 'admin');
      db.prepare(`INSERT INTO products (id, establishment_id, name, price, ncm, cfop, csosn, cst, icms_rate, origin, unit)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(pId, eId, 'Chopp Pilsen 500ml', 18.5, '22030000', '5102', '102', '00', 17, 0, 'UN');
      db.prepare(`INSERT INTO orders (id, establishment_id, customer_name, items_json, total, payment_method, status)
        VALUES (?,?,?,?,?,?,?)`).run(oId, eId, 'Cliente CRT', JSON.stringify([
        { product_id: pId, name: 'Chopp Pilsen 500ml', quantity: 2, price: 18.5, total: 37 },
      ]), 37, 'money', 'pending');
      saveFiscalSettings(eId, { ...baseSettings, crt });
      return { eId, oId, adminEmail: `admin-crt${crt}-${eId.slice(0, 8)}@fiscal.test` };
    }

    it('CRT 3 envia CST + ICMS ao sidecar (sem CSOSN)', async () => {
      const { eId, oId, adminEmail } = setupEmitEstablishment(3);
      const captured: any[] = [];
      stubSidecar(captured);
      try {
        const adminToken = await login(adminEmail, 'Senha123');
        const res = await req('POST', `/api/fiscal/emit-order/${oId}`, {}, adminToken);
        expect(res.status).toBe(201);
        const invoice = await res.json();
        expect(invoice.status).toBe('autorizada');
        expect(captured).toHaveLength(1);
        expect(captured[0].empresa.crt).toBe(3);
        const item = captured[0].nota.itens[0];
        expect(item.cst).toBe('00');
        expect(item.mod_bc).toBe('3');
        expect(item.v_bc).toBe(37);
        expect(item.p_icms).toBe(17);
        expect(item.v_icms).toBe(6.29);
        expect(item).not.toHaveProperty('csosn');
        const saved = db.prepare('SELECT * FROM fiscal_invoices WHERE id = ?').get(invoice.id) as any;
        expect(saved.status).toBe('autorizada');
        expect(saved.establishment_id).toBe(eId);
      } finally {
        globalThis.fetch = realFetch;
      }
    });

    it('CRT 1 envia CSOSN ao sidecar (sem CST) — Simples não quebra', async () => {
      const { eId, oId, adminEmail } = setupEmitEstablishment(1);
      const captured: any[] = [];
      stubSidecar(captured);
      try {
        const adminToken = await login(adminEmail, 'Senha123');
        const res = await req('POST', `/api/fiscal/emit-order/${oId}`, {}, adminToken);
        expect(res.status).toBe(201);
        const invoice = await res.json();
        expect(invoice.status).toBe('autorizada');
        expect(captured).toHaveLength(1);
        expect(captured[0].empresa.crt).toBe(1);
        const item = captured[0].nota.itens[0];
        expect(item.csosn).toBe('102');
        expect(item).not.toHaveProperty('cst');
        expect(item).not.toHaveProperty('p_icms');
        const saved = db.prepare('SELECT * FROM fiscal_invoices WHERE id = ?').get(invoice.id) as any;
        expect(saved.establishment_id).toBe(eId);
      } finally {
        globalThis.fetch = realFetch;
      }
    });
  });

  it('formata chave de acesso e monta documento DANFE NFC-e com QR Code', () => {
    const chave = '35261012345678000190650010000001231000001234';
    const formatted = formatChaveAcesso(chave);
    expect(formatted).toBe('3526 1012 3456 7800 0190 6500 1000 0001 2310 0000 1234');

    const mockInvoice: any = {
      id: uuid(),
      establishment_id: estId,
      serie: 1,
      number: 123,
      status: 'autorizada',
      ch_nfe: chave,
      protocol: '135260000000001',
      total: 45.0,
      environment: 2,
      qrcode_url: 'https://www.sefaz.sp.gov.br/nfce/qrcode?p=35261012345678000190650010000001231000001234|2|2|1|token',
      items_json: JSON.stringify([
        { descricao: 'Chopp Pilsen 500ml', quantidade: 2, valor_unitario: 15.0, valor_total: 30.0, unidade: 'UN' },
        { descricao: 'Porção Batata Frita', quantidade: 1, valor_unitario: 15.0, valor_total: 15.0, unidade: 'UN' },
      ]),
      payments_json: JSON.stringify([{ forma: '17', valor: 45.0 }]),
      customer_cpf: '12345678900',
    };

    const doc = buildDanfeDocument(mockInvoice, 'Bar Fiscal Teste');
    expect(doc.establishment).toBe('Bar Fiscal Teste');
    expect(doc.title).toBe('COMPROVANTE FISCAL');
    expect(doc.qrValue).toContain('https://www.sefaz.sp.gov.br/nfce/qrcode');
    expect(doc.lines?.some(l => l.label.includes('HOMOLOGAÇÃO'))).toBe(true);
    expect(doc.lines?.some(l => l.value?.includes('R$ 45.00'))).toBe(true);

    const escposBuffer = buildDanfeEscpos(mockInvoice, 'Bar Fiscal Teste');
    expect(escposBuffer.length).toBeGreaterThan(100);
  });

  it('DDL de fiscal_settings nasce sem defaults de exemplo fiscal (SP/3550308/São Paulo)', () => {
    const cols = db.prepare('PRAGMA table_info(fiscal_settings)').all() as Array<{ name: string; dflt_value: unknown }>;
    for (const name of ['uf', 'ibge_code', 'city']) {
      expect(cols.find(c => c.name === name)?.dflt_value).toBeNull();
    }
    const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'fiscal_settings'").get() as { sql: string };
    expect(sql).not.toContain('3550308');
    expect(sql).not.toContain("'SP'");
    expect(sql).not.toContain('São Paulo');
  });

  it('não injeta SP/São Paulo/3550308 ao salvar com UF/cidade/IBGE em branco', () => {
    const blankEstId = uuid();
    db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(blankEstId, 'Bar Branco', 'bar-branco');

    // Campos em branco como strings vazias (formato que o front envia)
    saveFiscalSettings(blankEstId, {
      company_name: 'BAR BRANCO LTDA',
      cnpj: '12345678000190',
      ie: '123',
      uf: '',
      ibge_code: '',
      city: '',
      street: 'Rua X',
      number: '1',
      neighborhood: 'Centro',
      zip_code: '88000000',
      csc: 'CSC',
      csc_id: '1',
    });
    const raw = getRawFiscalSettings(blankEstId);
    expect(raw.uf).toBe('');
    expect(raw.ibge_code).toBeNull();
    expect(raw.city).toBe('');

    // Campos ausentes (undefined) também não viram SP
    const missingEstId = uuid();
    db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(missingEstId, 'Bar Ausente', 'bar-ausente');
    saveFiscalSettings(missingEstId, {
      company_name: 'BAR AUSENTE LTDA',
      cnpj: '12345678000190',
      ie: '123',
      street: 'Rua Y',
      number: '2',
      neighborhood: 'Centro',
      zip_code: '88000000',
      csc: 'CSC',
      csc_id: '1',
    });
    const rawMissing = getRawFiscalSettings(missingEstId);
    expect(rawMissing.uf).toBe('');
    expect(rawMissing.ibge_code).toBeNull();
    expect(rawMissing.city).toBe('');
  });

  it('limpa UF/cidade/IBGE ao atualizar com campos em branco, sem re-injetar SP', () => {
    const updateEstId = uuid();
    db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(updateEstId, 'Bar Floripa', 'bar-floripa');

    saveFiscalSettings(updateEstId, {
      company_name: 'BAR FLORIPA LTDA',
      cnpj: '12345678000190',
      ie: '123',
      uf: 'SC',
      ibge_code: 4205407,
      city: 'Florianópolis',
      street: 'Rua Z',
      number: '3',
      neighborhood: 'Centro',
      zip_code: '88000000',
      csc: 'CSC',
      csc_id: '1',
    });
    let raw = getRawFiscalSettings(updateEstId);
    expect(raw.uf).toBe('SC');
    expect(raw.ibge_code).toBe(4205407);
    expect(raw.city).toBe('Florianópolis');

    // Atualização parcial com os três campos em branco: limpa, não injeta SP
    saveFiscalSettings(updateEstId, { uf: '', ibge_code: null, city: '' });
    raw = getRawFiscalSettings(updateEstId);
    expect(raw.uf).toBe('');
    expect(raw.ibge_code).toBeNull();
    expect(raw.city).toBe('');
    // Demais campos são preservados pelo merge
    expect(raw.company_name).toBe('BAR FLORIPA LTDA');
    expect(raw.cnpj).toBe('12345678000190');
  });

  it('API rejeita UF/cidade/IBGE em branco em vez de injetar SP', async () => {
    const adminToken = await login('admin@fiscal.test', 'Senha123');
    const res = await req('PUT', '/api/fiscal/settings', {
      environment: 2,
      company_name: 'BAR TESTE LTDA',
      cnpj: '12.345.678/0001-90',
      ie: '123456789',
      uf: '',
      city: '',
      street: 'Av Paulista',
      number: '1000',
      neighborhood: 'Bela Vista',
      zip_code: '01310-100',
      csc: 'TOKEN_CSC_HOMOLOGACAO',
      csc_id: '000001',
    }, adminToken);
    expect(res.status).toBe(400);

    // Nada foi sobrescrito: seguem os valores explícitos salvos antes
    const getRes = await req('GET', '/api/fiscal/settings', undefined, adminToken);
    expect(getRes.status).toBe(200);
    const settings = await getRes.json();
    expect(settings.company_name).toBe('BAR TESTE LTDA');
    expect(settings.uf).toBe('SP');
    expect(settings.ibge_code).toBe(3550308);
    expect(settings.city).toBe('São Paulo');
  });

  it('migration remove os defaults de exemplo de uma tabela legada sem alterar os dados', () => {
    const legacyEstId = uuid();
    db.prepare('INSERT INTO establishments (id, name, slug) VALUES (?,?,?)').run(legacyEstId, 'Bar Legado', 'bar-legado');

    // Recria a tabela com o DDL antigo (pré-fix #8 da PR #1) e uma linha legada
    db.exec('DROP TABLE IF EXISTS fiscal_settings');
    db.exec(`CREATE TABLE fiscal_settings (
      establishment_id TEXT PRIMARY KEY REFERENCES establishments(id),
      environment INTEGER DEFAULT 2,
      company_name TEXT,
      fantasy_name TEXT,
      cnpj TEXT,
      ie TEXT,
      crt INTEGER DEFAULT 1,
      uf TEXT DEFAULT 'SP',
      ibge_code INTEGER DEFAULT 3550308,
      city TEXT DEFAULT 'São Paulo',
      street TEXT,
      number TEXT,
      complement TEXT,
      neighborhood TEXT,
      zip_code TEXT,
      phone TEXT,
      csc TEXT,
      csc_id TEXT,
      cert_pfx_base64 TEXT,
      cert_password TEXT,
      serie INTEGER DEFAULT 1,
      last_number INTEGER DEFAULT 0,
      auto_emit_on_closing INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT (datetime('now'))
    )`);
    db.prepare(`INSERT INTO fiscal_settings
      (establishment_id, environment, company_name, cnpj, ie, crt, uf, ibge_code, city, street, number, neighborhood, zip_code, csc, csc_id, serie, last_number, auto_emit_on_closing)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      legacyEstId, 2, 'BAR LEGADO LTDA', '12345678000190', '123', 1, 'SP', 3550308, 'São Paulo',
      'Av Paulista', '1000', 'Bela Vista', '01310100', 'CSC', '1', 1, 0, 0,
    );

    // Sanidade: os defaults legados existem antes da migration
    const before = db.prepare('PRAGMA table_info(fiscal_settings)').all() as Array<{ name: string; dflt_value: unknown }>;
    expect(before.find(c => c.name === 'uf')?.dflt_value).toBe("'SP'");
    expect(before.find(c => c.name === 'ibge_code')?.dflt_value).toBe('3550308');

    initDatabase();

    // Defaults removidos...
    const after = db.prepare('PRAGMA table_info(fiscal_settings)').all() as Array<{ name: string; dflt_value: unknown }>;
    for (const name of ['uf', 'ibge_code', 'city']) {
      expect(after.find(c => c.name === name)?.dflt_value).toBeNull();
    }
    const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'fiscal_settings'").get() as { sql: string };
    expect(sql).not.toContain('3550308');
    expect(sql).not.toContain("'SP'");
    expect(sql).not.toContain('São Paulo');

    // ...mas os valores da linha legada foram preservados como dados
    const row = getRawFiscalSettings(legacyEstId);
    expect(row.uf).toBe('SP');
    expect(row.ibge_code).toBe(3550308);
    expect(row.city).toBe('São Paulo');
    expect(row.company_name).toBe('BAR LEGADO LTDA');
  });
});
