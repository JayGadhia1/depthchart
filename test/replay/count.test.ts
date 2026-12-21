import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { MAX_PDF_PAGES, pdfPageCount, pdfPages, requestTokens, roughTokens } from '../../src/replay/count.js';
import { objectStreamPdf, plainPdf } from './pdfs.js';

const pdf = (body: string) => Buffer.from(`%PDF-1.7\n${body}\n%%EOF`);

describe('pdfPages', () => {
  it('counts page objects, written with or without a space, and not the page tree', () => {
    expect(pdfPages(pdf('1 0 obj << /Type /Pages /Kids [2 0 R 3 0 R] >> endobj 2 0 obj << /Type /Page >> endobj 3 0 obj <</Type/Page/Parent 1 0 R>> endobj'))).toBe(2);
    // the tree's /Count, when it says more, is the count (round 3, N2)
    expect(pdfPages(pdf('1 0 obj << /Type /Pages /Count 9 >> endobj 2 0 obj << /Type /Page >> endobj 3 0 obj <</Type/Page/Parent 1 0 R>> endobj'))).toBe(9);
  });

  it('finds none in a PDF that shows none, and counts what shows in one with compressed streams', () => {
    expect(pdfPages(pdf('1 0 obj << /Type /Pages /Kids [] >> endobj'))).toBe(0);
    expect(pdfPages(pdf('1 0 obj << /Type /Page >> endobj 5 0 obj << /Type /ObjStm /N 40 >> stream x endstream endobj'))).toBe(1);
  });

  it('counts the pages inside compressed object streams, as PDF 1.5 writers put them (round 2, M1)', () => {
    expect(pdfPages(plainPdf(50))).toBe(50);
    expect(pdfPages(objectStreamPdf(50))).toBe(50);
    // a /Length given by reference: the stream ends at endstream
    expect(pdfPages(objectStreamPdf(7, { length: false }))).toBe(7);
    expect(pdfPageCount(objectStreamPdf(50))).toEqual({ pages: 50, known: true });
  });

  it('has no count for a PDF that shows no page, or whose object streams cannot be read (round 2, M1)', () => {
    expect(pdfPageCount(pdf('1 0 obj << /Type /Pages /Kids [] >> endobj')).known).toBe(false);
    // an object stream that is not what its filter says
    expect(pdfPageCount(pdf('1 0 obj << /Type /Page >> endobj 5 0 obj << /Type /ObjStm /N 40 /Filter /FlateDecode /Length 3 >> stream\nxyz\nendstream endobj'))).toEqual({ pages: 1, known: false });
    // a filter Depth Chart does not undo
    expect(pdfPageCount(pdf('5 0 obj << /Type /ObjStm /N 40 /Filter /LZWDecode >> stream\nxyz\nendstream endobj')).known).toBe(false);
  });

  /** How long `fn` takes, in ms. */
  const timed = <T>(fn: () => T): { value: T; ms: number } => {
    const started = performance.now();
    const value = fn();
    return { value, ms: performance.now() - started };
  };

  it('stays linear and bounded however many object streams a planted PDF holds (round 2, security review)', () => {
    // tens of thousands of object streams that are each fine to read: past a few thousand, no count
    const many = pdf(Array.from({ length: 40_000 }, (_, i) => `${i + 1} 0 obj << /Type /ObjStm /N 1 >> stream\nx\nendstream endobj`).join('\n'));
    const fine = timed(() => pdfPageCount(many));
    expect(fine.value.known).toBe(false);
    expect(fine.ms).toBeLessThan(1000);
    // markers with no stream after them: each search is bounded, and the first one ends the count
    const bare = pdf('/Type /ObjStm '.repeat(60_000));
    const none = timed(() => pdfPageCount(bare));
    expect(none.value.known).toBe(false);
    expect(none.ms).toBeLessThan(1000);
    // with no count, the worst case gives it the most pages
    for (const planted of [many, bare]) {
      const counted = requestTokens(inChatPdf(planted), 0, 600);
      expect(counted).toMatchObject({ pdfs: 1, uncountedPdfs: 1 });
      expect(counted.ceiling).toBeGreaterThanOrEqual(PDF_CEILING);
    }
  });

  it('stops inflating at the first stream that passes the limit, and has no count (round 2, security review)', () => {
    const bomb = deflateSync(Buffer.alloc(17 * 1024 * 1024));
    const streams = Array.from({ length: 100 }, (_, i) =>
      Buffer.concat([Buffer.from(`${i + 1} 0 obj << /Type /ObjStm /N 1 /Filter /FlateDecode /Length ${bomb.length} >> stream\n`, 'latin1'), bomb, Buffer.from('\nendstream endobj\n', 'latin1')]),
    );
    // after the bombs, an object stream that would show five more pages: it is never inflated
    const pages = deflateSync(Buffer.from('<< /Type /Page >>\n'.repeat(5), 'latin1'));
    const after = Buffer.concat([Buffer.from(`900 0 obj << /Type /ObjStm /N 5 /Filter /FlateDecode /Length ${pages.length} >> stream\n`, 'latin1'), pages, Buffer.from('\nendstream endobj\n', 'latin1')]);
    const bombs = Buffer.concat([Buffer.from('%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n', 'latin1'), ...streams, after, Buffer.from('%%EOF', 'latin1')]);
    const result = timed(() => pdfPageCount(bombs));
    expect(result.value).toEqual({ pages: 1, known: false });
    expect(result.ms).toBeLessThan(1000);
    // the real ones still count
    expect(pdfPageCount(plainPdf(50))).toEqual({ pages: 50, known: true });
    expect(pdfPageCount(objectStreamPdf(50))).toEqual({ pages: 50, known: true });
  });

  it('never skips later object streams on a declared /Length: a length that does not end at endstream leaves no count (round 2, security review)', () => {
    const stream = (num: number, pages: number, declared?: (data: Buffer) => number) => {
      const data = deflateSync(Buffer.from('<< /Type /Page >>\n'.repeat(pages), 'latin1'));
      const length = declared ? declared(data) : data.length;
      return Buffer.concat([Buffer.from(`${num} 0 obj << /Type /ObjStm /N ${pages} /Filter /FlateDecode /Length ${length} >> stream\n`, 'latin1'), data, Buffer.from('\nendstream endobj\n', 'latin1')]);
    };
    const head = Buffer.from('%PDF-1.5\n', 'latin1');
    const tail = Buffer.from('%%EOF', 'latin1');
    const honest = Buffer.concat([head, stream(1, 5), stream(2, 7), tail]);
    expect(pdfPageCount(honest)).toEqual({ pages: 12, known: true });
    // the first stream claims to run over the rest of the file, past the second one
    const covering = Buffer.concat([head, stream(1, 5, () => 100_000), stream(2, 7), tail]);
    const counted = pdfPageCount(covering);
    expect(counted.known === false || counted.pages >= 12).toBe(true);
    expect(counted.known).toBe(false);
    // a length that stops short of endstream, or runs past it
    expect(pdfPageCount(Buffer.concat([head, stream(1, 5, (data) => data.length - 3), stream(2, 7), tail])).known).toBe(false);
    expect(pdfPageCount(Buffer.concat([head, stream(1, 5, (data) => data.length + 40), stream(2, 7), tail])).known).toBe(false);
  });

  describe('crafted to read as one page (round 3, N2)', () => {
    const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>';
    /** An object stream holding n objects written as `dict`, compressed. */
    const objstm = (num: number, n: number, { marker = '/Type /ObjStm', dict = page } = {}) => {
      let header = '';
      let data = '';
      for (let i = 0; i < n; i++) {
        header += `${100 + i} ${data.length} `;
        data += `${dict}\n`;
      }
      const body = deflateSync(Buffer.from(header + data, 'latin1'));
      return Buffer.concat([
        Buffer.from(`${num} 0 obj\n<< ${marker} /N ${n} /First ${header.length} /Filter /FlateDecode /Length ${body.length} >>\nstream\n`, 'latin1'),
        body,
        Buffer.from('\nendstream\nendobj\n', 'latin1'),
      ]);
    };
    const visible = (n: number, dict = page) => Buffer.from(Array.from({ length: n }, (_, i) => `${10 + i} 0 obj\n${dict}\nendobj\n`).join(''), 'latin1');
    /** `count`: the page tree's /Count; left out, the tree says nothing about the pages. */
    const pdf = (count: number | null, ...parts: Buffer[]) =>
      Buffer.concat([
        Buffer.from(`%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages ${count === null ? '' : `/Count ${count} `}/Kids [] >>\nendobj\n`, 'latin1'),
        ...parts,
        Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'),
      ]);

    it('reads names written with #xx escapes: an object stream marked /Obj#53tm, pages typed /Pa#67e', () => {
      expect(pdfPageCount(pdf(null, visible(1), objstm(60, 49, { marker: '/Type /Obj#53tm' })))).toEqual({ pages: 50, known: true });
      expect(pdfPageCount(pdf(null, visible(1), objstm(60, 49, { dict: '<< /Type /Pa#67e /Parent 2 0 R /MediaBox [0 0 612 792] >>' })))).toEqual({ pages: 50, known: true });
      expect(pdfPageCount(pdf(null, visible(3, '<< /#54ype /Pag#65 /Parent 2 0 R >>')))).toEqual({ pages: 3, known: true });
    });

    it('takes the page tree’s /Count when it is more than the page objects found', () => {
      expect(pdfPageCount(pdf(50, visible(1)))).toEqual({ pages: 50, known: true });
      expect(pdfPageCount(pdf(2, visible(5)))).toEqual({ pages: 5, known: true });
    });

    it('has no count when objects that look like pages outnumber the pages counted, as pages with no /Type do', () => {
      const untyped = (n: number) => visible(n, '<< /Parent 2 0 R /MediaBox [0 0 612 792] >>');
      expect(pdfPageCount(pdf(null, untyped(49), visible(1)))).toMatchObject({ known: false });
      expect(pdfPageCount(pdf(null, objstm(60, 49, { dict: '<< /Parent 2 0 R /Contents 7 0 R >>' }), visible(1)))).toMatchObject({ known: false });
      // with the tree's /Count saying 50, the count is 50
      expect(pdfPageCount(pdf(50, untyped(49), visible(1)))).toEqual({ pages: 50, known: true });
      // what is not a page: a node of the tree with kids, an annotation's text /Contents, an outline item
      const others = visible(1, '<< /Type /Pages /Parent 2 0 R /Kids [] /MediaBox [0 0 612 792] >>');
      const notes = visible(4, '<< /Type /Annot /Subtype /Popup /Parent 30 0 R /Contents (a note) >>');
      const outline = visible(4, '<< /Title (Chapter) /Parent 40 0 R /Dest [10 0 R /Fit] >>');
      expect(pdfPageCount(pdf(null, visible(2), others, notes, outline))).toEqual({ pages: 2, known: true });
    });

    it('still counts the real 50-page PDFs, plain and compressed', () => {
      expect(pdfPageCount(plainPdf(50))).toEqual({ pages: 50, known: true });
      expect(pdfPageCount(objectStreamPdf(50))).toEqual({ pages: 50, known: true });
      expect(pdfPageCount(objectStreamPdf(7, { length: false }))).toEqual({ pages: 7, known: true });
    });
  });

  it('counts a PDF with no count once, at the expected figure’s one page, and says it has none', () => {
    const shown = requestTokens(inChatPdf(plainPdf(3)), 0, 600);
    expect(shown).toMatchObject({ pdfs: 1, pages: 3, uncountedPdfs: 0 });
    const hidden = requestTokens(inChatPdf(Buffer.from('%PDF-1.7\ncompressed objects\n%%EOF')), 0, 600);
    expect(hidden).toMatchObject({ pdfs: 1, pages: 1, uncountedPdfs: 1 });
  });
});

const inChatPdf = (bytes: Buffer) => ({ messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'a.pdf', file_data: `data:application/pdf;base64,${bytes.toString('base64')}` } }] }] });

/** The ceiling of one PDF: the most pages a provider accepts in one request, 600, at 4,600 tokens a page. */
const PDF_CEILING = 600 * 4600;
const b64 = (bytes: string | Buffer) => Buffer.from(bytes).toString('base64');
const inChat = (file: Record<string, unknown>) => ({ messages: [{ role: 'user', content: [{ type: 'file', file }, { type: 'text', text: 'Sum it up' }] }] });
const inClaude = (source: Record<string, unknown>) => ({ messages: [{ role: 'user', content: [{ type: 'document', source }] }] });

describe('a PDF’s ceiling does not depend on reading it (re-review 3)', () => {
  const visible = '%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n%%EOF';
  const cases: Array<[string, Record<string, unknown>]> = [
    ['a page named with an escape', inChat({ file_data: `data:application/pdf;base64,${b64('%PDF-1.7\n1 0 obj << /Type /#50age >> endobj\n%%EOF')}` })],
    ['pages in compressed objects behind an XRef stream', inChat({ file_data: `data:application/pdf;base64,${b64('%PDF-1.7\n5 0 obj << /Type /ObjStm /N 300 >> stream\nxx\nendstream endobj\n6 0 obj << /Type /XRef >> stream\nyy\nendstream endobj\n%%EOF')}` })],
    ['a /Count that disagrees with the page objects', inChat({ file_data: `data:application/pdf;base64,${b64('%PDF-1.7\n1 0 obj << /Type /Pages /Count 500 >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF')}` })],
    ['parameters before ;base64', inChat({ file_data: `data:application/pdf;name=report.pdf;charset=binary;base64,${b64(visible)}` })],
    ['a misleading media type in the data URL', inChat({ file_data: `data:text/plain;base64,${b64(visible)}` })],
    ['a misleading media type on an Anthropic document', inClaude({ type: 'base64', media_type: 'text/plain', data: b64(visible) })],
    ['no media type, but a .pdf name', inChat({ filename: 'Q3.PDF', file_data: `data:application/octet-stream;base64,${b64('not a pdf header, but named as one')}` })],
  ];
  it.each(cases)('%s: counted as a PDF, with a ceiling of 600 pages', (_name, body) => {
    const counted = requestTokens(body, 1000, 600);
    expect(counted).toMatchObject({ pdfs: 1, unboundedFiles: 0, textFiles: 0 });
    expect(counted.ceiling).toBeGreaterThanOrEqual(PDF_CEILING);
    // the expected figure counts the pages it shows, at least one
    expect(counted.tokens).toBeGreaterThanOrEqual(4600);
    expect(counted.tokens).toBeLessThan(PDF_CEILING);
  });
});

describe('the ceiling', () => {
  it('counts each PDF at the pages it is given, 1,000 for Google, and adds an allowance for tools', () => {
    const pdfBody = inChat({ file_data: `data:application/pdf;base64,${b64('%PDF-1.7')}` });
    expect(MAX_PDF_PAGES).toEqual({ anthropic: 600, openai: 600, google: 1000 });
    expect(requestTokens(pdfBody, 1000, MAX_PDF_PAGES.google).ceiling).toBeGreaterThanOrEqual(1000 * 4600);
    expect(requestTokens(pdfBody, 1000, MAX_PDF_PAGES.anthropic).ceiling).toBeLessThan(1000 * 4600);
    const plain = { messages: [{ role: 'user', content: 'Hi' }] };
    const withTools = { ...plain, tools: [{ name: 'f', input_schema: { type: 'object' } }] };
    expect(requestTokens(withTools, 1000, 600).ceiling - requestTokens(plain, 1000, 600).ceiling).toBeGreaterThanOrEqual(1000);
  });

  it('reads images in every content list: a custom tool’s output and a document’s content', () => {
    const png = `data:image/png;base64,${b64('png')}`;
    const custom = { input: [{ type: 'custom_tool_call_output', call_id: 'c', output: [{ type: 'input_image', image_url: png }] }] };
    const inDocument = inClaude({ type: 'content', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'cG5n' } }] });
    expect(requestTokens(custom, 1000, 600)).toMatchObject({ images: 1 });
    expect(requestTokens(inDocument, 1000, 600)).toMatchObject({ images: 1 });
  });
});

describe('any other inline file', () => {
  it('is counted by its text when it is UTF-8 text, whatever its media type', () => {
    const json = JSON.stringify({ rows: Array.from({ length: 200 }, (_, i) => ({ i, name: `row ${i}` })) });
    const counted = requestTokens(inChat({ file_data: `data:application/json;base64,${b64(json)}` }), 1000, 600);
    expect(counted).toMatchObject({ pdfs: 0, unboundedFiles: 0, textFiles: 1 });
  });

  it('has no bound when it is not UTF-8 text', () => {
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0xc3, 0x28, 0xa0, 0xa1]);
    for (const file_data of [`data:application/zip;base64,${b64(binary)}`, `data:text/plain;base64,${b64(binary)}`]) {
      expect(requestTokens(inChat({ file_data }), 1000, 600)).toMatchObject({ pdfs: 0, unboundedFiles: 1, textFiles: 0 });
    }
  });
});

describe('requestTokens', () => {
  it('reads a malformed inline file as text instead of failing', () => {
    const body = { messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'a.txt', file_data: 'data:text/plain,%E0%A4%A' } }] }] };
    expect(() => requestTokens(body, 1000, 600)).not.toThrow();
    expect(requestTokens(body, 1000, 600).tokens).toBeGreaterThan(0);
  });

  it('never puts the ceiling below the rough count', () => {
    for (const text of ['plain words here', '東京の天気', '!@#$'.repeat(100)]) {
      const counted = requestTokens({ messages: [{ role: 'user', content: text }] }, 1000, 600);
      expect(counted.ceiling).toBeGreaterThanOrEqual(counted.tokens);
      expect(roughTokens(text)).toBeLessThanOrEqual(Buffer.byteLength(text));
    }
  });
});
