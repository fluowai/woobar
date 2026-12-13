import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { v4 as uuid } from 'uuid';
import db from '../db/schema.js';
import { authMiddleware, roleGuard } from '../middleware/auth.js';
import { validate, schemas } from '../lib/validate.js';
import { getPrinterConfig, queuePrint } from '../services/printing/service.js';
import { resolveProduct, canSetCustomPrice } from '../lib/pricing.js';
import { signCode, verifySignedCode, isSignedCode } from '../lib/signed-code.js';
import { buildTicketsPdf } from '../lib/ticket-pdf.js';
import { listConnections, sendMessage, normalizeBrazilPhone } from '../services/waha.js';
import { logger } from '../lib/logger.js';

const router = Router();
router.use(authMiddleware);

const SELL_ROLES = ['admin', 'manager', 'cashier', 'waiter', 'attendant'];
const VALIDATE_ROLES = ['admin', 'manager', 'cashier', 'door', 'waiter', 'attendant', 'kitchen', 'pantry'];

router.post('/sell', roleGuard(...SELL_ROLES), validate(schemas.sellTokens), async (req: Request, res: Response) => {
  const { items, payment_method, delivery_channel = 'print', buyer_phone, expires_hours } = req.body;
  if ((delivery_channel === 'whatsapp' || delivery_channel === 'both') && !buyer_phone) {
    res.status(400).json({ error: 'Informe o WhatsApp do comprador para entrega digital' });
    return;
  }
  const estId = req.user!.establishment_id!;
  const codes: { id: string; code: string; item_name: string; price: number }[] = [];

  const resolved: { name: string; price: number; quantity: number; type: string }[] = [];
  for (const item of items) {
    const product = resolveProduct(estId, item.product_id, item.name);
    if (product) {
      resolved.push({ name: product.name, price: Number(product.price), quantity: item.quantity || 1, type: item.type || 'token' });
    } else if (canSetCustomPrice(req.user!.role) && Number(item.price) > 0) {
      resolved.push({ name: item.name, price: Number(item.price), quantity: item.quantity || 1, type: item.type || 'token' });
    } else {
      res.status(400).json({ error: `Item fora do cardápio: ${item.name}` });
      return;
    }
  }

  const expiresAt = expires_hours ? new Date(Date.now() + expires_hours * 3600_000).toISOString() : null;
  const insert = db.prepare(`INSERT INTO bar_tokens
    (id, establishment_id, item_name, price, code, type, payment_method, delivery_channel, buyer_phone, expires_at, sold_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  db.transaction(() => {
    for (const item of resolved) {
      for (let i = 0; i < (item.quantity || 1); i++) {
        const id = uuid();
        const code = signCode({ t: 'bar_token', id, est: estId });
        insert.run(id, estId, item.name, item.price, code, item.type, payment_method, delivery_channel, buyer_phone || null, expiresAt, req.user!.id);
        codes.push({ id, code, item_name: item.name, price: item.price });
      }
    }
  })();

  const establishment = db.prepare('SELECT name FROM establishments WHERE id = ?').get(estId) as any;
  const estName = establishment?.name || 'Woobar';

  let printJobs: any[] = [];
  if (delivery_channel === 'print' || delivery_channel === 'both') {
    const config = getPrinterConfig(estId);
    printJobs = config?.enabled && config.auto_print_tokens ? await Promise.all(codes.map(code => queuePrint(estId, 'token', code.code, {
      establishment: estName, title: 'FICHA DE CONSUMO', subtitle: code.item_name, code: code.code, qrValue: code.code,
      lines: [{ label: 'Valor', value: `R$ ${Number(code.price).toFixed(2)}` }, { label: 'Pagamento', value: payment_method || 'Nao informado' }]
    }))) : [];
  }

  let whatsapp: { sent: boolean; error?: string } | null = null;
  if (delivery_channel === 'whatsapp' || delivery_channel === 'both') {
    whatsapp = await sendTokensPdfWhatsApp(estId, estName, codes, buyer_phone);
    if (whatsapp.sent) {
      const mark = db.prepare("UPDATE bar_tokens SET delivered_at = datetime('now') WHERE id = ?");
      for (const c of codes) mark.run(c.id);
    }
  }

  res.status(201).json({
    codes,
    total: codes.reduce((a, c) => a + c.price, 0),
    delivery_channel,
    print_jobs: printJobs,
    whatsapp,
    pdf_url: `/api/tokens/pdf?ids=${codes.map(c => c.id).join(',')}`,
  });
});

async function sendTokensPdfWhatsApp(estId: string, estName: string, codes: { code: string; item_name: string; price: number }[], buyerPhone: string) {
  try {
    const connections = listConnections(estId) as any[];
    const connection = connections.find(c => c.active);
    if (!connection) return { sent: false, error: 'Nenhuma instância WhatsApp conectada neste estabelecimento' };
    const pdf = buildTicketsPdf(codes.map(c => ({
      establishment: estName,
      title: 'Ficha de consumo',
      subtitle: c.item_name,
      code: c.code,
      lines: [{ label: 'Valor', value: `R$ ${Number(c.price).toFixed(2)}` }],
    })));
    await sendMessage(estId, connection.id, normalizeBrazilPhone(buyerPhone), {
      type: 'document',
      text: `Suas fichas do ${estName} chegaram. Cada QR vale uma leitura só — apresente no balcão.`,
      media: {
        mimetype: 'application/pdf',
        filename: 'fichas-woobar.pdf',
        data: pdf.toString('base64'),
      },
    });
    return { sent: true };
  } catch (error: any) {
    logger.error('Falha ao enviar PDF de fichas no WhatsApp', { error: error?.message });
    return { sent: false, error: error?.message || 'Falha no envio WhatsApp' };
  }
}

/** PDF das fichas vendidas (download/reenvio manual pelo caixa). */
router.get('/pdf', roleGuard(...SELL_ROLES, 'door'), (req: Request, res: Response) => {
  const ids = String(req.query.ids || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 100);
  if (!ids.length) { res.status(400).json({ error: 'Informe ids' }); return; }
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT * FROM bar_tokens WHERE establishment_id = ? AND id IN (${placeholders})`)
    .all(req.user!.establishment_id, ...ids) as any[];
  if (!rows.length) { res.status(404).json({ error: 'Fichas não encontradas' }); return; }
  const establishment = db.prepare('SELECT name FROM establishments WHERE id = ?').get(req.user!.establishment_id) as any;
  const pdf = buildTicketsPdf(rows.map(r => ({
    establishment: establishment?.name || 'Woobar',
    title: 'Ficha de consumo',
    subtitle: r.item_name,
    code: r.code,
    lines: [{ label: 'Valor', value: `R$ ${Number(r.price).toFixed(2)}` }, { label: 'Status', value: r.status }],
  })));
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', 'attachment; filename="fichas-woobar.pdf"');
  res.send(pdf);
});

router.get('/report', roleGuard('admin', 'manager', 'cashier'), (req: Request, res: Response) => {
  const rows = db.prepare(`
    SELECT status, delivery_channel, COUNT(*) AS qty, COALESCE(SUM(price),0) AS total
    FROM bar_tokens WHERE establishment_id = ?
    GROUP BY status, delivery_channel
  `).all(req.user!.establishment_id);
  res.json(rows);
});

router.get('/', (req: Request, res: Response) => {
  const { status } = req.query;
  let query = 'SELECT * FROM bar_tokens WHERE establishment_id = ?';
  const params: any[] = [req.user!.establishment_id];
  if (status) { query += ' AND status = ?'; params.push(status); }
  query += ' ORDER BY created_at DESC LIMIT 100';
  res.json(db.prepare(query).all(...params));
});

router.post('/validate', roleGuard(...VALIDATE_ROLES), validate(schemas.validateCode), (req: Request, res: Response) => {
  const { code } = req.body;
  // Código assinado de outro estabelecimento/tipo nunca valida aqui.
  if (isSignedCode(code)) {
    const payload = verifySignedCode(code);
    if (!payload || payload.t !== 'bar_token' || payload.est !== req.user!.establishment_id) {
      res.json({ status: 'invalid', message: 'Código inválido' });
      return;
    }
  }
  const item = db.prepare('SELECT * FROM bar_tokens WHERE code = ? AND establishment_id = ?').get(code, req.user!.establishment_id) as any;
  if (!item) { res.json({ status: 'invalid', message: 'Código não encontrado' }); return; }
  if (item.status === 'used') { res.json({ status: 'used', message: 'Código já utilizado', details: { item: item.item_name, value: `R$ ${item.price.toFixed(2)}`, timestamp: item.used_at || item.created_at } }); return; }
  if (item.expires_at && new Date(item.expires_at).getTime() <= Date.now()) {
    res.json({ status: 'expired', message: 'Código expirado' });
    return;
  }
  const consumed = db.prepare(`
    UPDATE bar_tokens
    SET status = 'used', used_at = datetime('now'), used_by = ?
    WHERE id = ? AND establishment_id = ? AND status = 'valid'
  `).run(req.user!.id, item.id, req.user!.establishment_id);
  if (consumed.changes !== 1) {
    res.json({ status: 'used', message: 'Código já utilizado' });
    return;
  }
  db.prepare('INSERT INTO audit_log (id, user_id, action, entity_type, entity_id, details_json) VALUES (?,?,?,?,?,?)')
    .run(crypto.randomUUID(), req.user!.id, 'token.redeemed', 'bar_token', item.id, JSON.stringify({ item: item.item_name, price: item.price, channel: item.delivery_channel }));
  res.json({ status: 'valid', message: 'Código Válido!', details: { item: item.item_name, value: `R$ ${item.price.toFixed(2)}` } });
});

export default router;
