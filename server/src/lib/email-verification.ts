import crypto from 'crypto';
import { v4 as uuid } from 'uuid';
import db from '../db/schema.js';
import { env } from './env.js';
import { logger } from './logger.js';

const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000; // 24h

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Data/hora no formato do SQLite (`datetime('now')`), para as comparações
 * `expires_at > datetime('now')` funcionarem — ISO (`...T...Z`) quebra a
 * comparação lexicográfica no dia do vencimento ('T' > ' '). */
function sqliteDateTime(date: Date): string {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * M3: cria (substituindo a anterior) a verificação de e-mail do usuário e
 * devolve o token cru — que só deve sair daqui para o e-mail do dono, nunca
 * para uma resposta de API. No banco fica só o hash.
 */
export function createEmailVerification(userId: string): string {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = sqliteDateTime(new Date(Date.now() + VERIFICATION_TTL_MS));
  db.prepare('DELETE FROM email_verifications WHERE user_id = ?').run(userId);
  db.prepare('INSERT INTO email_verifications (id, user_id, token_hash, expires_at) VALUES (?,?,?,?)')
    .run(uuid(), userId, hashToken(token), expiresAt);
  return token;
}

/**
 * M3: valida o token do link, marca como usado e ativa a conta. Devolve o
 * id do usuário ativado, ou null quando o token é inválido/expirado/usado.
 */
export function consumeEmailVerification(token: string): string | null {
  if (!token || typeof token !== 'string') return null;
  const row = db.prepare(
    "SELECT id, user_id FROM email_verifications WHERE token_hash = ? AND used_at IS NULL AND expires_at > datetime('now')"
  ).get(hashToken(token)) as any;
  if (!row) return null;
  db.transaction(() => {
    db.prepare("UPDATE email_verifications SET used_at = datetime('now') WHERE id = ?").run(row.id);
    db.prepare("UPDATE users SET status = 'active' WHERE id = ? AND status = 'pending_verification'").run(row.user_id);
  })();
  return row.user_id;
}

export function verificationLink(token: string): string {
  return `${env.APP_URL.replace(/\/$/, '')}/verificar-email?token=${token}`;
}

/**
 * M3: envio do e-mail de verificação.
 *
 * Hoje só existe o provedor 'log': em ambiente não-produtivo o link é
 * registrado no log (para desenvolvimento/teste); em produção registra um
 * alerta de que nenhum provedor está configurado e devolve sent:false — a
 * conta fica pendente até o Mega Admin ativá-la manualmente. O provedor
 * real (Resend/SMTP) é decisão pendente do Paulo; quando existir, é aqui
 * que o envio entra, sem mudar as rotas.
 */
export function sendVerificationEmail(email: string, name: string, token: string): { sent: boolean } {
  const link = verificationLink(token);
  if (env.EMAIL_PROVIDER !== 'log') {
    logger.error('Provedor de e-mail não implementado', { provider: env.EMAIL_PROVIDER, email });
    return { sent: false };
  }
  if (env.NODE_ENV === 'production') {
    logger.error('Verificação de e-mail sem provedor configurado — link NÃO enviado; ative a conta manualmente', { email });
    return { sent: false };
  }
  logger.warn('Link de verificação de e-mail (ambiente não-produtivo)', { email, name, link });
  return { sent: true };
}
