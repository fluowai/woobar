import crypto from 'crypto';
import { v4 as uuid } from 'uuid';
import db from '../db/schema.js';

export const PASSWORD_RESET_TTL_MINUTES = 30;
const PASSWORD_RESET_TTL_MS = PASSWORD_RESET_TTL_MINUTES * 60 * 1000;

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function sqliteDateTime(date: Date): string {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * Emite um token de redefinição de uso único. O banco guarda somente o hash;
 * o token cru deve ser entregue uma única vez ao dono da conta por canal
 * seguro e nunca registrado em log.
 */
export function createPasswordResetToken(userId: string): string {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = sqliteDateTime(new Date(Date.now() + PASSWORD_RESET_TTL_MS));
  db.transaction(() => {
    db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(userId);
    db.prepare('INSERT INTO password_resets (id, user_id, token_hash, expires_at) VALUES (?,?,?,?)')
      .run(uuid(), userId, hashToken(token), expiresAt);
  })();
  return token;
}

/**
 * Consome o token e troca a senha atomicamente. Retorna o usuário afetado
 * ou null para token inválido, expirado, já usado ou conta não ativa.
 */
export function resetPasswordWithToken(
  token: string,
  passwordHash: string,
): { id: string; email: string } | null {
  if (!token || typeof token !== 'string') return null;
  const tokenHash = hashToken(token);
  const apply = db.transaction(() => {
    const row = db.prepare(`
      SELECT pr.id AS reset_id, u.id AS user_id, u.email
      FROM password_resets pr
      JOIN users u ON u.id = pr.user_id
      WHERE pr.token_hash = ?
        AND pr.used_at IS NULL
        AND pr.expires_at > datetime('now')
        AND u.status = 'active'
    `).get(tokenHash) as any;
    if (!row) return null;

    const used = db.prepare(
      "UPDATE password_resets SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL",
    ).run(row.reset_id);
    if (used.changes !== 1) return null;

    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, row.user_id);
    db.prepare('DELETE FROM login_attempts WHERE email = ?').run(row.email);
    return { id: row.user_id, email: row.email };
  });
  return apply();
}
