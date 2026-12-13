import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { v4 as uuid } from 'uuid';
import db from '../db/schema.js';
import { UserPayload } from '../types/index.js';
import { env } from '../lib/env.js';

const JWT_SECRET = env.JWT_SECRET;
const JWT_EXPIRES_IN = '2h';
const REFRESH_EXPIRES_IN = 7 * 24 * 60 * 60 * 1000; // 7 days

/** Versão de sessão vigente do usuário (M1: incrementada na troca de senha). */
export function getTokenVersion(userId: string): number {
  try {
    const row = db.prepare('SELECT token_version FROM users WHERE id = ?').get(userId) as any;
    return row?.token_version ?? 0;
  } catch {
    return 0;
  }
}

export function generateToken(payload: UserPayload): string {
  // M1: todo access token carrega `jti` (revogável no logout) e `tv`
  // (versão de sessão, invalidada na troca de senha).
  return jwt.sign(
    { ...payload, jti: uuid(), tv: getTokenVersion(payload.id) },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN },
  );
}

export function generateRefreshToken(userId: string): string {
  const token = uuid();
  const expiresAt = new Date(Date.now() + REFRESH_EXPIRES_IN).toISOString();
  db.prepare('INSERT INTO refresh_tokens (id, user_id, expires_at) VALUES (?,?,?)').run(token, userId, expiresAt);
  return token;
}

export function verifyRefreshToken(token: string): { userId: string } | null {
  const row = db.prepare('SELECT user_id FROM refresh_tokens WHERE id = ? AND expires_at > datetime(\'now\')').get(token) as any;
  if (!row) return null;
  db.prepare('DELETE FROM refresh_tokens WHERE id = ?').run(token);
  return { userId: row.user_id };
}

/**
 * M1: revoga um access token (logout). A entrada na denylist expira junto
 * com o token, então o custo de armazenamento é limitado a ≤2h por logout.
 */
export function revokeAccessToken(token: string): void {
  try {
    const decoded = jwt.decode(token) as (jwt.JwtPayload & { jti?: string; id?: string }) | null;
    if (!decoded?.jti) return;
    const expiresAt = decoded.exp
      ? new Date(decoded.exp * 1000).toISOString()
      : new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    db.prepare('INSERT OR IGNORE INTO revoked_tokens (jti, user_id, expires_at) VALUES (?,?,?)')
      .run(decoded.jti, decoded.id ?? null, expiresAt);
    // Limpeza oportunista das entradas já expiradas.
    db.prepare("DELETE FROM revoked_tokens WHERE expires_at <= datetime('now')").run();
  } catch {
    // Token malformado: nada a revogar.
  }
}

export function isAccessTokenRevoked(jti: string): boolean {
  const row = db.prepare("SELECT jti FROM revoked_tokens WHERE jti = ? AND expires_at > datetime('now')").get(jti) as any;
  return !!row;
}

/**
 * M1: invalida TODAS as sessões do usuário (troca de senha): incrementa a
 * versão de sessão — todo access token anterior passa a ser rejeitado pelo
 * `authMiddleware` — e apaga os refresh tokens.
 */
export function revokeAllUserSessions(userId: string): void {
  db.prepare('UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = ?').run(userId);
  db.prepare('DELETE FROM refresh_tokens WHERE user_id = ?').run(userId);
}

export function getTokenFromReq(req: Request): string | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice(7);
  if (req.cookies?.token) return req.cookies.token;
  return null;
}

export function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  const token = getTokenFromReq(req);
  if (!token) {
    res.status(401).json({ error: 'Token não fornecido' });
    return;
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET) as UserPayload;
    // M1: token revogado no logout → 401.
    if (decoded.jti && isAccessTokenRevoked(decoded.jti)) {
      res.status(401).json({ error: 'Token inválido ou expirado' });
      return;
    }
    // M1: versão de sessão divergente (troca de senha) → 401.
    // Tokens emitidos antes desta correção não têm `tv` e continuam válidos
    // até expirarem (≤2h); só os tokens novos são invalidados por troca de
    // senha. É a transição sem derrubar as sessões ativas no deploy.
    if (decoded.tv !== undefined && decoded.tv !== getTokenVersion(decoded.id)) {
      res.status(401).json({ error: 'Token inválido ou expirado' });
      return;
    }
    req.user = decoded;
    next();
  } catch {
    res.status(401).json({ error: 'Token inválido ou expirado' });
  }
}

export function roleGuard(...roles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const role = req.user?.role;
    // Mega Admin (legado superadmin) passa em tudo; revenda NÃO tem bypass —
    // ela só entra onde 'reseller_admin' estiver explicitamente listado.
    const isMega = role === 'mega_admin' || role === 'superadmin';
    if (!role || (!isMega && !roles.includes(role))) {
      res.status(403).json({ error: 'Acesso não autorizado' });
      return;
    }
    next();
  };
}
