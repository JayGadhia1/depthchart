import { deflateSync } from 'node:zlib';

// The same blank PDF of n pages written two ways: its page objects in plain sight (PDF 1.4), or
// inside a compressed object stream behind an XRef stream (PDF 1.5), as pdfTeX and Ghostscript
// write them by default. From the round 2 review's gen-pdf.mjs.

function objects(n: number): Map<number, string> {
  const objs = new Map<number, string>();
  objs.set(1, '<< /Type /Catalog /Pages 2 0 R >>');
  objs.set(2, `<< /Type /Pages /Kids [${Array.from({ length: n }, (_, i) => `${i + 3} 0 R`).join(' ')}] /Count ${n} >>`);
  for (let i = 0; i < n; i++) objs.set(i + 3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>');
  return objs;
}

export function plainPdf(n: number): Buffer {
  const objs = objects(n);
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  for (const [num, body] of objs) {
    offsets[num] = Buffer.byteLength(out, 'latin1');
    out += `${num} 0 obj\n${body}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.size + 1}\n0000000000 65535 f \n`;
  for (let num = 1; num <= objs.size; num++) out += `${String(offsets[num]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.size + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** `length`: false writes the object stream's /Length as a reference, so its end is found by `endstream`. */
export function objectStreamPdf(n: number, { length = true }: { length?: boolean } = {}): Buffer {
  const objs = objects(n);
  const nums = [...objs.keys()];
  let header = '';
  let data = '';
  for (const num of nums) {
    header += `${num} ${Buffer.byteLength(data, 'latin1')} `;
    data += `${objs.get(num)}\n`;
  }
  const first = Buffer.byteLength(header, 'latin1');
  const stm = deflateSync(Buffer.from(header + data, 'latin1'));
  const objstmNum = n + 3;
  const xrefNum = n + 4;
  const parts = [Buffer.from('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const size = () => parts.reduce((sum, part) => sum + part.length, 0);
  const objstmOffset = size();
  const lengthEntry = length ? String(stm.length) : `${xrefNum + 1} 0 R`;
  parts.push(
    Buffer.from(`${objstmNum} 0 obj\n<< /Type /ObjStm /N ${nums.length} /First ${first} /Filter /FlateDecode /Length ${lengthEntry} >>\nstream\n`, 'latin1'),
    stm,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
  );
  const xrefOffset = size();
  const rows: Buffer[] = [];
  const row = (type: number, a: number, b: number) => {
    const r = Buffer.alloc(7);
    r.writeUInt8(type, 0);
    r.writeUInt32BE(a, 1);
    r.writeUInt16BE(b, 5);
    rows.push(r);
  };
  row(0, 0, 65535);
  nums.forEach((_, i) => row(2, objstmNum, i));
  row(1, objstmOffset, 0);
  row(1, xrefOffset, 0);
  const xdata = deflateSync(Buffer.concat(rows));
  parts.push(
    Buffer.from(`${xrefNum} 0 obj\n<< /Type /XRef /Size ${xrefNum + 1} /W [1 4 2] /Root 1 0 R /Filter /FlateDecode /Length ${xdata.length} >>\nstream\n`, 'latin1'),
    xdata,
    Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefOffset}\n%%EOF\n`, 'latin1'),
  );
  return Buffer.concat(parts);
}
