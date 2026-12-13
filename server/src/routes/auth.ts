import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import db from '../db/schema.js';
import { generateToken, generateRefreshToken, verifyRefreshToken, authMiddleware, roleGuard, revokeAccessToken, revokeAllUserSessions, getTokenFromReq } from '../middleware/auth.js';
import { lockedSecondsRemaining, recordFailedLogin, clearFailedLogins } from '../lib/login-attempts.js';
import { validate, schemas } from '../lib/validate.js';
import { canAssignRole } from '../lib/roles.js';
import { createPasswordResetToken, resetPasswordWithToken, PASSWORD_RESET_TTL_MINUTES } from '../lib/password-reset.js';
import { v4 as uuid } from 'uuid';
import { logger } from '../lib/logger.js';

const router = Router();

router.post('/login', validate(schemas.login), (req: Request, res: Response) => {
  const { email, password } = req.body;

  // B4: bloqueio progressivo da conta — verificado antes da senha e válido
  // também para e-mails inexistentes, para não revelar se a conta existe.
  const lockedSeconds = lockedSecondsRemaining(email);
  if (lockedSeconds > 0) {
    const retryMinutes = Math.max(1, Math.ceil(lockedSeconds / 60));
    logAudit('unknown', 'login_blocked_locked', 'user', email);
    res.set('Retry-After', String(lockedSeconds));
    res.status(429).json({ error: `Muitas tentativas de login. Tente novamente em ${retryMinutes} minuto(s).` });
    return;
  }

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email) as any;
  let passwordOk = false;
  if (user) {
    try {
      passwordOk = bcrypt.compareSync(password, user.password_hash);
    } catch {
      passwordOk = false;
      logger.error('Falha ao comparar senha (hash invalido)', { userId: user.id });
    }
  }
  if (!user || !passwordOk) {
    // B4: a falha conta para o bloqueio (a tentativa que dispara o bloqueio
    // ainda responde 401; o 429 só aparece nas tentativas seguintes).
    recordFailedLogin(email);
    logAudit('unknown', 'login_failed', 'user', email);
    res.status(401).json({ error: 'Credenciais inválidas' });
    return;
  }

  if (user.status === 'inactive') {
    logAudit(user.id, 'login_blocked_inactive', 'user', user.id);
    res.status(403).json({ error: 'Usuário inativo' });
    return;
  }

  // M3: conta do registro público ainda sem e-mail confirmado.
  if (user.status === 'pending_verification') {
    logAudit(user.id, 'login_blocked_pending_verification', 'user', user.id);
    res.status(403).json({ error: 'Confirme seu e-mail para ativar sua conta. Verifique sua caixa de entrada.' });
    return;
  }

  // Login com sucesso zera o contador de falhas do e-mail.
  clearFailedLogins(email);

  const token = generateToken({
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    establishment_id: user.establishment_id,
    reseller_id: user.reseller_id ?? null,
  });
  const refreshToken = generateRefreshToken(user.id);

  logAudit(user.id, 'login_success', 'user', user.id);

  // Set httpOnly cookie for the token
  res.cookie('token', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 2 * 60 * 60 * 1000,
  });

  res.json({
    token,
    refreshToken,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      avatar: user.avatar,
    },
  });
});

router.post('/refresh', (req: Request, res: Response) => {
  const { refreshToken } = req.body;
  if (!refreshToken) {
    res.status(400).json({ error: 'Refresh token não fornecido' });
    return;
  }

  const result = verifyRefreshToken(refreshToken);
  if (!result) {
    res.status(401).json({ error: 'Refresh token inválido ou expirado' });
    return;
  }

  const user = db.prepare('SELECT id, name, email, role, establishment_id, reseller_id FROM users WHERE id = ? AND status = ?').get(result.userId, 'active') as any;
  if (!user) {
    res.status(401).json({ error: 'Usuário não encontrado ou inativo' });
    return;
  }

  const token = generateToken({
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    establishment_id: user.establishment_id,
    reseller_id: user.reseller_id ?? null,
  });
  const newRefreshToken = generateRefreshToken(user.id);

  res.json({ token, refreshToken: newRefreshToken });
});

router.post('/register', authMiddleware, roleGuard('admin'), validate(schemas.register), (req: Request, res: Response) => {
  const { name, email, password, role } = req.body;

  if (!canAssignRole(req.user!.role, role)) {
    res.status(403).json({ error: 'Você não pode atribuir este papel' });
    return;
  }

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) {
    res.status(409).json({ error: 'Email já cadastrado' });
    return;
  }

  const isSuper = req.user!.role === 'superadmin' || req.user!.role === 'mega_admin';
  const requested = isSuper ? req.body.establishment_id : undefined;
  // Admin sempre cria dentro do próprio estabelecimento (nunca cross-tenant)
  const estId = requested
    ? (db.prepare('SELECT id FROM establishments WHERE id = ?').get(requested) as any)
    : ((db.prepare('SELECT id FROM establishments WHERE id = ?').get(req.user!.establishment_id) as any)
        || (isSuper ? (db.prepare('SELECT id FROM establishments LIMIT 1').get() as any) : undefined));
  if (!estId) {
    res.status(400).json({ error: 'Estabelecimento não encontrado' });
    return;
  }
  const hash = bcrypt.hashSync(password, 10);
  const id = uuid();

  db.prepare(`INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)`)
    .run(id, estId.id, name, email, hash, role);

  logAudit(id, 'register', 'user', id);

  res.status(201).json({ id, name, email, role });
});

router.get('/me', authMiddleware, (req: Request, res: Response) => {
  const user = db.prepare('SELECT id, name, email, role, avatar, establishment_id, reseller_id FROM users WHERE id = ?').get(req.user!.id) as any;
  if (!user) { res.status(404).json({ error: 'Usuário não encontrado' }); return; }
  const settings = db.prepare('SELECT * FROM establishment_settings WHERE establishment_id = ?').get(req.user!.establishment_id);
  res.json({ user, establishment: settings });
});

router.post('/logout', authMiddleware, (req: Request, res: Response) => {
  const { refreshToken } = req.body;
  // M1: o logout invalida TODAS as sessões do usuário — o access token
  // apresentado (denylist por `jti`) e qualquer outro token emitido antes
  // (versão de sessão incrementada). Sem isto, o token continuava válido
  // por até 2h após o logout (reprodução do pentest: /me com o token
  // original e com o token renovado davam 200 após o logout).
  const accessToken = getTokenFromReq(req);
  if (accessToken) revokeAccessToken(accessToken);
  if (refreshToken) {
    db.prepare('DELETE FROM refresh_tokens WHERE id = ?').run(refreshToken);
  }
  revokeAllUserSessions(req.user!.id);
  res.clearCookie('token');
  res.json({ success: true });
});

// M1: troca de senha invalida TODAS as sessões do usuário (access tokens
// anteriores passam a dar 401 e refresh tokens são apagados). O token usado
// nesta chamada também é invalidado — o front deve deslogar após a troca.
router.post('/change-password', authMiddleware, validate(schemas.changePassword), (req: Request, res: Response) => {
  const { current_password, new_password } = req.body;

  const user = db.prepare('SELECT id, password_hash FROM users WHERE id = ?').get(req.user!.id) as any;
  if (!user) { res.status(404).json({ error: 'Usuário não encontrado' }); return; }
  if (!bcrypt.compareSync(current_password, user.password_hash)) {
    logAudit(user.id, 'change_password_failed', 'user', user.id);
    res.status(401).json({ error: 'Senha atual incorreta' });
    return;
  }

  const hash = bcrypt.hashSync(new_password, 12);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
  revokeAllUserSessions(user.id);
  logAudit(user.id, 'change_password', 'user', user.id);
  res.clearCookie('token');
  res.json({ success: true });
});


// Emissão de reset restrita ao Mega Admin autenticado. O token cru volta uma
// única vez nesta resposta para entrega ao dono da conta; nunca é logado e
// no banco fica somente o hash. Para o próprio Mega Admin bloqueado, a
// emissão operacional é feita dentro do container (issue-password-reset).
router.post('/password-reset-token', authMiddleware, roleGuard('superadmin'), validate(schemas.issuePasswordReset), (req: Request, res: Response) => {
  const email = String(req.body.email).trim().toLowerCase();
  const user = db.prepare("SELECT id, email FROM users WHERE lower(email) = ? AND status = 'active'").get(email) as any;
  if (!user) { res.status(404).json({ error: 'Usuário ativo não encontrado' }); return; }
  const token = createPasswordResetToken(user.id);
  logAudit(req.user!.id, 'password_reset_issued', 'user', user.id);
  res.set('Cache-Control', 'no-store');
  res.status(201).json({ token, email: user.email, expires_in_minutes: PASSWORD_RESET_TTL_MINUTES });
});

// Reset público somente com token de uso único e TTL de 30 minutos. A troca
// revoga todas as sessões e limpa o bloqueio progressivo de login.
router.post('/reset-password', validate(schemas.resetPassword), (req: Request, res: Response) => {
  const { token, new_password } = req.body;
  const hash = bcrypt.hashSync(new_password, 12);
  const user = resetPasswordWithToken(token, hash);
  if (!user) {
    logAudit('unknown', 'password_reset_failed', 'user', 'unknown');
    res.status(400).json({ error: 'Código de redefinição inválido ou expirado' });
    return;
  }
  revokeAllUserSessions(user.id);
  logAudit(user.id, 'password_reset', 'user', user.id);
  res.set('Cache-Control', 'no-store');
  res.clearCookie('token');
  res.json({ success: true, email: user.email });
});

function logAudit(userId: string, action: string, entity: string, entityId: string, details?: any) {
  try {
    db.prepare('INSERT INTO audit_log (id, user_id, action, entity_type, entity_id, details_json) VALUES (?,?,?,?,?,?)')
      .run(uuid(), userId, action, entity, entityId, JSON.stringify(details || {}));
  } catch {}
}

export default router;
