import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { authMiddleware, roleGuard } from '../middleware/auth.js';
import { validate, schemas } from '../lib/validate.js';
import * as paymentService from '../services/payments/service.js';
import db from '../db/schema.js';
import { listProviderConfigs, saveProviderConfig, isPaymentProvider } from '../services/payments/providers.js';

// Roteador público para webhooks
export const paymentWebhookRouter = Router();

paymentWebhookRouter.post('/mercadopago', async (req: Request, res: Response) => {
  try {
    const result = await paymentService.handleMercadoPagoWebhook(req.query, req.body);
    res.status(200).json({ received: true, ...result });
  } catch (err: any) {
    res.status(200).json({ received: true, error: err.message });
  }
});

paymentWebhookRouter.get('/mercadopago', async (req: Request, res: Response) => {
  // Mercado Pago testa endpoints enviando GET
  res.status(200).send('OK');
});

// Roteador público para Totem e Cardápio Digital (sem login prévio)
export const publicPaymentRouter = Router();

/**
 * B7 (pentest): a cobrança PIX pública exige o token efêmero do pedido,
 * emitido na criação do pedido no totem (POST /api/kiosk/orders) e
 * devolvido na resposta. Sem ele, qualquer UUID conhecido gerava cobrança
 * com as credenciais do tenant (spam de QRs). Token via header
 * X-Order-Token ou corpo payment_token; comparação em tempo constante.
 * Pedidos sem token (criados por outras vias / legados) também são
 * recusados — a cobrança pública só existe para o fluxo do totem.
 */
publicPaymentRouter.post('/pix/order/:id', validate(schemas.createPixCharge), async (req: Request, res: Response) => {
  try {
    const order = db.prepare('SELECT establishment_id, payment_token FROM orders WHERE id = ?').get(req.params.id) as any;
    if (!order) {
      res.status(404).json({ error: 'Pedido não encontrado' });
      return;
    }

    const provided = String(req.headers['x-order-token'] || req.body.payment_token || '');
    const expected = String(order.payment_token || '');
    let tokenOk = false;
    if (provided && expected && provided.length === expected.length) {
      try {
        tokenOk = crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
      } catch {
        tokenOk = false;
      }
    }
    if (!tokenOk) {
      res.status(401).json({ error: 'Token de pagamento do pedido obrigatório' });
      return;
    }

    const payment = await paymentService.createPixCharge({
      establishmentId: order.establishment_id,
      orderId: req.params.id,
      payer: {
        name: req.body.payer_name,
        email: req.body.payer_email,
        cpf: req.body.payer_cpf,
      },
    });

    res.status(201).json(payment);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

publicPaymentRouter.get('/status/:id', (req: Request, res: Response) => {
  const payment = paymentService.getPaymentById(req.params.id);
  if (!payment) {
    res.status(404).json({ error: 'Pagamento não encontrado' });
    return;
  }
  res.json({
    id: payment.id,
    status: payment.status,
    amount: payment.amount,
    paid_at: payment.paid_at,
    expires_at: payment.expires_at,
  });
});

// Roteador autenticado para equipe e administração
const router = Router();
router.use(authMiddleware);

// Obter configurações de gateway
router.get('/settings', roleGuard('admin', 'manager'), (req: Request, res: Response) => {
  const settings = paymentService.getPaymentSettings(req.user!.establishment_id);
  res.json(settings || { provider: 'mercadopago', active: 1 });
});

// Salvar credenciais de gateway
router.put('/settings', roleGuard('admin'), validate(schemas.paymentSettings), (req: Request, res: Response) => {
  try {
    const updated = paymentService.savePaymentSettings(req.user!.establishment_id, req.body);
    res.json({ success: true, settings: updated });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Catálogo de provedores (5+ meios) e status honesto de homologação
router.get('/providers', roleGuard('admin', 'manager'), (req: Request, res: Response) => {
  res.json(listProviderConfigs(req.user!.establishment_id));
});

router.put('/providers/:provider', roleGuard('admin'), (req: Request, res: Response) => {
  const provider = String(req.params.provider);
  if (!isPaymentProvider(provider)) { res.status(400).json({ error: 'Provedor desconhecido' }); return; }
  const { credentials, public_key, webhook_secret, active } = req.body || {};
  if (credentials !== undefined && (typeof credentials !== 'object' || credentials === null || Array.isArray(credentials))) {
    res.status(400).json({ error: 'credentials deve ser um objeto' }); return;
  }
  const saved = saveProviderConfig(req.user!.establishment_id, provider, { credentials, public_key, webhook_secret, active });
  res.json({ success: true, provider: saved });
});

// Gerar PIX para comanda de mesa
router.post('/pix/table/:id', roleGuard('admin', 'manager', 'cashier', 'waiter', 'attendant'), validate(schemas.createPixCharge), async (req: Request, res: Response) => {
  try {
    const payment = await paymentService.createPixCharge({
      establishmentId: req.user!.establishment_id,
      tableOrderId: req.params.id,
      payer: {
        name: req.body.payer_name,
        email: req.body.payer_email,
        cpf: req.body.payer_cpf,
      },
    });
    res.status(201).json(payment);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Gerar PIX para pedido (PDV/balcão — pedido criado pela equipe)
router.post('/pix/order/:id', roleGuard('admin', 'manager', 'cashier', 'waiter', 'attendant'), validate(schemas.createPixCharge), async (req: Request, res: Response) => {
  try {
    const payment = await paymentService.createPixCharge({
      establishmentId: req.user!.establishment_id,
      orderId: req.params.id,
      payer: {
        name: req.body.payer_name,
        email: req.body.payer_email,
        cpf: req.body.payer_cpf,
      },
    });
    res.status(201).json(payment);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Listar histórico de pagamentos
router.get('/history', roleGuard('admin', 'manager'), (req: Request, res: Response) => {
  const limit = Math.min(Number(req.query.limit) || 50, 100);
  const offset = Number(req.query.offset) || 0;
  const list = paymentService.listPayments(req.user!.establishment_id, limit, offset);
  res.json(list);
});

// Simular confirmação de pagamento (útil em homologação e testes)
router.post('/simulate-approval/:id', roleGuard('admin', 'manager'), async (req: Request, res: Response) => {
  if (process.env.NODE_ENV === 'production') {
    res.status(404).json({ error: 'Rota não encontrada' });
    return;
  }
  try {
    const payment = paymentService.getPaymentById(req.params.id);
    if (!payment || payment.establishment_id !== req.user!.establishment_id) {
      res.status(404).json({ error: 'Pagamento não encontrado' });
      return;
    }
    const updated = await paymentService.processPaymentApproved(payment.id, { simulation: true });
    res.json({ success: true, payment: updated });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

export default router;
