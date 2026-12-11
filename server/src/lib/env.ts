import 'dotenv/config';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`❌ Variável de ambiente obrigatória não definida: ${name}. Verifique o arquivo .env`);
  }
  return value;
}

function optionalEnv(name: string, defaultValue: string): string {
  return process.env[name] || defaultValue;
}

function validateProductionUrl(name: string, value: string): string {
  if (process.env.NODE_ENV === 'production' && /localhost|127\.0\.0\.1/i.test(value)) {
    throw new Error(`A variável ${name} não pode apontar para localhost em produção`);
  }
  return value;
}

function requireProductionSecret(name: string): string {
  const value = requireEnv(name);
  if (process.env.NODE_ENV === 'production' && value.length < 32) {
    throw new Error(`❌ ${name} deve ter no mínimo 32 caracteres em produção`);
  }
  return value;
}

export const env = {
  PORT: parseInt(optionalEnv('PORT', '3001'), 10),
  JWT_SECRET: (() => {
    const secret = requireEnv('JWT_SECRET');
    const weakSecrets = ['woobar-super-secret-key-change-in-production', 'secret', 'changeme', 'password'];
    if (weakSecrets.includes(secret.toLowerCase())) {
      throw new Error('❌ JWT_SECRET é muito fraco. Defina uma chave forte e única no .env');
    }
    if (secret.length < 32) {
      throw new Error('❌ JWT_SECRET deve ter no mínimo 32 caracteres. Gere uma com: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
    }
    return secret;
  })(),
  GEMINI_API_KEY: optionalEnv('GEMINI_API_KEY', ''),
  DATABASE_PATH: optionalEnv('DATABASE_PATH', './data/woobar.db'),
  APP_URL: validateProductionUrl('APP_URL', optionalEnv('APP_URL', 'http://localhost:3000')),
  NODE_ENV: optionalEnv('NODE_ENV', 'development'),
  CORS_ORIGIN: validateProductionUrl('CORS_ORIGIN', optionalEnv('CORS_ORIGIN', 'http://localhost:3000')),
  FISCAL_TOKEN: process.env.NODE_ENV === 'production' ? requireProductionSecret('FISCAL_TOKEN') : optionalEnv('FISCAL_TOKEN', ''),
  MEGA_ADMIN_EMAIL: optionalEnv('MEGA_ADMIN_EMAIL', ''),
  MEGA_ADMIN_PASSWORD: optionalEnv('MEGA_ADMIN_PASSWORD', ''),
  // M3: CAPTCHA do registro público (Turnstile ou hCaptcha). Sem
  // CAPTCHA_SECRET_KEY o registro prossegue sem verificação e registra um
  // alerta — o Paulo precisa escolher o provedor e cadastrar as chaves.
  CAPTCHA_PROVIDER: optionalEnv('CAPTCHA_PROVIDER', 'turnstile'),
  CAPTCHA_SECRET_KEY: optionalEnv('CAPTCHA_SECRET_KEY', ''),
  // M3: envio do e-mail de verificação. 'log' (padrão) só registra o link
  // no log em ambiente não-produtivo; o provedor real (Resend/SMTP) é
  // decisão pendente do Paulo — sem ele, o link não chega ao dono e a
  // ativação depende do Mega Admin (PATCH /api/users/:id com status active).
  EMAIL_PROVIDER: optionalEnv('EMAIL_PROVIDER', 'log'),
};
