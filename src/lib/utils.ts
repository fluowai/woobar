import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Formata um valor monetário em pt-BR (R$ 1.234,56).
 * Padrão único de moeda do front — usar em todas as telas em vez de
 * `R$ ${valor.toFixed(2)}`, que renderiza com ponto (R$ 0.00).
 */
export function formatBRL(value: number | string | null | undefined): string {
  const n = Number(value ?? 0);
  return (Number.isFinite(n) ? n : 0).toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  });
}

const MONTHS_PT: Record<string, number> = {
  jan: 0, fev: 1, mar: 2, abr: 3, mai: 4, jun: 5,
  jul: 6, ago: 7, set: 8, out: 9, nov: 10, dez: 11,
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
  july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
};

/**
 * Formata uma data de evento para pt-BR sem nunca devolver "Invalid Date".
 * Aceita ISO ("2026-06-01", "2026-06-01T16:00:00"), "12 Nov 2023",
 * "12/11/2023" e timestamps. Se não der para interpretar, devolve o texto
 * original (ou '' quando vazio) em vez de uma data inválida.
 */
export function formatEventDate(value: string | null | undefined): string {
  if (!value) return '';
  const raw = String(value).trim();
  if (!raw) return '';

  // ISO "YYYY-MM-DD" — interpretar como data local (evita fuso UTC virar dia anterior)
  const isoDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (isoDate) {
    const d = new Date(Number(isoDate[1]), Number(isoDate[2]) - 1, Number(isoDate[3]));
    return Number.isNaN(d.getTime()) ? raw : d.toLocaleDateString('pt-BR');
  }

  // "12/11/2023" (pt-BR) ANTES do parse genérico: new Date('12/11/2023')
  // lê como MM/DD (EUA) e trocaria dia e mês.
  const br = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  if (br) {
    const d = new Date(Number(br[3]), Number(br[2]) - 1, Number(br[1]));
    if (!Number.isNaN(d.getTime())) return d.toLocaleDateString('pt-BR');
  }

  // "12 Nov 2023" / "12 nov 2023" (mês em inglês ou português)
  const named = /^(\d{1,2})\s+([A-Za-zçã]+)\s+(\d{4})$/.exec(raw);
  if (named) {
    const month = MONTHS_PT[named[2].toLowerCase()];
    if (month !== undefined) {
      const d = new Date(Number(named[3]), month, Number(named[1]));
      if (!Number.isNaN(d.getTime())) return d.toLocaleDateString('pt-BR');
    }
  }

  const direct = new Date(raw);
  if (!Number.isNaN(direct.getTime())) return direct.toLocaleDateString('pt-BR');

  return raw;
}
