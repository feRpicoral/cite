// Minimal single-purpose PDF writer for the demo seed. Emits uncompressed
// PDF 1.4 with the built-in Helvetica fonts, which every viewer (including
// pdfjs-dist) renders without embedded font programs. Kept in-repo instead of
// adding a PDF library because the seed also needs exact glyph metrics to
// fabricate the citation bounding boxes the viewer highlights.

export const PAGE_WIDTH = 612;
export const PAGE_HEIGHT = 792;

export type FontName = "regular" | "bold";

export interface TextLine {
  x: number;
  /** Baseline y in PDF user space (origin bottom-left). */
  y: number;
  font: FontName;
  size: number;
  text: string;
}

export interface PdfPage {
  lines: TextLine[];
}

// AFM advance widths (1/1000 em) for chars 32..126 of the standard-14 fonts.
// Source: Adobe Core 14 AFM files (Helvetica.afm / Helvetica-Bold.afm).
// prettier-ignore
const HELVETICA_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
// prettier-ignore
const HELVETICA_BOLD_WIDTHS = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

const WIDTHS: Record<FontName, number[]> = {
  regular: HELVETICA_WIDTHS,
  bold: HELVETICA_BOLD_WIDTHS,
};

// Helvetica vertical metrics (1/1000 em), same for regular and bold.
const ASCENDER = 718;
const DESCENDER = 207;

const FIRST_CHAR = 32;
const LAST_CHAR = 126;
const FALLBACK_WIDTH = 556;

export function textWidth(text: string, font: FontName, size: number): number {
  const table = WIDTHS[font];
  let units = 0;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    units += code >= FIRST_CHAR && code <= LAST_CHAR ? table[code - FIRST_CHAR]! : FALLBACK_WIDTH;
  }
  return (units / 1000) * size;
}

export function fontAscent(size: number): number {
  return (ASCENDER / 1000) * size;
}

export function fontDescent(size: number): number {
  return (DESCENDER / 1000) * size;
}

function escapeText(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function contentStream(page: PdfPage): string {
  const ops = page.lines.map((line) => {
    const font = line.font === "bold" ? "/F2" : "/F1";
    return `BT ${font} ${line.size} Tf ${line.x} ${line.y} Td (${escapeText(line.text)}) Tj ET`;
  });
  return ops.join("\n");
}

/**
 * Serializes pages into a complete PDF file. Only ASCII text is supported —
 * exactly what the seed fixture uses — so strings map 1:1 to bytes and the
 * xref offsets stay trivially correct.
 */
export function buildPdf(pages: PdfPage[]): Buffer {
  const objects: string[] = [];
  const pageCount = pages.length;
  const firstPageObj = 5;

  objects.push(`<< /Type /Catalog /Pages 2 0 R >>`);
  const kids = pages.map((_, i) => `${firstPageObj + i} 0 R`).join(" ");
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`);
  objects.push(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`);
  objects.push(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>`);

  pages.forEach((_, i) => {
    const contentsObj = firstPageObj + pageCount + i;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
        `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentsObj} 0 R >>`,
    );
  });

  pages.forEach((page) => {
    const stream = contentStream(page);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });

  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });

  const xrefStart = body.length;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    xref += `${offset.toString().padStart(10, "0")} 00000 n \n`;
  }
  const trailer =
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n` + `startxref\n${xrefStart}\n%%EOF\n`;

  return Buffer.from(body + xref + trailer, "latin1");
}
