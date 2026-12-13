import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { v4 as uuid } from 'uuid';
import db from '../db/schema.js';
import { authMiddleware, roleGuard } from '../middleware/auth.js';
import { validate, schemas } from '../lib/validate.js';
import { getPrinterConfig, queuePrint } from '../services/printing/service.js';
import { signCode, verifySignedCode, isSignedCode } from '../lib/signed-code.js';
import { buildTicketsPdf } from '../lib/ticket-pdf.js';
import { listConnections, sendMessage, normalizeBrazilPhone } from '../services/waha.js';
import { logger } from '../lib/logger.js';

const router = Router();
router.use(authMiddleware);

const SELL_ROLES = ['admin', 'manager', 'cashier', 'waiter', 'attendant'];
const VALIDATE_ROLES = ['admin', 'manager', 'cashier', 'door', 'waiter', 'attendant'];

router.get('/', (req: Request, res: Response) => {
  const events = db.prepare('SELECT * FROM events WHERE establishment_id = ? AND active = 1 ORDER BY date DESC').all(req.user!.establishment_id);
  const result = events.map((e: any) => {
    const tickets = db.prepare('SELECT * FROM event_tickets WHERE event_id = ?').all(e.id);
    return { ...e, tickets };
  });
  res.json(result);
});

router.post('/', roleGuard('admin', 'manager'), validate(schemas.createEvent), (req: Request, res: Response) => {
  const { title, date, time, location, image, description } = req.body;
  const id = uuid();
  db.prepare('INSERT INTO events (id, establishment_id, title, date, time, location, image, description) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, req.user!.establishment_id, title, date, time, location, image, description);
  res.status(201).json({ id, title });
});

router.post('/:id/tickets', roleGuard('admin', 'manager'), validate(schemas.createTicketType), (req: Request, res: Response) => {
  const event = db.prepare('SELECT id FROM events WHERE id = ? AND establishment_id = ?').get(req.params.id, req.user!.establishment_id);
  if (!event) { res.status(404).json({ error: 'Evento não encontrado' }); return; }
  const { name, price, available, lot_name, lot_starts_at, lot_ends_at } = req.body;
  const id = uuid();
  db.prepare('INSERT INTO event_tickets (id, event_id, name, price, available, lot_name, lot_starts_at, lot_ends_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, req.params.id, name, price, available, lot_name || null, lot_starts_at || null, lot_ends_at || null);
  res.status(201).json({ id, name, price, lot_name: lot_name || null });
});

router.post('/sell', roleGuard(...SELL_ROLES), validate(schemas.sellTickets), async (req: Request, res: Response) => {
  const { event_id, ticket_type_id, quantity, buyer_name, buyer_email, buyer_phone, promoter_id } = req.body;
  const ticket = db.prepare(`SELECT et.*, e.title event_title, e.date event_date, e.establishment_id, est.name establishment_name FROM event_tickets et
    JOIN events e ON e.id = et.event_id JOIN establishments est ON est.id = e.establishment_id WHERE et.id = ? AND e.id = ?`).get(ticket_type_id, event_id) as any;
  if (!ticket) { res.status(404).json({ error: 'Ingresso não encontrado' }); return; }
  if (ticket.establishment_id !== req.user!.establishment_id && req.user!.role !== 'superadmin' && req.user!.role !== 'mega_admin') {
    res.status(403).json({ error: 'Evento de outro estabelecimento' });
    return;
  }
  const now = Date.now();
  if (ticket.lot_starts_at && new Date(ticket.lot_starts_at).getTime() > now) {
    res.status(400).json({ error: 'Lote ainda não abriu' }); return;
  }
  if (ticket.lot_ends_at && new Date(ticket.lot_ends_at).getTime() < now) {
    res.status(400).json({ error: 'Lote encerrado' }); return;
  }
  if (promoter_id) {
    const promoter = db.prepare("SELECT id FROM users WHERE id = ? AND establishment_id = ? AND role = 'promoter' AND status = 'active'")
      .get(promoter_id, ticket.establishment_id);
    if (!promoter) { res.status(400).json({ error: 'Promotor inválido para este estabelecimento' }); return; }
  }

  const total = Math.round(Number(ticket.price) * quantity * 100) / 100;
  const saleId = uuid();
  const code = signCode({ t: 'ticket_sale', id: saleId, est: ticket.establishment_id });

  // Baixa atômica do lote: sem overselling em venda simultânea.
  const sold = db.transaction(() => {
    const dec = db.prepare('UPDATE event_tickets SET available = available - ?, sold = sold + ? WHERE id = ? AND available >= ?')
      .run(quantity, quantity, ticket_type_id, quantity);
    if (dec.changes !== 1) return false;
    db.prepare(`INSERT INTO ticket_sales
      (id, event_id, ticket_type_id, quantity, total, buyer_name, buyer_email, buyer_phone, promoter_id, code)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(saleId, event_id, ticket_type_id, quantity, total, buyer_name, buyer_email, buyer_phone || null, promoter_id || null, code);
    return true;
  })();
  if (!sold) { res.status(400).json({ error: 'Ingressos insuficientes neste lote' }); return; }

  const config = getPrinterConfig(ticket.establishment_id);
  const printJob = config?.enabled && config.auto_print_tickets ? await queuePrint(ticket.establishment_id, 'event_ticket', saleId, {
    establishment: ticket.establishment_name || 'Woobar', title: ticket.event_title, subtitle: ticket.name, code, qrValue: code,
    lines: [{ label: 'Quantidade', value: String(quantity) }, { label: 'Total', value: `R$ ${Number(total).toFixed(2)}` }, { label: 'Comprador', value: buyer_name || 'Nao informado' }]
  }) : null;

  let whatsapp: { sent: boolean; error?: string } | null = null;
  if (buyer_phone) {
    whatsapp = await sendTicketPdfWhatsApp(ticket, { saleId, code, quantity, total, buyer_name }, buyer_phone);
  }

  res.status(201).json({ id: saleId, code, total, print_job: printJob, whatsapp, pdf_url: `/api/events/sales/${saleId}/pdf` });
});

async function sendTicketPdfWhatsApp(ticket: any, sale: any, buyerPhone: string) {
  try {
    const connections = listConnections(ticket.establishment_id) as any[];
    const connection = connections.find(c => c.active);
    if (!connection) return { sent: false, error: 'Nenhuma instância WhatsApp conectada neste estabelecimento' };
    const pdf = buildTicketsPdf([{
      establishment: ticket.establishment_name || 'Woobar',
      title: ticket.event_title,
      subtitle: ticket.lot_name ? `${ticket.name} - ${ticket.lot_name}` : ticket.name,
      code: sale.code,
      lines: [
        { label: 'Quantidade', value: String(sale.quantity) },
        { label: 'Total', value: `R$ ${Number(sale.total).toFixed(2)}` },
        { label: 'Comprador', value: sale.buyer_name || 'Nao informado' },
      ],
    }]);
    await sendMessage(ticket.establishment_id, connection.id, normalizeBrazilPhone(buyerPhone), {
      type: 'document',
      text: `Seu ingresso para ${ticket.event_title} chegou. O QR vale uma leitura só na portaria.`,
      media: { mimetype: 'application/pdf', filename: 'ingresso-woobar.pdf', data: pdf.toString('base64') },
    });
    return { sent: true };
  } catch (error: any) {
    logger.error('Falha ao enviar PDF de ingresso no WhatsApp', { error: error?.message });
    return { sent: false, error: error?.message || 'Falha no envio WhatsApp' };
  }
}

router.get('/sales/:id/pdf', roleGuard(...SELL_ROLES, 'door'), (req: Request, res: Response) => {
  const sale = db.prepare(`SELECT ts.*, e.title event_title, e.establishment_id, et.name ticket_name, et.lot_name, est.name establishment_name
    FROM ticket_sales ts
    JOIN events e ON e.id = ts.event_id
    JOIN event_tickets et ON et.id = ts.ticket_type_id
    JOIN establishments est ON est.id = e.establishment_id
    WHERE ts.id = ? AND e.establishment_id = ?`).get(req.params.id, req.user!.establishment_id) as any;
  if (!sale) { res.status(404).json({ error: 'Venda não encontrada' }); return; }
  const pdf = buildTicketsPdf([{
    establishment: sale.establishment_name || 'Woobar',
    title: sale.event_title,
    subtitle: sale.lot_name ? `${sale.ticket_name} - ${sale.lot_name}` : sale.ticket_name,
    code: sale.code,
    lines: [
      { label: 'Quantidade', value: String(sale.quantity) },
      { label: 'Total', value: `R$ ${Number(sale.total).toFixed(2)}` },
      { label: 'Comprador', value: sale.buyer_name || 'Nao informado' },
      { label: 'Status', value: sale.status },
    ],
  }]);
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', 'attachment; filename="ingresso-woobar.pdf"');
  res.send(pdf);
});

/** Relatório de porta/promotor em tempo real. */
router.get('/:id/report', roleGuard('admin', 'manager', 'cashier', 'door'), (req: Request, res: Response) => {
  const event = db.prepare('SELECT id, title FROM events WHERE id = ? AND establishment_id = ?').get(req.params.id, req.user!.establishment_id) as any;
  if (!event) { res.status(404).json({ error: 'Evento não encontrado' }); return; }
  const byStatus = db.prepare('SELECT status, COUNT(*) AS sales, COALESCE(SUM(quantity),0) AS qty, COALESCE(SUM(total),0) AS total FROM ticket_sales WHERE event_id = ? GROUP BY status').all(req.params.id);
  const byPromoter = db.prepare(`SELECT ts.promoter_id, u.name AS promoter_name, COUNT(*) AS sales,
      COALESCE(SUM(ts.quantity),0) AS qty, COALESCE(SUM(ts.total),0) AS total
    FROM ticket_sales ts LEFT JOIN users u ON u.id = ts.promoter_id
    WHERE ts.event_id = ? GROUP BY ts.promoter_id`).all(req.params.id);
  const lots = db.prepare('SELECT id, name, lot_name, price, available, sold, lot_starts_at, lot_ends_at FROM event_tickets WHERE event_id = ?').all(req.params.id);
  res.json({ event, by_status: byStatus, by_promoter: byPromoter, lots });
});

router.post('/validate', roleGuard(...VALIDATE_ROLES), validate(schemas.validateCode), (req: Request, res: Response) => {
  const { code } = req.body;
  if (isSignedCode(code)) {
    const payload = verifySignedCode(code);
    if (!payload || payload.t !== 'ticket_sale' || payload.est !== req.user!.establishment_id) {
      res.json({ status: 'invalid', message: 'Ingresso inválido' });
      return;
    }
  }
  const sale = db.prepare(`SELECT ts.*, e.title event_title FROM ticket_sales ts
    JOIN events e ON e.id = ts.event_id
    WHERE ts.code = ? AND e.establishment_id = ?`)
    .get(code, req.user!.establishment_id) as any;
  if (!sale) { res.json({ status: 'invalid', message: 'Ingresso não encontrado' }); return; }
  if (sale.status !== 'valid') {
    res.json({ status: 'used', message: 'Ingresso já utilizado', details: { checked_in_at: sale.checked_in_at } });
    return;
  }
  const consumed = db.prepare(`UPDATE ticket_sales
    SET status = 'used', checked_in_at = datetime('now'), checked_in_by = ?
    WHERE id = ? AND status = 'valid'`).run(req.user!.id, sale.id);
  if (consumed.changes !== 1) {
    res.json({ status: 'used', message: 'Ingresso já utilizado' });
    return;
  }
  db.prepare('INSERT INTO audit_log (id, user_id, action, entity_type, entity_id, details_json) VALUES (?,?,?,?,?,?)')
    .run(crypto.randomUUID(), req.user!.id, 'ticket.checked_in', 'ticket_sale', sale.id, JSON.stringify({ event_id: sale.event_id, quantity: sale.quantity }));
  res.json({ status: 'valid', message: 'Ingresso Válido!', details: { event: sale.event_title, quantity: sale.quantity, buyer: sale.buyer_name } });
});

export default router;
