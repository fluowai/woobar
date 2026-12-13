import crypto from 'crypto';
import { v4 as uuid } from 'uuid';
import db from '../../db/schema.js';
import { env } from '../../lib/env.js';

/**
 * Catálogo de provedores de pagamento do Woobar SaaS.
 * Honestidade de status: só Mercado Pago Pix está vivo hoje. Os demais
 * entram como configuração por restaurante + homologação — nenhum é
 * declarado "pronto" sem cobrança real, webhook e estorno provados.
 * Credenciais são do restaurante (conta dele), cifradas em repouso.
 */
export const PAYMENT_PROVIDERS = [
  { id: 'mercadopago', name: 'Mercado Pago', methods: ['pix'], stage: 'live', notes: 'Pix real com webhook e idempotência. Cartão é a próxima entrega.' },
  { id: 'pagbank', name: 'PagBank (PagSeguro)', methods: ['pix', 'card', 'boleto'], stage: 'homologating', notes: 'Onboarding simples para bar pequeno; exige conta do restaurante.' },
  { id: 'pagarme', name: 'Pagar.me (Stone)', methods: ['pix', 'card', 'boleto', 'split'], stage: 'homologating', notes: 'Split para ingresso com promotor.' },
  { id: 'asaas', name: 'Asaas', methods: ['pix', 'card', 'boleto', 'recurring'], stage: 'paused', notes: 'Mensalidade SaaS; religar é decisão do Paulo.' },
  { id: 'cielo', name: 'Cielo', methods: ['card'], stage: 'on_demand', notes: 'Adquirente: exige contrato e antifraude. Entra com cliente pedindo.' },
  { id: 'rede', name: 'Rede', methods: ['card'], stage: 'on_demand', notes: 'Adquirente: exige contrato e antifraude. Entra com cliente pedindo.' },
] as const;

export type PaymentProviderId = (typeof PAYMENT_PROVIDERS)[number]['id'];

export function isPaymentProvider(value: string): value is PaymentProviderId {
  return PAYMENT_PROVIDERS.some(p => p.id === value);
}

function encryptionKey(): Buffer {
  return crypto.createHash('sha256').update(env.JWT_SECRET).digest();
}

export function encryptCredentials(credentials: Record<string, string>): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64url'), tag.toString('base64url'), encrypted.toString('base64url')].join('.');
}

export function decryptCredentials(stored: string): Record<string, string> | null {
  try {
    const [iv, tag, data] = stored.split('.').map(part => Buffer.from(part, 'base64url'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    return JSON.parse(plain);
  } catch {
    return null;
  }
}

export function listProviderConfigs(establishmentId: string) {
  const rows = db.prepare('SELECT provider, public_key, active, status, updated_at, credentials_encrypted IS NOT NULL AS has_credentials FROM payment_provider_configs WHERE establishment_id = ?')
    .all(establishmentId) as any[];
  const byId = new Map(rows.map(r => [r.provider, r]));
  // Mercado Pago legado (payment_settings) conta como configurado.
  const legacy = db.prepare('SELECT access_token, public_key, active FROM payment_settings WHERE establishment_id = ?').get(establishmentId) as any;
  return PAYMENT_PROVIDERS.map(provider => {
    const row = byId.get(provider.id);
    const legacyMp = provider.id === 'mercadopago' && legacy?.access_token;
    return {
      ...provider,
      configured: !!row?.has_credentials || !!legacyMp,
      active: row ? !!row.active : !!legacyMp,
      status: row?.status || (legacyMp ? 'live' : 'not_configured'),
      public_key: row?.public_key || (provider.id === 'mercadopago' ? legacy?.public_key || null : null),
      updated_at: row?.updated_at || null,
    };
  });
}

export function saveProviderConfig(
  establishmentId: string,
  provider: PaymentProviderId,
  input: { credentials?: Record<string, string>; public_key?: string; webhook_secret?: string; active?: boolean },
) {
  const existing = db.prepare('SELECT * FROM payment_provider_configs WHERE establishment_id = ? AND provider = ?')
    .get(establishmentId, provider) as any;
  const credentialsEncrypted = input.credentials && Object.keys(input.credentials).length
    ? encryptCredentials(input.credentials)
    : existing?.credentials_encrypted || null;
  const stage = PAYMENT_PROVIDERS.find(p => p.id === provider)!.stage;
  const status = credentialsEncrypted
    ? (stage === 'live' ? 'live' : 'configured')
    : 'not_configured';
  db.prepare(`INSERT INTO payment_provider_configs
      (id, establishment_id, provider, credentials_encrypted, public_key, webhook_secret, active, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(establishment_id, provider) DO UPDATE SET
        credentials_encrypted = excluded.credentials_encrypted,
        public_key = excluded.public_key,
        webhook_secret = excluded.webhook_secret,
        active = excluded.active,
        status = excluded.status,
        updated_at = datetime('now')`)
    .run(
      existing?.id || uuid(),
      establishmentId,
      provider,
      credentialsEncrypted,
      input.public_key ?? existing?.public_key ?? null,
      input.webhook_secret ?? existing?.webhook_secret ?? null,
      input.active === undefined ? (existing?.active ?? 0) : (input.active ? 1 : 0),
      status,
    );
  return listProviderConfigs(establishmentId).find(p => p.id === provider);
}
