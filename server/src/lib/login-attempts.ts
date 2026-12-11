import db from '../db/schema.js';

/**
 * B4 (pentest 2026-12-11): bloqueio progressivo da conta após falhas de
 * login. Antes, o único freio era o rate limit por IP (20/15 min), sem
 * bloqueio da conta nem CAPTCHA — força bruta distribuída continuava
 * viável. Agora a conta trava por um período que dobra a cada 5 falhas.
 *
 * O contador é por e-mail normalizado e vale também para e-mails
 * inexistentes: a resposta de bloqueio é idêntica nos dois casos, então o
 * bloqueio não revela se a conta existe.
 */

export const MAX_FAILURES_BEFORE_LOCK = 5;
const BASE_LOCK_MINUTES = 15;
const MAX_LOCK_MINUTES = 120;

/** Duração do bloqueio conforme as falhas acumuladas: 15, 30, 60, 120 min. */
export function lockMinutesFor(failedCount: number): number {
  const steps = Math.max(0, Math.floor((failedCount - MAX_FAILURES_BEFORE_LOCK) / MAX_FAILURES_BEFORE_LOCK));
  return Math.min(MAX_LOCK_MINUTES, BASE_LOCK_MINUTES * 2 ** steps);
}

/** Formato do SQLite (`datetime('now')`) — ver lib/email-verification.ts. */
function sqliteDateTime(date: Date): string {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Segundos restantes de bloqueio, ou 0 quando não há bloqueio vigente. */
export function lockedSecondsRemaining(email: string): number {
  const row = db.prepare('SELECT locked_until FROM login_attempts WHERE email = ?').get(normalizeEmail(email)) as any;
  if (!row?.locked_until) return 0;
  const remainingMs = new Date(`${row.locked_until.replace(' ', 'T')}Z`).getTime() - Date.now();
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

/**
 * Registra uma falha. A partir da 5ª falha consecutiva a conta é travada;
 * a tentativa que dispara o bloqueio ainda responde 401 (credencial
 * inválida) — o 429 só aparece nas tentativas seguintes, durante o bloqueio.
 */
export function recordFailedLogin(email: string): { locked: boolean; lockedSeconds: number } {
  const key = normalizeEmail(email);
  const now = sqliteDateTime(new Date());
  const row = db.prepare('SELECT failed_count FROM login_attempts WHERE email = ?').get(key) as any;
  const failedCount = (row?.failed_count ?? 0) + 1;

  let lockedUntil: string | null = null;
  if (failedCount >= MAX_FAILURES_BEFORE_LOCK) {
    lockedUntil = sqliteDateTime(new Date(Date.now() + lockMinutesFor(failedCount) * 60 * 1000));
  }

  db.prepare(`
    INSERT INTO login_attempts (email, failed_count, locked_until, last_failed_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(email) DO UPDATE SET
      failed_count = excluded.failed_count,
      locked_until = excluded.locked_until,
      last_failed_at = excluded.last_failed_at
  `).run(key, failedCount, lockedUntil, now);

  return { locked: failedCount >= MAX_FAILURES_BEFORE_LOCK, lockedSeconds: lockedUntil ? lockMinutesFor(failedCount) * 60 : 0 };
}

/** Login com sucesso: zera o contador de falhas do e-mail. */
export function clearFailedLogins(email: string): void {
  db.prepare('DELETE FROM login_attempts WHERE email = ?').run(normalizeEmail(email));
}
