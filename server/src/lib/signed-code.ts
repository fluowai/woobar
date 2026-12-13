import crypto from 'crypto';
import { env } from './env.js';

/**
 * Código assinado para ficha/ingresso: `WB1.<payload>.<hmac>`.
 * O QR do PDF carrega este código; a validação confere a assinatura e
 * queima o registro na primeira leitura (status valid -> used), então
 * encaminhar o PDF não duplica a ficha — quem valida primeiro consome.
 */
export interface SignedCodePayload {
  t: 'bar_token' | 'ticket_sale';
  id: string;
  est: string;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

export function signCode(payload: SignedCodePayload): string {
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', env.JWT_SECRET).update(`WB1.${body}`).digest('base64url').slice(0, 32);
  return `WB1.${body}.${sig}`;
}

export function verifySignedCode(code: string): SignedCodePayload | null {
  const parts = String(code || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== 'WB1') return null;
  const expected = crypto.createHmac('sha256', env.JWT_SECRET).update(`WB1.${parts[1]}`).digest('base64url').slice(0, 32);
  const a = Buffer.from(parts[2]);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if ((payload.t !== 'bar_token' && payload.t !== 'ticket_sale') || !payload.id || !payload.est) return null;
    return payload as SignedCodePayload;
  } catch {
    return null;
  }
}

export function isSignedCode(code: string): boolean {
  return String(code || '').startsWith('WB1.');
}
