import { describe, it, expect } from 'vitest';
import { formatBRL } from '../../src/lib/utils.js';

// O Intl pt-BR usa espaço inquebrável (U+00A0) após "R$" — normalizar para
// comparar o texto visível.
const norm = (v: string) => v.replace(/\u00A0/g, ' ');

// B2 (pós-PR #1) — moeda padronizada em pt-BR (vírgula) em todas as telas.
// Antes, só o Dashboard usava pt-BR ("R$ 0,00"); as demais telas usavam
// `R$ ${valor.toFixed(2)}` ("R$ 0.00").
describe('formatBRL', () => {
  it('formata zero como o Dashboard (vírgula pt-BR)', () => {
    expect(norm(formatBRL(0))).toBe('R$ 0,00');
  });

  it('usa vírgula decimal e ponto de milhar', () => {
    expect(norm(formatBRL(18))).toBe('R$ 18,00');
    expect(norm(formatBRL(1234.56))).toBe('R$ 1.234,56');
  });

  it('aceita string e nulo sem quebrar', () => {
    expect(norm(formatBRL('29.9'))).toBe('R$ 29,90');
    expect(norm(formatBRL(null))).toBe('R$ 0,00');
    expect(norm(formatBRL(undefined))).toBe('R$ 0,00');
  });

  it('nunca devolve o formato com ponto (R$ 0.00)', () => {
    expect(norm(formatBRL(0))).not.toContain('.00');
    expect(norm(formatBRL(29.9))).not.toBe('R$ 29.90');
  });
});
