import { describe, it, expect } from 'vitest';
import { formatEventDate } from '../../src/lib/utils.js';

// #1 — Formatação de data de evento: nunca "Invalid Date"
describe('formatEventDate', () => {
  it('formata data ISO sem trocar o dia por causa do fuso', () => {
    expect(formatEventDate('2023-11-12')).toBe('12/11/2023');
  });

  it('formata data/hora ISO', () => {
    expect(formatEventDate('2023-11-12T20:00:00')).toBe('12/11/2023');
  });

  it('formata o formato legado "12 Nov 2023" (a causa do Invalid Date)', () => {
    expect(formatEventDate('12 Nov 2023')).toBe('12/11/2023');
    expect(formatEventDate('18 Nov 2023')).toBe('18/11/2023');
  });

  it('formata data pt-BR com barras', () => {
    expect(formatEventDate('12/11/2023')).toBe('12/11/2023');
  });

  it('devolve o texto original quando não dá para interpretar — nunca "Invalid Date"', () => {
    expect(formatEventDate('data esquisita')).toBe('data esquisita');
    expect(formatEventDate('')).toBe('');
    expect(formatEventDate(null)).toBe('');
  });
});
