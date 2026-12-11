import { env } from './env.js';
import { logger } from './logger.js';

const VERIFY_URLS: Record<string, string> = {
  // Cloudflare Turnstile
  turnstile: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
  // hCaptcha / reCAPTCHA v2 (mesmo formato de verificação server-side)
  hcaptcha: 'https://api.hcaptcha.com/siteverify',
  recaptcha: 'https://www.google.com/recaptcha/api/siteverify',
};

let warnedMissingKey = false;

/**
 * M3: verifica o token de CAPTCHA do registro público junto ao provedor.
 *
 * - Sem CAPTCHA_SECRET_KEY configurada, devolve `{ enforced: false }` e o
 *   registro prossegue (com alerta no log, uma vez por processo) — o Paulo
 *   precisa escolher o provedor e cadastrar as chaves para a verificação
 *   passar a valer. Bloquear o cadastro antes disso travaria o onboarding.
 * - Com chave configurada, o token é obrigatório e precisa ser validado
 *   pelo provedor; qualquer falha devolve `{ enforced: true, ok: false }`.
 */
export async function verifyCaptcha(
  token: string | undefined,
  remoteIp?: string,
): Promise<{ enforced: boolean; ok: boolean }> {
  // Lido de process.env a cada chamada (não do singleton env.ts, avaliado no
  // import) para permitir ligar/desligar o CAPTCHA sem reiniciar o processo.
  const secretKey = process.env.CAPTCHA_SECRET_KEY || env.CAPTCHA_SECRET_KEY;
  const provider = process.env.CAPTCHA_PROVIDER || env.CAPTCHA_PROVIDER;
  if (!secretKey) {
    if (!warnedMissingKey) {
      warnedMissingKey = true;
      logger.warn('CAPTCHA do registro público DESATIVADO: CAPTCHA_SECRET_KEY não configurada');
    }
    return { enforced: false, ok: true };
  }
  if (!token) return { enforced: true, ok: false };

  const url = VERIFY_URLS[provider] || VERIFY_URLS.turnstile;
  try {
    const params = new URLSearchParams({ secret: env.CAPTCHA_SECRET_KEY, response: token });
    if (remoteIp) params.set('remoteip', remoteIp);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    const data = (await res.json()) as any;
    return { enforced: true, ok: data?.success === true };
  } catch (err: any) {
    logger.error('Falha ao verificar CAPTCHA', { error: err?.message });
    return { enforced: true, ok: false };
  }
}
