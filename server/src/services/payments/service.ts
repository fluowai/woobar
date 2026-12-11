import { v4 as uuid } from 'uuid';
import crypto from 'crypto';
import QRCode from 'qrcode';
import db from '../../db/schema.js';
import { logger } from '../../lib/logger.js';

// Tempo máximo de espera pela API do Mercado Pago. Sem timeout, um
// gateway lento/travado deixa a requisição pendente para sempre (em testes,
// estoura o timeout do Vitest; em produção, trava a criação do PIX).
// O AbortError cai no catch existente: fallback simulador fora de produção
// e `{ handled: false }` no webhook (o Mercado Pago retenta depois).
export const MERCADO_PAGO_TIMEOUT_MS = 10_000;

// CajuPay — Pix server-side (https://cajupay.com.br/docs).
// Auth: X-API-Key (gpk_…) + X-API-Secret (gsk_…), segredo só no servidor.
// Idempotency-Key obrigatório na criação. Mínimo R$ 2,00 (200 cents).
// Webhook: HMAC-SHA256(signing_secret cwhsec_…, timestamp + "." + raw_body),
// header X-CajuPay-Signature "t=<unix>,v1=<hex>"; rejeitar |now-ts| > 300 s.
export const CAJUPAY_API_BASE = 'https://api.cajupay.com.br';
export const CAJUPAY_TIMEOUT_MS = 10_000;
export const CAJUPAY_MIN_AMOUNT_CENTS = 200;
export const CAJUPAY_WEBHOOK_TOLERANCE_SECONDS = 300;
// Reconciliação por polling (a doc recomenda: webhook pode falhar).
export const CAJUPAY_RECONCILE_INTERVAL_MS = 90_000;
export const CAJUPAY_RECONCILE_MAX_AGE_HOURS = 12;

export interface PaymentSettings {
  establishment_id: string;
  provider: 'mercadopago' | 'mock' | 'cajupay';
  access_token?: string;
  public_key?: string;
  webhook_secret?: string;
  pix_key?: string;
  cajupay_api_key?: string;
  cajupay_api_secret?: string;
  cajupay_webhook_secret?: string;
  auto_approve_test: number;
  active: number;
  updated_at?: string;
}

export interface PaymentRecord {
  id: string;
  establishment_id: string;
  order_id?: string;
  table_order_id?: string;
  provider: string;
  external_id?: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'refunded';
  method: string;
  amount: number;
  qr_code?: string;
  qr_code_base64?: string;
  ticket_url?: string;
  payer_email?: string;
  payer_name?: string;
  payer_cpf?: string;
  paid_at?: string;
  expires_at?: string;
  raw_payload?: string;
  created_at?: string;
  updated_at?: string;
}

export function getPaymentSettings(establishmentId: string): PaymentSettings | null {
  const row = db.prepare('SELECT * FROM payment_settings WHERE establishment_id = ?').get(establishmentId) as any;
  if (!row) return null;
  return {
    ...row,
    has_credentials: !!row.access_token,
    has_cajupay_credentials: !!(row.cajupay_api_key && row.cajupay_api_secret),
    // Mascara tokens secretos na exibição. A API key da CajuPay (gpk_…)
    // é o identificador público, como o public_key do Mercado Pago.
    access_token: row.access_token ? '***' : undefined,
    webhook_secret: row.webhook_secret ? '***' : undefined,
    cajupay_api_secret: row.cajupay_api_secret ? '***' : undefined,
    cajupay_webhook_secret: row.cajupay_webhook_secret ? '***' : undefined,
  };
}

export function getRawPaymentSettings(establishmentId: string): any {
  return db.prepare('SELECT * FROM payment_settings WHERE establishment_id = ?').get(establishmentId);
}

export function savePaymentSettings(establishmentId: string, data: any) {
  if (process.env.NODE_ENV === 'production' && (data.provider === 'mock' || data.auto_approve_test)) {
    throw new Error('Modo mock e aprovação automática estão proibidos em produção');
  }
  const existing = db.prepare('SELECT * FROM payment_settings WHERE establishment_id = ?').get(establishmentId) as any;
  const merged = { ...existing, ...data };

  const accessToken = (data.access_token && data.access_token !== '***')
    ? data.access_token
    : existing?.access_token || '';

  const webhookSecret = (data.webhook_secret && data.webhook_secret !== '***')
    ? data.webhook_secret
    : existing?.webhook_secret || '';

  // CajuPay: o '***' devolvido pelo GET significa "manter o valor gravado".
  const cajupayApiSecret = (data.cajupay_api_secret && data.cajupay_api_secret !== '***')
    ? data.cajupay_api_secret
    : existing?.cajupay_api_secret || '';

  const cajupayWebhookSecret = (data.cajupay_webhook_secret && data.cajupay_webhook_secret !== '***')
    ? data.cajupay_webhook_secret
    : existing?.cajupay_webhook_secret || '';

  db.prepare(`
    INSERT INTO payment_settings (
      establishment_id, provider, access_token, public_key, webhook_secret,
      pix_key, cajupay_api_key, cajupay_api_secret, cajupay_webhook_secret,
      auto_approve_test, active, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(establishment_id) DO UPDATE SET
      provider=excluded.provider, access_token=excluded.access_token, public_key=excluded.public_key,
      webhook_secret=excluded.webhook_secret, pix_key=excluded.pix_key,
      cajupay_api_key=excluded.cajupay_api_key, cajupay_api_secret=excluded.cajupay_api_secret,
      cajupay_webhook_secret=excluded.cajupay_webhook_secret,
      auto_approve_test=excluded.auto_approve_test, active=excluded.active,
      updated_at=datetime('now')
  `).run(
    establishmentId,
    merged.provider || 'mercadopago',
    accessToken,
    merged.public_key || '',
    webhookSecret,
    merged.pix_key || '',
    merged.cajupay_api_key || '',
    cajupayApiSecret,
    cajupayWebhookSecret,
    merged.auto_approve_test ? 1 : 0,
    merged.active !== undefined ? (merged.active ? 1 : 0) : 1
  );

  return getPaymentSettings(establishmentId);
}

export interface CreatePixOptions {
  establishmentId: string;
  orderId?: string;
  tableOrderId?: string;
  payer?: {
    name?: string;
    email?: string;
    cpf?: string;
  };
}

/**
 * QR simulado local — só fora de produção, quando o gateway está
 * indisponível ou sem credencial (mesmo comportamento histórico do MP).
 */
async function buildSimulatedPix(paymentId: string, amount: number) {
  const qrCode = `00020101021226830014br.gov.bcb.pix2561pix.woobar.com/qr/${paymentId}520400005303986540${amount.toFixed(2)}5802BR5906WOOBAR6009SAO PAULO62070503***6304`;
  const qrCodeBase64 = (await QRCode.toDataURL(qrCode, { width: 300, margin: 2 })).replace(/^data:image\/png;base64,/, '');
  return { qrCode, qrCodeBase64, externalId: `sim_${paymentId.slice(0, 8)}` };
}

export async function createPixCharge(options: CreatePixOptions): Promise<PaymentRecord> {
  const { establishmentId, orderId, tableOrderId, payer } = options;

  let amount = 0;
  let description = 'Woobar';
  let payerPhone: string | undefined;

  if (orderId) {
    const order = db.prepare('SELECT * FROM orders WHERE id = ? AND establishment_id = ?').get(orderId, establishmentId) as any;
    if (!order) throw new Error('Pedido não encontrado para este estabelecimento');
    amount = Number(order.total) || 0;
    description = `Woobar - Pedido #${orderId.slice(0, 6).toUpperCase()}`;
    payerPhone = order.customer_phone || undefined;
  } else if (tableOrderId) {
    const tableOrder = db.prepare('SELECT * FROM table_orders WHERE id = ? AND establishment_id = ?').get(tableOrderId, establishmentId) as any;
    if (!tableOrder) throw new Error('Comanda de mesa não encontrada');
    amount = Number(tableOrder.total) || 0;
    description = `Woobar - Mesa #${tableOrder.table_id || tableOrderId.slice(0, 4)}`;
  } else {
    throw new Error('Informe orderId ou tableOrderId para gerar a cobrança PIX');
  }

  if (amount <= 0) {
    throw new Error('Valor da cobrança deve ser maior que zero');
  }

  const settings = getRawPaymentSettings(establishmentId);
  const paymentId = uuid();
  let externalId: string | null = null;
  let qrCode = '';
  let qrCodeBase64 = '';
  let ticketUrl = '';
  let expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString(); // 30 minutos

  const isRealMercadoPago = settings?.provider === 'mercadopago' && settings?.access_token && settings.access_token.length > 10;
  const isRealCajuPay = settings?.provider === 'cajupay'
    && settings?.cajupay_api_key && settings.cajupay_api_key.length > 10
    && settings?.cajupay_api_secret && settings.cajupay_api_secret.length > 10;

  if (isRealMercadoPago) {
    try {
      const appUrl = process.env.APP_URL || 'https://woobar.app';
      const mpResponse = await fetch('https://api.mercadopago.com/v1/payments', {
        method: 'POST',
        signal: AbortSignal.timeout(MERCADO_PAGO_TIMEOUT_MS),
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${settings.access_token}`,
          'X-Idempotency-Key': paymentId,
        },
        body: JSON.stringify({
          transaction_amount: amount,
          description,
          payment_method_id: 'pix',
          notification_url: `${appUrl}/api/payments/webhook/mercadopago`,
          external_reference: paymentId,
          payer: {
            email: payer?.email || 'cliente@woobar.com',
            first_name: (payer?.name || 'Cliente').split(' ')[0],
            last_name: (payer?.name || 'Woobar').split(' ').slice(1).join(' ') || 'Woobar',
            identification: payer?.cpf ? { type: 'CPF', number: payer.cpf.replace(/\D/g, '') } : undefined,
          },
        }),
      });

      const mpData = await mpResponse.json();
      if (!mpResponse.ok) {
        logger.warn('Erro na API Mercado Pago, usando fallback simulador', { mpData });
        throw new Error(mpData.message || 'Falha na comunicação com o Mercado Pago');
      }

      externalId = String(mpData.id);
      qrCode = mpData.point_of_interaction?.transaction_data?.qr_code || '';
      qrCodeBase64 = mpData.point_of_interaction?.transaction_data?.qr_code_base64 || '';
      ticketUrl = mpData.point_of_interaction?.transaction_data?.ticket_url || '';
      if (mpData.date_of_expiration) {
        expiresAt = mpData.date_of_expiration;
      }
    } catch (e: any) {
      logger.warn('Mercado Pago indisponível, gerando PIX simulado local', { error: e.message });
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Mercado Pago indisponível; cobrança PIX não foi criada');
      }
      // Gera QR Code simulado apenas em desenvolvimento/homologação.
      ({ qrCode, qrCodeBase64, externalId } = await buildSimulatedPix(paymentId, amount));
    }
  } else if (isRealCajuPay) {
    // Validação de negócio ANTES do try: erro de valor não pode cair no
    // catch do fetch, que o converteria em QR simulado fora de produção.
    const amountCents = Math.round(amount * 100);
    if (amountCents < CAJUPAY_MIN_AMOUNT_CENTS) {
      throw new Error('Valor mínimo do PIX CajuPay é R$ 2,00');
    }
    try {
      const consumer: Record<string, string> = { name: payer?.name || 'Cliente' };
      if (payer?.cpf) consumer.document = payer.cpf.replace(/\D/g, '');
      if (payer?.email) consumer.email = payer.email;
      if (payerPhone) consumer.phone = payerPhone;

      const cjResponse = await fetch(`${CAJUPAY_API_BASE}/api/payments/pix`, {
        method: 'POST',
        signal: AbortSignal.timeout(CAJUPAY_TIMEOUT_MS),
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': settings.cajupay_api_key!,
          'X-API-Secret': settings.cajupay_api_secret!,
          'Idempotency-Key': paymentId,
        },
        body: JSON.stringify({
          amount_cents: amountCents,
          currency: 'BRL',
          description,
          customer_ref: orderId || tableOrderId,
          product_ref: `woobar-${(orderId || tableOrderId || '').slice(0, 8)}`,
          consumer,
        }),
      });

      const cjData = await cjResponse.json().catch(() => ({}));
      if (!cjResponse.ok) {
        throw new Error(cjData?.message || cjData?.error || `CajuPay status ${cjResponse.status}`);
      }

      externalId = String(cjData.payment_id || '');
      if (!externalId) throw new Error('CajuPay não retornou payment_id');
      qrCode = cjData.pix_copy_paste || '';
      // pix_qr_code: a doc não fixa o formato — aceita base64 cru, data URI
      // ou URL de imagem (nesse caso vai para ticket_url, como no MP).
      const qr = String(cjData.pix_qr_code || '');
      if (qr.startsWith('http')) {
        ticketUrl = qr;
      } else if (qr) {
        qrCodeBase64 = qr.replace(/^data:image\/png;base64,/, '');
      }
      if (cjData.expires_at) {
        expiresAt = cjData.expires_at;
      }
    } catch (e: any) {
      logger.warn('CajuPay indisponível, gerando PIX simulado local', { error: e.message });
      if (process.env.NODE_ENV === 'production') {
        throw new Error('CajuPay indisponível; cobrança PIX não foi criada');
      }
      ({ qrCode, qrCodeBase64, externalId } = await buildSimulatedPix(paymentId, amount));
    }
  } else {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Gateway PIX não configurado para este estabelecimento');
    }
    // Modo Simulação / Demonstração (ou sem credenciais de produção)
    ({ qrCode, qrCodeBase64, externalId } = await buildSimulatedPix(paymentId, amount));
  }

  db.prepare(`
    INSERT INTO payments (
      id, establishment_id, order_id, table_order_id, provider, external_id,
      status, method, amount, qr_code, qr_code_base64, ticket_url,
      payer_email, payer_name, payer_cpf, expires_at, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))
  `).run(
    paymentId, establishmentId, orderId || null, tableOrderId || null,
    settings?.provider || 'mercadopago', externalId,
    'pending', 'pix', amount, qrCode, qrCodeBase64, ticketUrl,
    payer?.email || null, payer?.name || null, payer?.cpf || null, expiresAt
  );

  if (orderId) {
    db.prepare("UPDATE orders SET payment_status = 'pending', payment_method = 'pix' WHERE id = ?").run(orderId);
  }
  if (tableOrderId) {
    db.prepare("UPDATE table_orders SET payment_status = 'pending', payment_method = 'pix' WHERE id = ?").run(tableOrderId);
  }

  // Se auto_approve_test estiver ativo no estabelecimento (para testes automatizados de fluxo)
  if (settings?.auto_approve_test) {
    setTimeout(() => {
      processPaymentApproved(paymentId).catch(() => {});
    }, 1000);
  }

  return db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId) as PaymentRecord;
}

export function getPaymentById(id: string): PaymentRecord | null {
  return (db.prepare('SELECT * FROM payments WHERE id = ?').get(id) as PaymentRecord) || null;
}

export async function processPaymentApproved(paymentId: string, externalData?: any): Promise<PaymentRecord> {
  const payment = getPaymentById(paymentId);
  if (!payment) throw new Error('Pagamento não encontrado');

  if (payment.status === 'approved') {
    return payment; // Já aprovado
  }

  db.prepare(`
    UPDATE payments
    SET status = 'approved', paid_at = datetime('now'), updated_at = datetime('now'),
        raw_payload = ?
    WHERE id = ? AND status = 'pending'
  `).run(externalData ? JSON.stringify(externalData) : null, paymentId);

  // Atualiza pedido
  if (payment.order_id) {
    db.prepare(`
      UPDATE orders
      SET payment_status = 'paid', payment_method = 'pix',
          status = CASE WHEN status = 'pending' THEN 'preparing' ELSE status END
      WHERE id = ?
    `).run(payment.order_id);

    // Emite WebSocket broadcast
    try {
      (globalThis as any).broadcastWS?.(
        {
          type: 'payment_approved',
          data: {
            payment_id: paymentId,
            order_id: payment.order_id,
            status: 'approved',
            amount: payment.amount,
          },
        },
        payment.establishment_id
      );
    } catch (e) {
      logger.warn('Falha no broadcast WS de pagamento', { error: e });
    }
  }

  // Atualiza mesa
  if (payment.table_order_id) {
    db.prepare(`
      UPDATE table_orders
      SET payment_status = 'paid', payment_method = 'pix'
      WHERE id = ?
    `).run(payment.table_order_id);

    try {
      (globalThis as any).broadcastWS?.(
        {
          type: 'payment_approved',
          data: {
            payment_id: paymentId,
            table_order_id: payment.table_order_id,
            status: 'approved',
            amount: payment.amount,
          },
        },
        payment.establishment_id
      );
    } catch (e) {
      logger.warn('Falha no broadcast WS de pagamento', { error: e });
    }
  }

  logger.info('Pagamento PIX confirmado com sucesso', { paymentId, amount: payment.amount });
  return getPaymentById(paymentId)!;
}

export async function handleMercadoPagoWebhook(query: any, body: any): Promise<{ handled: boolean; status?: string }> {
  const externalId = String(body?.data?.id || query?.id || query?.['data.id'] || '');
  if (!externalId) {
    return { handled: false };
  }

  // Busca pagamento pelo external_id
  const payment = db.prepare('SELECT * FROM payments WHERE external_id = ?').get(externalId) as PaymentRecord | undefined;
  if (!payment) {
    logger.info('Webhook recebido para pagamento não registrado localmente', { externalId });
    return { handled: true, status: 'not_found' };
  }

  const settings = getRawPaymentSettings(payment.establishment_id);
  if (!settings?.access_token) {
    return { handled: true, status: 'missing_token' };
  }

  // Consulta API Mercado Pago para validar status oficial
  try {
    const res = await fetch(`https://api.mercadopago.com/v1/payments/${externalId}`, {
      signal: AbortSignal.timeout(MERCADO_PAGO_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${settings.access_token}`,
      },
    });

    if (!res.ok) {
      throw new Error(`MP status ${res.status}`);
    }

    const data = await res.json();
    if (data.status === 'approved') {
      await processPaymentApproved(payment.id, data);
      return { handled: true, status: 'approved' };
    } else if (data.status === 'rejected' || data.status === 'cancelled') {
      db.prepare("UPDATE payments SET status = ?, updated_at = datetime('now') WHERE id = ?").run(data.status, payment.id);
      return { handled: true, status: data.status };
    }
    return { handled: true, status: data.status };
  } catch (err: any) {
    logger.warn('Falha ao consultar Mercado Pago no webhook', { error: err.message, externalId });
    return { handled: false };
  }
}

/**
 * Valida a assinatura do webhook CajuPay.
 * Header: X-CajuPay-Signature: "t=<unix>,v1=<hex_hmac>".
 * HMAC-SHA256(signing_secret, "<timestamp>.<raw_body>").
 * Rejeita timestamp com |now - ts| > 300 s (replay). Comparação em tempo
 * constante. O raw body já é capturado em app.ts (express.json verify).
 */
export function verifyCajuPaySignature(req: any, secret: string): boolean {
  if (!secret) return false;
  const header = String(req.headers?.['x-cajupay-signature'] || '');
  const match = header.match(/^t=(\d+),v1=([0-9a-fA-F]+)$/);
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (!Number.isFinite(timestamp)) return false;
  if (Math.abs(Date.now() / 1000 - timestamp) > CAJUPAY_WEBHOOK_TOLERANCE_SECONDS) return false;
  const rawBody: Buffer = (req as any).rawBody || Buffer.from(JSON.stringify(req.body ?? {}));
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody.toString('utf8')}`).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(match[2].toLowerCase()), Buffer.from(expected));
  } catch {
    return false;
  }
}

/**
 * Consulta o status oficial de um pagamento na CajuPay (reconciliação por
 * ID — o recomendado pela doc). Devolve o status bruto ('paid', 'pending',
 * 'cancelled', ...) ou null quando a consulta falha.
 */
export async function fetchCajuPayPaymentStatus(payment: PaymentRecord, settings: any): Promise<string | null> {
  try {
    const res = await fetch(`${CAJUPAY_API_BASE}/api/payments/${payment.external_id}`, {
      signal: AbortSignal.timeout(CAJUPAY_TIMEOUT_MS),
      headers: {
        'X-API-Key': settings.cajupay_api_key,
        'X-API-Secret': settings.cajupay_api_secret,
      },
    });
    if (!res.ok) throw new Error(`CajuPay status ${res.status}`);
    const data = await res.json();
    return typeof data?.status === 'string' ? data.status : null;
  } catch (err: any) {
    logger.warn('Falha ao consultar CajuPay no webhook/reconciliação', { error: err.message, externalId: payment.external_id });
    return null;
  }
}

export async function handleCajuPayWebhook(req: any): Promise<{ handled: boolean; status?: string }> {
  const event = req.body ?? {};
  const data = event?.data?.object || event?.data || {};
  // Payload real da CajuPay (módulo 12): o ID do pagamento vem em
  // `data.object.cajupay_payment_id` — é o `payment_id` devolvido na
  // criação. `payment_id` é aceito como fallback (payloads antigos /
  // simulador). `id` NÃO é fallback: no envelope é o ID do *evento*.
  const externalId = String(data.cajupay_payment_id || data.payment_id || '');
  if (!externalId) {
    return { handled: false, status: 'missing_payment_id' };
  }

  const payment = db.prepare('SELECT * FROM payments WHERE external_id = ? AND provider = ?').get(externalId, 'cajupay') as PaymentRecord | undefined;
  if (!payment) {
    logger.info('Webhook CajuPay recebido para pagamento não registrado localmente', { externalId });
    return { handled: true, status: 'not_found' };
  }

  const settings = getRawPaymentSettings(payment.establishment_id);
  if (!settings?.cajupay_webhook_secret) {
    return { handled: false, status: 'missing_secret' };
  }
  if (!verifyCajuPaySignature(req, settings.cajupay_webhook_secret)) {
    return { handled: false, status: 'invalid_signature' };
  }

  const type = String(event?.type || '');
  if (type === 'pix.payment.paid') {
    // Revalida na API antes de aprovar (mesmo padrão do webhook do MP):
    // o webhook sozinho não basta para dar baixa no pedido.
    const status = await fetchCajuPayPaymentStatus(payment, settings);
    if (status === 'paid') {
      await processPaymentApproved(payment.id, event);
      return { handled: true, status: 'approved' };
    }
    if (status) return { handled: true, status };
    return { handled: false, status: 'revalidation_failed' };
  }
  if (type === 'pix.payment.refunded') {
    // Um pedido pago e depois reembolsado também precisa mudar de status:
    // o WHERE anterior só casava 'pending'.
    db.prepare("UPDATE payments SET status = 'refunded', updated_at = datetime('now') WHERE id = ? AND status IN ('pending', 'approved')").run(payment.id);
    return { handled: true, status: 'refunded' };
  }
  return { handled: true, status: 'ignored' };
}

/**
 * Reconcilia UM pagamento CajuPay pendente via GET /api/payments/{id}.
 * Devolve o status final ('approved', 'cancelled', 'pending', ...) ou null
 * quando não foi possível consultar / não havia o que reconciliar.
 */
export async function reconcileCajuPayPayment(paymentId: string): Promise<string | null> {
  const payment = getPaymentById(paymentId);
  if (!payment || payment.provider !== 'cajupay' || payment.status !== 'pending' || !payment.external_id) return null;
  const settings = getRawPaymentSettings(payment.establishment_id);
  if (!settings?.cajupay_api_key || !settings?.cajupay_api_secret) return null;

  const status = await fetchCajuPayPaymentStatus(payment, settings);
  if (status === 'paid') {
    await processPaymentApproved(payment.id, { reconciled: true });
    return 'approved';
  }
  if (status === 'cancelled' || status === 'expired' || status === 'failed' || status === 'refunded') {
    const mapped = status === 'expired' ? 'cancelled' : status;
    db.prepare("UPDATE payments SET status = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'").run(mapped, payment.id);
    return mapped;
  }
  return status;
}

/**
 * Varre os pagamentos CajuPay `pending` recentes e reconcilia cada um via
 * GET /api/payments/{payment_id}. A doc da CajuPay recomenda esse polling
 * (60–120 s por 6–12 h) porque o webhook pode falhar; aqui o job roda a
 * cada CAJUPAY_RECONCILE_INTERVAL_MS e cobre os últimos 12 h.
 */
export async function reconcilePendingCajuPayPayments(): Promise<{ checked: number; approved: number }> {
  const rows = db.prepare(`
    SELECT * FROM payments
    WHERE provider = 'cajupay' AND status = 'pending' AND external_id IS NOT NULL
      AND created_at >= datetime('now', ?)
    ORDER BY created_at ASC
  `).all(`-${CAJUPAY_RECONCILE_MAX_AGE_HOURS} hours`) as PaymentRecord[];
  let approved = 0;
  for (const row of rows) {
    try {
      if ((await reconcileCajuPayPayment(row.id)) === 'approved') approved++;
    } catch (err: any) {
      logger.warn('Falha ao reconciliar pagamento CajuPay', { error: err.message, paymentId: row.id });
    }
  }
  if (rows.length) logger.info('Reconciliação CajuPay concluída', { checked: rows.length, approved });
  return { checked: rows.length, approved };
}

export function scheduleCajuPayReconciliation(intervalMs = CAJUPAY_RECONCILE_INTERVAL_MS): NodeJS.Timeout {
  const timer = setInterval(() => {
    reconcilePendingCajuPayPayments().catch((err: any) =>
      logger.warn('Falha no job de reconciliação CajuPay', { error: err?.message || String(err) }));
  }, intervalMs);
  timer.unref?.();
  return timer;
}

export function listPayments(establishmentId: string, limit = 50, offset = 0): PaymentRecord[] {
  return db.prepare(`
    SELECT * FROM payments
    WHERE establishment_id = ?
    ORDER BY created_at DESC
    LIMIT ? OFFSET ?
  `).all(establishmentId, limit, offset) as PaymentRecord[];
}
