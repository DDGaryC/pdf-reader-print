// "照畫面的樣子印": the pages are drawn here, by the same code that draws the screen
// and the preview, and sent to the main program as pictures to print from.
//
// It is for files that leave choices to whoever shows them: fonts that are named but
// not carried in the file, and lines of no width ("as thin as the device can draw").
// The screen and Sumatra choose differently, so the paper differs from the screen;
// a hairline that is one pixel on screen is one dot of a 600 dpi printer, 0.04 mm.

const PRINT_DPI = 600;
// A4 at 600 dpi is about 35 million; bigger paper is drawn a little coarser instead.
const MAX_PIXELS = 40 * 1000 * 1000;
// Lines thinner than this are drawn this thick, so they can be seen on paper.
const MIN_LINE_POINTS = 0.25;
// Text and drawings pack small without loss; a page that does not is a photograph.
const PNG_LIMIT_BYTES = 16 * 1024 * 1024;
const JPEG_QUALITY = 0.92;
// Looking for trouble reads each page's drawing commands, so only the first pages are checked.
const PAGES_CHECKED = 12;
const THIN_LINE_POINTS = 0.06;

// Whether a page strokes a path with a line of (almost) no width. fnArray and argsArray
// are a page's drawing commands from pdf.js; OPS its table of command numbers.
export function hasThinStrokes(fnArray, argsArray, OPS) {
  const strokes = new Set([OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
  const saved = [];
  let width = 1;
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    if (fn === OPS.setLineWidth) {
      width = Number(argsArray[i]?.[0]);
    } else if (fn === OPS.setGState) {
      for (const [key, value] of argsArray[i]?.[0] ?? []) if (key === 'LW') width = Number(value);
    } else if (fn === OPS.save) {
      saved.push(width);
    } else if (fn === OPS.restore) {
      width = saved.pop() ?? width;
    } else if (strokes.has(fn) && Number.isFinite(width) && width < THIN_LINE_POINTS) {
      return true;
    }
  }
  return false;
}

// The fourteen fonts every PDF program brings its own copy of (and the names Windows
// gives the same faces). Files rarely carry them, and they come out alike everywhere,
// bold included, so they are no reason to print from pictures.
export function isStandardFontName(name) {
  const plain = String(name ?? '').replace(/^[A-Z]{6}\+/, '').replace(/[\s_]/g, '');
  return /^(Helvetica|Arial|Times|TimesNewRoman|Courier|CourierNew|Symbol|ZapfDingbats)(PS)?(MT)?([-,](Roman|Regular|Bold|Italic|Oblique|BoldItalic|BoldOblique|BoldMT|ItalicMT|BoldItalicMT))?$/i.test(plain);
}

// What in a document may print differently from the screen: { fonts: [names], thinLines }.
export async function findAppearanceRisks(doc, pageNumbers, OPS) {
  const fonts = new Set();
  let thinLines = false;
  for (const number of pageNumbers.slice(0, PAGES_CHECKED)) {
    const page = await doc.getPage(number);
    const list = await page.getOperatorList({ intent: 'print' });
    thinLines ||= hasThinStrokes(list.fnArray, list.argsArray, OPS);
    for (let i = 0; i < list.fnArray.length; i++) {
      if (list.fnArray[i] !== OPS.setFont) continue;
      const id = list.argsArray[i]?.[0];
      try {
        const font = typeof id === 'string' && page.commonObjs.has(id) ? page.commonObjs.get(id) : null;
        if (font?.missingFile && !isStandardFontName(font.name)) fonts.add(String(font.name ?? id).replace(/^[A-Z]{6}\+/, ''));
      } catch {
        // Not loaded; nothing to say about it.
      }
    }
    page.cleanup();
  }
  return { fonts: [...fonts], thinLines };
}

export const hasRisks = (risks) => Boolean(risks && (risks.fonts.length > 0 || risks.thinLines));

// In plain words, for a notice: "有字型沒放在檔案裡", "有很細的線", or both.
export function riskWords(risks) {
  const words = [];
  if (risks?.fonts.length > 0) words.push('有字型沒放在檔案裡');
  if (risks?.thinLines) words.push('有很細的線');
  return words.join('，也');
}

// Which pages to draw, and the layout renumbered to match: the pictures only hold the
// pages that print, in the order they are first needed.
export function rasterOrder(pages, sheets = null) {
  if (!sheets) return { pageNumbers: [...pages], sheets: null };
  const position = new Map();
  for (const { slots } of sheets.sheets) {
    for (const slot of slots) if (!position.has(slot.page)) position.set(slot.page, position.size + 1);
  }
  return {
    pageNumbers: [...position.keys()],
    sheets: {
      ...sheets,
      sheets: sheets.sheets.map(({ slots, ...rest }) => ({ ...rest, slots: slots.map((slot) => ({ ...slot, page: position.get(slot.page) })) })),
    },
  };
}

// pdf.js draws the thinnest lines one pixel wide. That shows on a screen and not on
// paper, so on this canvas every stroke is at least minPixels wide.
function keepLinesVisible(context, minPixels) {
  const { stroke } = context;
  context.stroke = function strokeVisibly(...args) {
    const { a, b, c, d } = this.getTransform();
    const scale = Math.sqrt(Math.abs(a * d - b * c));
    const width = this.lineWidth;
    if (scale > 0 && width * scale < minPixels) {
      this.lineWidth = minPixels / scale;
      stroke.apply(this, args);
      this.lineWidth = width;
    } else {
      stroke.apply(this, args);
    }
  };
}

const toBlob = (canvas, type, quality) => new Promise((resolve) => {
  canvas.toBlob(resolve, type, quality);
});

// Draws the pages and hands them to the main program. Resolves with the id to print
// from, or null when stopped or when a page could not be drawn or taken.
//   onProgress(done, total), shouldStop()
export async function rasterize(doc, pageNumbers, { onProgress = () => {}, shouldStop = () => false } = {}) {
  const job = await window.api.rasterBegin();
  const canvas = document.createElement('canvas');
  try {
    for (let i = 0; i < pageNumbers.length; i++) {
      if (shouldStop()) throw new Error('stopped');
      onProgress(i, pageNumbers.length);
      const page = await doc.getPage(pageNumbers[i]);
      // Drawn unturned, as the file stores it: the turn is kept as a setting on the
      // page, the same as in the original, so everything after this treats it alike.
      const [left, bottom, right, top] = page.view;
      const points = (right - left) * (top - bottom);
      const scale = Math.min(PRINT_DPI / 72, Math.sqrt(MAX_PIXELS / points));
      const viewport = page.getViewport({ scale, rotation: 0 });
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const context = canvas.getContext('2d', { alpha: false });
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      keepLinesVisible(context, MIN_LINE_POINTS * scale);
      await page.render({ canvasContext: context, viewport, intent: 'print' }).promise;
      delete context.stroke;
      page.cleanup();

      let kind = 'png';
      let blob = await toBlob(canvas, 'image/png');
      if (!blob || blob.size > PNG_LIMIT_BYTES) {
        kind = 'jpeg';
        blob = await toBlob(canvas, 'image/jpeg', JPEG_QUALITY);
      }
      if (!blob) throw new Error('the page could not be made into a picture');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const taken = await window.api.rasterPage(job, { kind, bytes, box: [left, bottom, right, top], rotate: page.rotate });
      if (!taken) throw new Error('the page picture was refused');
    }
    onProgress(pageNumbers.length, pageNumbers.length);
    return job;
  } catch (err) {
    if (err?.message !== 'stopped') console.warn('drawing the pages for printing failed:', err);
    await window.api.rasterDrop(job).catch(() => {});
    return null;
  } finally {
    // Lets go of the picture memory at once.
    canvas.width = 0;
    canvas.height = 0;
  }
}
