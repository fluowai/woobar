import db, { initDatabase } from './schema.js';
import { createPasswordResetToken, PASSWORD_RESET_TTL_MINUTES } from '../lib/password-reset.js';

/**
 * Emissão operacional de reset, para uso dentro do container pelo operador:
 *   node dist/db/issue-password-reset.js mega.admin@wootech.com.br
 *
 * Imprime somente o token de uso único (TTL curto) para entrega imediata ao
 * dono da conta por canal seguro. Não imprime nem altera a senha.
 */
const email = (process.argv[2] || '').trim().toLowerCase();
if (!email) {
  console.error('uso: node dist/db/issue-password-reset.js <email>');
  process.exit(2);
}

initDatabase();
const user = db.prepare("SELECT id, email FROM users WHERE lower(email) = ? AND status = 'active'")
  .get(email) as { id: string; email: string } | undefined;
if (!user) {
  console.error('usuario_ativo_nao_encontrado');
  process.exit(1);
}

const token = createPasswordResetToken(user.id);
console.log(JSON.stringify({
  email: user.email,
  token,
  expires_in_minutes: PASSWORD_RESET_TTL_MINUTES,
}));
