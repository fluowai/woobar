import QRCode from 'qrcode';

export interface PdfTicket {
  establishment: string;
  title: string;
  subtitle?: string;
  code: string;
  lines?: Array<{ label: string; value: string }>;
}

function esc(text: string): string {
  return String(text || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7E]/g, '');
}

/**
 * PDF simples (1 página por ficha/ingresso) gerado sem dependência nova:
 * QR desenhado como retângulos vetoriais a partir da matriz do `qrcode`.
 * Cada ficha tem QR único assinado — vale uma leitura só.
 */
export function buildTicketsPdf(tickets: PdfTicket[]): Buffer {
  const objects: string[] = [];
  const pageIds: number[] = [];
  let nextId = 1;
  const catalogId = nextId++;
  const pagesId = nextId++;
  const fontId = nextId++;
  const fontBoldId = nextId++;

  const contents: Array<{ pageId: number; contentId: number; stream: string }> = [];

  for (const ticket of tickets) {
    const qr = QRCode.create(ticket.code, { errorCorrectionLevel: 'M' });
    const size = qr.modules.size;
    const data = qr.modules.data;
    const qrBox = 220;
    const cell = qrBox / size;
    const qrX = (595 - qrBox) / 2;
    const qrTop = 560;

    let stream = '';
    stream += '0.07 0.07 0.07 rg\n';
    stream += `BT /F2 22 Tf 60 770 Td (${esc(ticket.establishment)}) Tj ET\n`;
    stream += `BT /F2 18 Tf 60 738 Td (${esc(ticket.title)}) Tj ET\n`;
    if (ticket.subtitle) stream += `BT /F1 14 Tf 60 714 Td (${esc(ticket.subtitle)}) Tj ET\n`;
    // Fundo branco do QR
    stream += `1 1 1 rg ${qrX - 12} ${qrTop - qrBox - 12} ${qrBox + 24} ${qrBox + 24} re f\n`;
    stream += '0 0 0 rg\n';
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (data[y * size + x]) {
          const px = qrX + x * cell;
          const py = qrTop - (y + 1) * cell;
          stream += `${px.toFixed(2)} ${py.toFixed(2)} ${cell.toFixed(2)} ${cell.toFixed(2)} re f\n`;
        }
      }
    }
    let ty = qrTop - qrBox - 52;
    for (const line of ticket.lines || []) {
      stream += `BT /F1 13 Tf 60 ${ty} Td (${esc(line.label)}: ${esc(line.value)}) Tj ET\n`;
      ty -= 22;
    }
    stream += `BT /F1 10 Tf 60 ${ty - 8} Td (Codigo de uso unico - apresente no balcao/portaria. Vale uma leitura so.) Tj ET\n`;
    stream += `BT /F1 8 Tf 60 48 Td (Woobar - ficha digital) Tj ET\n`;

    const contentId = nextId++;
    const pageId = nextId++;
    pageIds.push(pageId);
    contents.push({ pageId, contentId, stream });
  }

  objects[catalogId] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  objects[fontId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  objects[fontBoldId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>';
  for (const c of contents) {
    objects[c.contentId] = `<< /Length ${Buffer.byteLength(c.stream)} >>\nstream\n${c.stream}endstream`;
    objects[c.pageId] = `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 595 842] /Contents ${c.contentId} 0 R /Resources << /Font << /F1 ${fontId} 0 R /F2 ${fontBoldId} 0 R >> >> >>`;
  }

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let i = 1; i < nextId; i++) {
    offsets[i] = Buffer.byteLength(pdf);
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${nextId}\n0000000000 65535 f \n`;
  for (let i = 1; i < nextId; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${nextId} /Root ${catalogId} 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, 'utf8');
}
