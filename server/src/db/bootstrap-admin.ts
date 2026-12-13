import bcrypt from 'bcryptjs';
import { v4 as uuid } from 'uuid';
import db from './schema.js';
import { logger } from '../lib/logger.js';

/**
 * Provisiona o Mega Admin somente na primeira instalação.
 *
 * Se a conta já existe, o banco é a fonte da verdade: o bootstrap NÃO
 * sobrescreve a senha (nem o e-mail) a cada boot. Antes, qualquer troca ou
 * reset era revertido no próximo restart para MEGA_ADMIN_PASSWORD da stack.
 * Troca posterior é por /api/auth/change-password ou reset de uso único.
 */
export function bootstrapMegaAdmin(email?: string, password?: string) {
  if (!email && !password) return;
  if (!email || !password) throw new Error('MEGA_ADMIN_EMAIL e MEGA_ADMIN_PASSWORD devem ser informados juntos');
  if (password.length < 12) throw new Error('MEGA_ADMIN_PASSWORD deve ter no mínimo 12 caracteres');

  const existing = db.prepare('SELECT id, email FROM users WHERE lower(email) = lower(?)')
    .get(email) as { id: string; email: string } | undefined;
  if (existing) {
    db.prepare("UPDATE users SET name='Mega Admin', role='superadmin', establishment_id=NULL, status='active' WHERE id=?")
      .run(existing.id);
    logger.info('Mega Admin já existe; senha do banco preservada', { email: existing.email });
    return;
  }

  const legacy = db.prepare("SELECT id FROM users WHERE email = 'superadmin@woobar.com' AND role = 'superadmin'")
    .get() as { id: string } | undefined;
  if (legacy) {
    // Migra só a identidade legada, preservando a senha já definida.
    db.prepare("UPDATE users SET name='Mega Admin', email=?, role='superadmin', establishment_id=NULL, status='active' WHERE id=?")
      .run(email, legacy.id);
    logger.info('Mega Admin legado migrado; senha do banco preservada', { email });
    return;
  }

  const hash = bcrypt.hashSync(password, 12);
  db.prepare("INSERT INTO users (id, establishment_id, name, email, password_hash, role, status) VALUES (?, NULL, 'Mega Admin', ?, ?, 'superadmin', 'active')")
    .run(uuid(), email, hash);
  logger.info('Mega Admin provisionado pelo ambiente', { email });
}
