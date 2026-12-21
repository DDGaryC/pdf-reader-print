const crypto = require('crypto');

// "Print as shown on screen": the pages arrive as pictures, drawn by the same code that
// draws the screen and the preview, and are put together here into a file for Sumatra.
// Some files name fonts they do not carry, or draw lines of no width; the screen and
// Sumatra each make their own choice about those, so the paper would differ from the
// screen. A picture leaves nothing to choose.
//
// Each page keeps the place, size and turn it had in the original, so everything that
// follows (turning landscape pages, several pages per sheet, scaling) works unchanged.

const MAX_PAGES = 5000;
const MAX_PAGE_BYTES = 160 * 1024 * 1024;
const MAX_PIXELS_SIDE = 20000;
const MAX_POINTS = 14400;
const QUARTER_TURNS = [0, 90, 180, 270];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

const pdfLib = () => require('@cantoo/pdf-lib');

// The picture inside a PNG file, as it is: PDF reads the same packed rows, so nothing
// has to be unpacked and packed again. Only plain 8-bit colour or grey without
// transparency, which is what an opaque canvas saves as; null for anything else.
function pngParts(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  let at = 8;
  let header = null;
  const data = [];
  while (at + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + 8);
    const start = at + 8;
    if (start + length + 4 > bytes.length) return null;
    if (type === 'IHDR') {
      header = {
        width: bytes.readUInt32BE(start),
        height: bytes.readUInt32BE(start + 4),
        depth: bytes[start + 8],
        colorType: bytes[start + 9],
        interlace: bytes[start + 12],
      };
    } else if (type === 'IDAT') {
      data.push(bytes.subarray(start, start + length));
    } else if (type === 'IEND') {
      break;
    }
    at = start + length + 4;
  }
  if (!header || data.length === 0 || header.depth !== 8 || header.interlace !== 0) return null;
  const colors = { 0: 1, 2: 3 }[header.colorType];
  if (!colors) return null;
  return { width: header.width, height: header.height, colors, data: Buffer.concat(data) };
}

const isNumber = (n) => Number.isFinite(n) && Math.abs(n) <= MAX_POINTS;

function validPage(page) {
  if (!page || typeof page !== 'object') return false;
  const { kind, bytes, box, rotate } = page;
  return (kind === 'png' || kind === 'jpeg')
    && (bytes instanceof Uint8Array) && bytes.length > 0 && bytes.length <= MAX_PAGE_BYTES
    && Array.isArray(box) && box.length === 4 && box.every(isNumber) && box[2] > box[0] && box[3] > box[1]
    && QUARTER_TURNS.includes(rotate);
}

// One file being put together, a page at a time, in the order the pages will print.
class RasterJob {
  #doc = null;
  #pages = 0;

  get pageCount() {
    return this.#pages;
  }

  async addPage(page) {
    if (!validPage(page) || this.#pages >= MAX_PAGES) throw Object.assign(new Error('bad page'), { code: 'BAD_REQUEST' });
    const { PDFDocument, PDFName, concatTransformationMatrix, degrees, drawObject, popGraphicsState, pushGraphicsState } = pdfLib();
    this.#doc ??= await PDFDocument.create();
    const doc = this.#doc;
    const bytes = Buffer.from(page.bytes.buffer, page.bytes.byteOffset, page.bytes.byteLength);
    const [left, bottom, right, top] = page.box;

    let ref;
    const png = page.kind === 'png' ? pngParts(bytes) : null;
    if (png) {
      if (png.width > MAX_PIXELS_SIDE || png.height > MAX_PIXELS_SIDE) throw Object.assign(new Error('too big'), { code: 'BAD_REQUEST' });
      const stream = doc.context.stream(png.data, {
        Type: 'XObject',
        Subtype: 'Image',
        Width: png.width,
        Height: png.height,
        ColorSpace: png.colors === 3 ? 'DeviceRGB' : 'DeviceGray',
        BitsPerComponent: 8,
        Filter: 'FlateDecode',
        DecodeParms: { Predictor: 15, Colors: png.colors, BitsPerComponent: 8, Columns: png.width },
      });
      ref = doc.context.register(stream);
    } else {
      // A photograph, or a PNG of a kind that has to be unpacked first.
      const image = page.kind === 'jpeg' ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
      ref = image.ref;
    }

    const sheet = doc.addPage([right - left, top - bottom]);
    sheet.setMediaBox(left, bottom, right - left, top - bottom);
    if (page.rotate) sheet.setRotation(degrees(page.rotate));
    const name = sheet.node.newXObject('Page', ref);
    sheet.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(right - left, 0, 0, top - bottom, left, bottom),
      drawObject(name),
      popGraphicsState(),
    );
    this.#pages++;
    return this.#pages;
  }

  async save() {
    if (!this.#doc || this.#pages === 0) throw Object.assign(new Error('no pages'), { code: 'BAD_REQUEST' });
    const bytes = await this.#doc.save();
    this.#doc = null;
    return bytes;
  }
}

// The jobs being put together, each known by a random id and by the window that started it.
class RasterJobs {
  #jobs = new Map();

  begin(owner) {
    // A window prints one thing at a time, so anything it left unfinished is dropped.
    this.dropOwner(owner);
    const id = crypto.randomUUID();
    this.#jobs.set(id, { job: new RasterJob(), owner });
    return id;
  }

  async addPage(id, owner, page) {
    const entry = this.#jobs.get(id);
    if (!entry || entry.owner !== owner) throw Object.assign(new Error('no such job'), { code: 'BAD_REQUEST' });
    return entry.job.addPage(page);
  }

  // Hands the job over for printing; it is forgotten here.
  take(id, owner) {
    const entry = this.#jobs.get(id);
    if (!entry || entry.owner !== owner) return null;
    this.#jobs.delete(id);
    return entry.job;
  }

  drop(id, owner) {
    if (this.#jobs.get(id)?.owner === owner) this.#jobs.delete(id);
  }

  dropOwner(owner) {
    for (const [id, entry] of this.#jobs) if (entry.owner === owner) this.#jobs.delete(id);
  }

  get size() {
    return this.#jobs.size;
  }
}

module.exports = { pngParts, validPage, RasterJob, RasterJobs };
