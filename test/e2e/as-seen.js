// Version 1.5, driven in the real app with its window hidden: printing a file the way
// the screen shows it. Called from run.js, which catches the start of Sumatra, so the
// file it would have been given can be opened and looked at. Nothing is printed.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { PDFDict, PDFDocument, PDFName, PDFStream } = require('@cantoo/pdf-lib');

// The rows of a picture stored the way PNG packs them (PDF's predictor 15), as grey values.
function unpackRows(image) {
  const width = image.dict.lookup(PDFName.of('Width')).asNumber();
  const height = image.dict.lookup(PDFName.of('Height')).asNumber();
  const colors = image.dict.lookup(PDFName.of('DecodeParms'), PDFDict).lookup(PDFName.of('Colors')).asNumber();
  const packed = zlib.inflateSync(Buffer.from(image.contents));
  const stride = width * colors;
  const rows = [];
  let before = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = packed[y * (stride + 1)];
    const row = Buffer.from(packed.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const left = i >= colors ? row[i - colors] : 0;
      const up = before[i];
      const upLeft = i >= colors ? before[i - colors] : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
        predicted = a <= b && a <= c ? left : b <= c ? up : upLeft;
      }
      row[i] = (row[i] + predicted) & 255;
    }
    rows.push(row);
    before = row;
  }
  return { width, height, grey: (x, y) => rows[y][x * colors] };
}

module.exports = async function runAsSeenTests(ctx) {
  const { app, check, click, fixture, js, openFiles, pause, press, printCalls, setPicked, shot, tabCount, text, waitFor } = ctx;

  const setSelect = (id, v) => js(`(() => { const s = document.getElementById(${JSON.stringify(id)}); s.value = ${JSON.stringify(v)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const setCheck = (id, on) => js(`(() => { const c = document.getElementById(${JSON.stringify(id)}); c.checked = ${on}; c.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const checked = (id) => js(`document.getElementById(${JSON.stringify(id)}).checked`);
  const hidden = (id) => js(`document.getElementById(${JSON.stringify(id)}).hidden`);
  const notices = () => js(`document.getElementById('print-notices').textContent`);
  const showTab = async (name) => {
    openFiles([fixture(name)]);
    await waitFor(`document.title.startsWith(${JSON.stringify(name)}) && document.getElementById('page-total').textContent !== '/ 0' && !document.getElementById('btn-print').disabled`, `tab ${name}`);
  };
  const closeTab = async () => {
    const before = await tabCount();
    await press('w', { ctrlKey: true });
    await waitFor(`document.querySelectorAll('.tab').length === ${before - 1}`, 'closing a tab');
  };
  const openPrint = async () => {
    await click('btn-print');
    await waitFor(`document.getElementById('print-dialog').open && document.getElementById('print-printer').options.length > 0 && document.querySelectorAll('.sheet-item').length > 0`, 'print dialog ready');
  };
  const closePrint = async () => {
    await click('print-cancel');
    await waitFor(`!document.getElementById('print-dialog').open`, 'print dialog closed');
  };
  const printTemp = path.join(app.getPath('temp'), 'pdf-reader-print');
  const tempFiles = () => (fs.existsSync(printTemp) ? fs.readdirSync(printTemp).filter((name) => /^print-.*\.pdf$/.test(name)) : []);
  const nextPrintCall = async (after, label) => {
    const start = Date.now();
    while (printCalls.length <= after) {
      if (Date.now() - start > 60000) {
        check(`waited for ${label}`, false, 'timed out');
        return null;
      }
      await pause(50);
    }
    return printCalls[after];
  };
  // What a print file is made of: page sizes, fonts named on its pages, pictures.
  const describe = async (file) => {
    const doc = await PDFDocument.load(fs.readFileSync(file));
    const pages = doc.getPages().map((page) => {
      const resources = page.node.Resources();
      const drawn = resources.lookupMaybe(PDFName.of('XObject'), PDFDict);
      const images = (drawn?.keys() ?? []).map((key) => drawn.lookup(key)).filter((object) => object instanceof PDFStream && object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'));
      return {
        size: [Math.round(page.getSize().width), Math.round(page.getSize().height)],
        rotate: page.getRotation().angle,
        fonts: resources.lookupMaybe(PDFName.of('Font'), PDFDict)?.keys().length ?? 0,
        images,
      };
    });
    return { doc, pages };
  };
  const startPrint = async (label) => {
    const before = printCalls.length;
    await click('print-start');
    return nextPrintCall(before, label);
  };
  const finishPrint = async (call) => {
    call.finish(0);
    await waitFor(`!document.getElementById('print-dialog').open`, 'the print dialog closing');
  };
  const leftBefore = tempFiles().length;

  // ---- A file whose fonts are not inside it: the box is ticked by itself ----------
  await showTab('cjk-not-embedded.pdf');
  await openPrint();
  await waitFor(`document.getElementById('print-as-seen').checked`, 'the box ticked for missing fonts');
  check('as seen: ticked by itself when fonts are not inside the file', await checked('print-as-seen'));
  check('as seen: says why', (await notices()).includes('這份檔案有字型沒放在檔案裡，直接印會和畫面不一樣，所以已勾選「照畫面的樣子印」。'), await notices());
  check('as seen: says what it costs', !(await hidden('print-as-seen-hint')) && (await text('print-as-seen-hint')).includes('要多等一下'));
  await shot('90-as-seen');
  let call = await startPrint('printing as seen');
  if (call) {
    const sent = call.args.at(-1);
    check('as seen: Sumatra gets a temporary file', path.dirname(sent) === printTemp && /^print-.*\.pdf$/.test(path.basename(sent)), sent);
    const { pages } = await describe(sent);
    const original = (await PDFDocument.load(fs.readFileSync(fixture('cjk-not-embedded.pdf')))).getPage(0).getSize();
    check('as seen: one page, the size of the original', pages.length === 1 && pages[0].size[0] === Math.round(original.width) && pages[0].size[1] === Math.round(original.height), JSON.stringify(pages.map((page) => page.size)));
    check('as seen: the page is a picture, with no fonts left to choose', pages[0].fonts === 0 && pages[0].images.length === 1);
    const image = pages[0].images[0];
    const pixels = image.dict.lookup(PDFName.of('Width')).asNumber();
    check('as seen: drawn at about 600 dots to the inch', Math.abs(pixels / (original.width / 72) - 600) < 5, `${pixels} dots across ${Math.round(original.width)} points`);
    check('as seen: stored without loss, as the picture already was', String(image.dict.get(PDFName.of('Filter'))) === '/FlateDecode' && image.dict.has(PDFName.of('DecodeParms')));
    const { width, height, grey } = unpackRows(image);
    let dark = 0;
    for (let y = 0; y < height; y += 7) for (let x = 0; x < width; x += 7) if (grey(x, y) < 128) dark++;
    check('as seen: the text is in the picture', dark > 200, `${dark} dark samples`);
    check('as seen: no page range is passed on, the picture holds what prints', call.args[5].startsWith('fit,') || call.args[5].startsWith('shrink,') || call.args[5].startsWith('noscale,'), call.args[5]);
    await finishPrint(call);
    check('as seen: says it was sent', (await text('toast')).includes('已送出到印表機'), await text('toast'));
    check('as seen: the temporary file is deleted', !fs.existsSync(sent) && tempFiles().length === leftBefore);
  }

  // ---- An ordinary file is left alone, but the box can be ticked by hand -----------
  await showTab('mixed.pdf');
  await openPrint();
  await waitFor(`document.getElementById('print-summary').textContent.includes('橫向')`, 'the page check of an ordinary file');
  await pause(1200);
  check('as seen: an ordinary file is not ticked, and nothing is said', !(await checked('print-as-seen')) && !(await notices()).includes('照畫面') && (await hidden('print-as-seen-hint')));
  await setCheck('print-as-seen', true);
  check('as seen: ticking by hand shows what it costs', !(await hidden('print-as-seen-hint')));
  await js(`(() => {
    document.querySelector('input[name="print-range"][value="custom"]').checked = true;
    const i = document.getElementById('print-custom');
    i.value = '2-3';
    i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor(`document.querySelectorAll('.sheet-item').length === 2`, 'pages 2 and 3');
  call = await startPrint('printing two pages as seen');
  if (call) {
    const { pages } = await describe(call.args.at(-1));
    check('as seen: only the chosen pages are drawn, each its own size', JSON.stringify(pages.map((page) => page.size)) === '[[842,595],[595,842]]', JSON.stringify(pages.map((page) => page.size)));
    check('as seen: and Sumatra is not told a range again', !/^\d/.test(call.args[5]), call.args[5]);
    await finishPrint(call);
  }

  // Several pages per sheet, from pictures.
  await openPrint();
  await setCheck('print-as-seen', true);
  await setSelect('print-per-sheet', '2');
  await waitFor(`document.querySelectorAll('.sheet-item').length === 2 && !document.getElementById('print-start').disabled`, 'two per sheet');
  call = await startPrint('printing two per sheet as seen');
  if (call) {
    const sent = call.args.at(-1);
    const { pages } = await describe(sent);
    check('as seen: several pages per sheet still lay out', pages.length === 2 && pages.every((page) => page.fonts === 0), JSON.stringify(pages.map((page) => [page.size, page.fonts])));
    check('as seen: the sheets hold pictures', fs.readFileSync(sent).toString('latin1').split('/Subtype /Image').length - 1 === 4, String(fs.readFileSync(sent).toString('latin1').split('/Subtype /Image').length - 1));
    await finishPrint(call);
  }
  await openPrint();
  check('as seen: the box does not stay ticked for the next print', !(await checked('print-as-seen')));
  await closePrint();

  // ---- A line of no width is made thick enough to see ------------------------------
  openFiles([fixture('hairline.pdf')]);
  await waitFor(`document.title.startsWith('hairline.pdf') && document.getElementById('page-total').textContent === '/ 1' && !document.getElementById('btn-print').disabled`, 'the hairline file');
  await openPrint();
  await waitFor(`document.getElementById('print-as-seen').checked`, 'the box ticked for thin lines');
  check('as seen: ticked by itself for a line of no width, saying so', (await notices()).includes('這份檔案有很細的線') && !(await notices()).includes('字型'), await notices());
  call = await startPrint('printing the hairline file');
  if (call) {
    const { pages } = await describe(call.args.at(-1));
    const { width, grey } = unpackRows(pages[0].images[0]);
    // The frame's left edge is 100 points in: at 600 dots to the inch, dot 833.
    const row = Math.round(width / 595.28 * 400);
    let run = 0;
    let widest = 0;
    for (let x = 800; x < 870; x++) {
      run = grey(x, row) < 128 ? run + 1 : 0;
      widest = Math.max(widest, run);
    }
    check('as seen: the line is at least two dots wide on paper', widest >= 2 && widest <= 4, `${widest} dots`);
    await finishPrint(call);
  }
  await closeTab();

  // ---- A locked file needs no unlocked copy: the pictures carry no lock --------------
  openFiles([fixture('enc-aes-password.pdf')]);
  await waitFor(`document.getElementById('password-dialog').open`, 'password prompt');
  await js(`document.getElementById('password-input').value = 'test1234'; document.getElementById('password-ok').click()`);
  await waitFor(`document.title.startsWith('enc-aes-password') && document.getElementById('page-total').textContent === '/ 2'`, 'the locked file');
  await openPrint();
  await pause(800);
  await setCheck('print-as-seen', true);
  call = await startPrint('printing the locked file as seen');
  if (call) {
    const { pages } = await describe(call.args.at(-1)).catch((err) => ({ pages: [], error: err.message }));
    check('as seen: a locked file prints from pictures, both pages', pages.length === 2 && pages.every((page) => page.images.length === 1 && page.fonts === 0), JSON.stringify(pages.map((page) => page.size)));
    await finishPrint(call);
  }
  await closeTab();

  // ---- Batch print: only the files that need it go as pictures ------------------------
  await press('p', { ctrlKey: true, shiftKey: true });
  await waitFor(`document.getElementById('batch-dialog').open && document.getElementById('batch-printer').options.length > 0`, 'batch dialog ready');
  check('as seen: batch print starts with the box ticked', await checked('batch-as-seen'));
  setPicked([fixture('cjk-not-embedded.pdf'), fixture('mixed.pdf')]);
  await click('batch-add');
  await waitFor(`document.querySelectorAll('#batch-list .file-row').length === 2 && !document.getElementById('batch-summary').textContent.includes('還剩')`, 'two files in batch print', 40000);
  const rowNotes = () => js(`[...document.querySelectorAll('#batch-list .file-row')].map((row) => row.querySelector('.file-notes').textContent)`);
  let notes = await rowNotes();
  check('as seen: the file that needs it says so on its row', notes[0].includes('有字型沒放在檔案裡，會照畫面的樣子印（比較慢）。') && !notes[1].includes('照畫面'), JSON.stringify(notes));
  await setCheck('batch-as-seen', false);
  notes = await rowNotes();
  check('as seen: unticked, the row warns instead', notes[0].includes('有字型沒放在檔案裡，印出來可能和畫面不一樣。'), notes[0]);
  await setCheck('batch-as-seen', true);
  const callsBefore = printCalls.length;
  await click('batch-start');
  const first = await nextPrintCall(callsBefore, 'the batch file printed as seen');
  if (first) {
    const { pages } = await describe(first.args.at(-1));
    check('as seen: batch sends that file as a picture', path.dirname(first.args.at(-1)) === printTemp && pages.length === 1 && pages[0].fonts === 0 && pages[0].images.length === 1);
    first.finish(0);
    const second = await nextPrintCall(callsBefore + 1, 'the ordinary batch file');
    if (second) {
      check('as seen: and the ordinary file as it is', second.args.at(-1) === fixture('mixed.pdf'), second.args.at(-1));
      second.finish(0);
    }
  }
  await waitFor(`!document.getElementById('batch-dialog').open`, 'the batch printed');
  check('as seen: no temporary file is left behind', tempFiles().length === leftBefore, tempFiles().join());
  check('as seen: nothing was really printed', printCalls.every((one) => typeof one.finish === 'function'));
};
