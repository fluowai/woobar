export interface UserPayload {
  id: string;
  name: string;
  email: string;
  role: string;
  establishment_id: string;
  /** M1: id único do token (denylist no logout). */
  jti?: string;
  /** M1: versão de sessão do usuário (invalidada na troca de senha). */
  tv?: number;
}

declare global {
  namespace Express {
    interface Request {
      user?: UserPayload;
    }
  }
}
