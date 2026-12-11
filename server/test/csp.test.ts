import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import app from '../src/app.js';

let server: http.Server;
let base: string;

beforeAll(async () => {
  server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => new Promise<void>(resolve => {
  server.close(() => resolve());
}));

// B6 (pentest 2026-12-11): o CSP permitia 'unsafe-inline' em script-src e
// style-src, o que enfraquece a defesa em profundidade contra XSS (M2).
describe('B6 — CSP sem unsafe-inline', () => {
  it('Content-Security-Policy não contém unsafe-inline em script-src nem style-src', async () => {
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(200);
    const csp = res.headers.get('content-security-policy');
    expect(csp).toBeTruthy();
    expect(csp).not.toContain("'unsafe-inline'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
  });

  it('mantém as origens do Google Maps (script) e fontes externas (style)', async () => {
    const res = await fetch(`${base}/api/health`);
    const csp = res.headers.get('content-security-policy') || '';
    expect(csp).toContain('https://maps.googleapis.com');
    expect(csp).toContain('https://fonts.googleapis.com');
  });
});
