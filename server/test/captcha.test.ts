import { describe, it, expect, afterEach, vi } from 'vitest';
import { verifyCaptcha } from '../src/lib/captcha.js';

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.CAPTCHA_SECRET_KEY;
  delete process.env.CAPTCHA_PROVIDER;
});

describe('verifyCaptcha (M3)', () => {
  it('sem chave configurada não impõe verificação (enforced: false)', async () => {
    delete process.env.CAPTCHA_SECRET_KEY;
    await expect(verifyCaptcha(undefined)).resolves.toEqual({ enforced: false, ok: true });
    await expect(verifyCaptcha('qualquer')).resolves.toEqual({ enforced: false, ok: true });
  });

  it('com chave e sem token → enforced, ok: false', async () => {
    process.env.CAPTCHA_SECRET_KEY = 'chave-teste';
    await expect(verifyCaptcha(undefined)).resolves.toEqual({ enforced: true, ok: false });
  });

  it('com chave, provedor aprovando → ok: true', async () => {
    process.env.CAPTCHA_SECRET_KEY = 'chave-teste';
    process.env.CAPTCHA_PROVIDER = 'turnstile';
    vi.stubGlobal('fetch', async () =>
      new Response(JSON.stringify({ success: true }), { status: 200 }));
    await expect(verifyCaptcha('token-valido')).resolves.toEqual({ enforced: true, ok: true });
  });

  it('com chave, provedor recusando → ok: false', async () => {
    process.env.CAPTCHA_SECRET_KEY = 'chave-teste';
    vi.stubGlobal('fetch', async () =>
      new Response(JSON.stringify({ success: false }), { status: 200 }));
    await expect(verifyCaptcha('token-falso')).resolves.toEqual({ enforced: true, ok: false });
  });

  it('falha de rede com o provedor → ok: false (fail closed)', async () => {
    process.env.CAPTCHA_SECRET_KEY = 'chave-teste';
    vi.stubGlobal('fetch', async () => { throw new Error('rede fora'); });
    await expect(verifyCaptcha('token')).resolves.toEqual({ enforced: true, ok: false });
  });
});
