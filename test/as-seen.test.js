// Version 1.5: printing a file the way the screen shows it, from pictures of its pages.
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const { PDFDict, PDFDocument, PDFName, PDFStream } = require('@cantoo/pdf-lib');

// A PNG the way a canvas saves it. colorType 2 is plain colour, 6 colour with transparency.
function png(width, height, colorType = 2) {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = colorType;
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const rows = Buffer.alloc((width * channels + 1) * height, 0x40);
  for (let y = 0; y < height; y++) rows[y * (width * channels + 1)] = 0;
  const packed = zlib.deflateSync(rows);
  // Two data chunks, as a real file may have.
  const half = Math.floor(packed.length / 2);
  return {
    file: Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
      chunk('IHDR', header),
      chunk('IDAT', packed.subarray(0, half)),
      chunk('IDAT', packed.subarray(half)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
    packed,
    rows,
  };
}

const jpeg = (width, height) => Buffer.from([0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255,
  0x03, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1, 0xFF, 0xD9]);

test('a plain PNG is taken apart without unpacking it; other kinds are left to the slow way', () => {
  const { pngParts } = require('../lib/raster');
  const colour = png(7, 5);
  const parts = pngParts(colour.file);
  assert.deepStrictEqual([parts.width, parts.height, parts.colors], [7, 5, 3]);
  assert.ok(parts.data.equals(colour.packed), 'the packed rows are the same bytes, joined');
  assert.strictEqual(pngParts(png(4, 4, 0).file).colors, 1);
  assert.strictEqual(pngParts(png(4, 4, 6).file), null, 'transparency is not handled this way');
  assert.strictEqual(pngParts(Buffer.from('not a picture, not even close to one at all')), null);
  assert.strictEqual(pngParts(colour.file.subarray(0, 40)), null);
});

test('pictures of pages become a file whose pages sit where the originals did', async () => {
  const { RasterJob } = require('../lib/raster');
  const job = new RasterJob();
  const picture = png(30, 40);
  assert.strictEqual(await job.addPage({ kind: 'png', bytes: new Uint8Array(picture.file), box: [10, 20, 310, 420], rotate: 90 }), 1);
  assert.strictEqual(await job.addPage({ kind: 'jpeg', bytes: new Uint8Array(jpeg(200, 100)), box: [0, 0, 842, 595], rotate: 0 }), 2);
  assert.strictEqual(job.pageCount, 2);
  const doc = await PDFDocument.load(await job.save());
  assert.strictEqual(doc.getPageCount(), 2);
  const first = doc.getPage(0);
  assert.deepStrictEqual(first.getMediaBox(), { x: 10, y: 20, width: 300, height: 400 });
  assert.strictEqual(first.getRotation().angle, 90);
  assert.strictEqual(first.node.Resources().lookupMaybe(PDFName.of('Font'), PDFDict)?.keys().length ?? 0, 0, 'no fonts are left to choose');
  const drawn = first.node.Resources().lookup(PDFName.of('XObject'), PDFDict);
  const image = drawn.lookup(drawn.keys()[0], PDFStream);
  assert.strictEqual(String(image.dict.get(PDFName.of('Filter'))), '/FlateDecode');
  const parms = image.dict.lookup(PDFName.of('DecodeParms'), PDFDict);
  assert.deepStrictEqual(['Predictor', 'Colors', 'Columns'].map((key) => parms.lookup(PDFName.of(key)).asNumber()), [15, 3, 30]);
  assert.ok(zlib.inflateSync(Buffer.from(image.contents)).equals(picture.rows), 'the rows unpack to what was drawn');
  const second = doc.getPage(1);
  assert.deepStrictEqual([second.getSize().width, second.getSize().height, second.getRotation().angle], [842, 595, 0]);
  await assert.rejects(job.save(), { code: 'BAD_REQUEST' }, 'a job is used once');
});

test('page pictures that make no sense are refused', async () => {
  const { RasterJob, validPage } = require('../lib/raster');
  const good = { kind: 'png', bytes: new Uint8Array(png(3, 3).file), box: [0, 0, 100, 100], rotate: 0 };
  assert.ok(validPage(good));
  for (const bad of [
    { ...good, kind: 'gif' },
    { ...good, bytes: new Uint8Array(0) },
    { ...good, bytes: 'text' },
    { ...good, box: [0, 0, 0, 100] },
    { ...good, box: [0, 0, 100] },
    { ...good, box: [0, 0, 1e9, 100] },
    { ...good, rotate: 45 },
    null,
  ]) {
    assert.ok(!validPage(bad), JSON.stringify(bad)?.slice(0, 60));
    await assert.rejects(new RasterJob().addPage(bad), { code: 'BAD_REQUEST' });
  }
  await assert.rejects(new RasterJob().save(), { code: 'BAD_REQUEST' }, 'nothing to print');
});

test('each window only reaches its own pictures, and they are forgotten once printed', async () => {
  const { RasterJobs } = require('../lib/raster');
  const jobs = new RasterJobs();
  const page = { kind: 'png', bytes: new Uint8Array(png(3, 3).file), box: [0, 0, 100, 100], rotate: 0 };
  const mine = jobs.begin(1);
  const theirs = jobs.begin(2);
  await jobs.addPage(mine, 1, page);
  await assert.rejects(jobs.addPage(mine, 2, page), { code: 'BAD_REQUEST' });
  assert.strictEqual(jobs.take(mine, 2), null);
  const job = jobs.take(mine, 1);
  assert.strictEqual(job.pageCount, 1);
  assert.strictEqual(jobs.take(mine, 1), null, 'taken once');
  const second = jobs.begin(2);
  assert.strictEqual(jobs.take(theirs, 2), null, 'starting again drops what the window left unfinished');
  jobs.drop(second, 1);
  assert.strictEqual(jobs.size, 1, 'another window cannot drop it');
  jobs.dropOwner(2);
  assert.strictEqual(jobs.size, 0);
});

test('several pages per sheet can be laid out from page pictures', async () => {
  const { RasterJob } = require('../lib/raster');
  const { buildSheets } = require('../lib/n-up');
  const job = new RasterJob();
  for (let i = 0; i < 2; i++) await job.addPage({ kind: 'png', bytes: new Uint8Array(png(20, 28).file), box: [0, 0, 595.28, 841.89], rotate: 0 });
  const [w, h] = [595.28, 841.89];
  const sheets = await buildSheets(await job.save(), {
    width: w, height: h, rotate: 90, border: true,
    sheets: [{ slots: [
      { page: 1, box: [0, 0, w, h], matrix: [0.5, 0, 0, 0.5, 0, 0] },
      { page: 2, box: [0, 0, w, h], matrix: [0.5, 0, 0, 0.5, w / 2, 0] },
    ] }],
  });
  assert.strictEqual((await PDFDocument.load(sheets)).getPageCount(), 1);
});

test('lines of no width are noticed, ordinary lines are not', async () => {
  const { hasThinStrokes, riskWords, hasRisks } = await import('../renderer/print-raster.js');
  const OPS = { setLineWidth: 2, setGState: 9, save: 10, restore: 11, stroke: 20, closeStroke: 21, fillStroke: 24, eoFillStroke: 25, closeFillStroke: 26, closeEOFillStroke: 27, constructPath: 91, fill: 22 };
  const run = (...steps) => hasThinStrokes(steps.map(([fn]) => fn), steps.map(([, args]) => args ?? null), OPS);
  assert.ok(run([OPS.setLineWidth, [0]], [OPS.constructPath, []], [OPS.stroke]));
  assert.ok(!run([OPS.setLineWidth, [0.57]], [OPS.constructPath, []], [OPS.stroke]));
  assert.ok(!run([OPS.constructPath, []], [OPS.stroke]), 'the width starts at 1');
  assert.ok(!run([OPS.setLineWidth, [0]], [OPS.constructPath, []], [OPS.fill]), 'a filled shape has no line');
  assert.ok(!run([OPS.save], [OPS.setLineWidth, [0]], [OPS.restore], [OPS.constructPath, []], [OPS.stroke]), 'a width set aside comes back');
  assert.ok(run([OPS.setGState, [[['LW', 0.01], ['CA', 1]]]], [OPS.closeFillStroke]));
  assert.strictEqual(riskWords({ fonts: ['MSungStd-Light-Acro'], thinLines: false }), '有字型沒放在檔案裡');
  assert.strictEqual(riskWords({ fonts: [], thinLines: true }), '有很細的線');
  assert.strictEqual(riskWords({ fonts: ['A', 'B'], thinLines: true }), '有字型沒放在檔案裡，也有很細的線');
  assert.ok(hasRisks({ fonts: [], thinLines: true }) && hasRisks({ fonts: ['A'], thinLines: false }));
  assert.ok(!hasRisks({ fonts: [], thinLines: false }) && !hasRisks(null));
});

test('only the pages that print are drawn, and a layout is renumbered to match', async () => {
  const { rasterOrder } = await import('../renderer/print-raster.js');
  assert.deepStrictEqual(rasterOrder([3, 5, 9]), { pageNumbers: [3, 5, 9], sheets: null });
  const plan = {
    width: 595, height: 842, rotate: 0, border: false,
    sheets: [
      { slots: [{ page: 7, box: [0, 0, 1, 1], matrix: [1, 0, 0, 1, 0, 0] }, { page: 3, box: [0, 0, 1, 1], matrix: [1, 0, 0, 1, 0, 0] }] },
      { slots: [{ page: 9, box: [0, 0, 1, 1], matrix: [1, 0, 0, 1, 0, 0] }, { page: 7, box: [0, 0, 2, 2], matrix: [1, 0, 0, 1, 0, 0] }] },
    ],
  };
  const order = rasterOrder([3, 7, 9], plan);
  assert.deepStrictEqual(order.pageNumbers, [7, 3, 9]);
  assert.deepStrictEqual(order.sheets.sheets.map(({ slots }) => slots.map((slot) => slot.page)), [[1, 2], [3, 1]]);
  assert.deepStrictEqual(order.sheets.sheets[1].slots[1].box, [0, 0, 2, 2], 'everything else about a place stays');
  assert.strictEqual(plan.sheets[0].slots[0].page, 7, 'the plan itself is not changed');
  assert.deepStrictEqual([order.sheets.width, order.sheets.rotate, order.sheets.border], [595, 0, false]);
});

test('the fonts every program brings along are no reason to print from pictures', async () => {
  const { isStandardFontName } = await import('../renderer/print-raster.js');
  for (const name of ['Helvetica', 'Helvetica-Bold', 'Helvetica-BoldOblique', 'Times-Roman', 'Times-BoldItalic', 'Courier', 'Symbol', 'ZapfDingbats',
    'Arial', 'Arial,Bold', 'ArialMT', 'Arial-BoldMT', 'TimesNewRoman', 'TimesNewRomanPSMT', 'TimesNewRomanPS-BoldMT', 'Times New Roman,Italic', 'CourierNew', 'CourierNewPSMT', 'ABCDEF+Helvetica']) {
    assert.ok(isStandardFontName(name), name);
  }
  for (const name of ['MSungStd-Light-Acro', 'MSungStd-Light-Acro,Bold', 'MingLiU', 'PMingLiU', 'DFKai-SB', 'MicrosoftJhengHei', 'DroidSansFallback,Bold', 'HelveticaNeue', 'Calibri', '', null]) {
    assert.ok(!isStandardFontName(name), String(name));
  }
});
