export interface UserPayload {
  id: string;
  name: string;
  email: string;
  role: string;
  /** Em runtime é null para Mega Admin e revenda (escopo é a plataforma / a revenda). */
  establishment_id: string;
  /** Revenda white-label do usuário/restaurante; null = direto WooTech. */
  reseller_id?: string | null;
  /** M1: id único do token (denylist no logout). */
  jti?: string;
  /** M1: versão de sessão do usuário (invalidada na troca de senha). */
  tv?: number;
  is_impersonated?: boolean;
  impersonated_by?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: UserPayload;
    }
  }
}
