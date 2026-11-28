// Run with Node, sharp, Playwright Chromium and the repository's Inter dependency.
// node browser/assets/payment-wordmark/render.cjs
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { chromium } = require('playwright');

const local = (...parts) => path.join(__dirname, ...parts);

async function renderWordmark(svg, scale, white) {
  const height = 22 * scale;
  const [, , viewWidth, viewHeight] = svg.match(/viewBox="([^"]+)"/)[1].split(' ').map(Number);
  const width = Math.ceil(22 * viewWidth / viewHeight) * scale;
  const sized = svg.replace('<svg ', `<svg width="${width}" height="${height}" `);
  const alpha = await sharp(Buffer.from(sized)).ensureAlpha().extractChannel(3).raw().toBuffer();
  const rgb = white ? [255, 255, 255] : [32, 33, 36];
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < alpha.length; i++) {
    rgba.set(rgb, 4 * i);
    rgba[4 * i + 3] = alpha[i];
  }
  const dir = local(`default_${scale * 100}_percent`, 'chromium');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `product_logo_name_22${white ? '_white' : ''}.png`);
  await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toFile(file);

  const png = await fs.readFile(file);
  assert.equal(png[25], 6, 'PNG must be truecolor with alpha');
  assert.ok(png.length < 10000, 'PNG exceeds size limit');
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [width, height, 4]);
  let left = width, right = -1, top = height, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = 4 * (y * width + x);
      assert.ok(rgb.every((v, c) => data[i + c] === v), 'Non-monochrome pixel');
      if (!data[i + 3]) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  assert.deepEqual([left, top, right, bottom], [0, 0, width - 1, height - 1], 'Ink must touch all edges');
  console.log(`${path.relative(__dirname, file)}: RGBA, ink ${width}x${height}, ${png.length} bytes`);
  return png;
}

async function renderPreview(page, font, png, dark) {
  const fg = dark ? '#ffffff' : '#202124';
  const bg = dark ? '#202124' : '#ffffff';
  await page.setContent(`<style>
    @font-face { font-family: Inter; src: url(data:font/woff2;base64,${font}); font-weight: 100 900; }
    body { margin:0; background:${bg}; color:${fg}; font:12px/16px Inter,sans-serif; }
    header { padding:4px 10px 0; }
    .title { display:flex; gap:8px; align-items:center; height:22px; }
    p { margin:3px 0 0; }
  </style><header><div class="title"><img height="22" alt="Hook" src="data:image/png;base64,${png.toString('base64')}">
    <svg width="12" height="14" viewBox="0 0 12 14" aria-label="Secure">
      <path d="M3.5 6V4a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" stroke-width="1.5"/>
      <rect x="1" y="5.5" width="10" height="8" rx="1.5" fill="currentColor"/>
    </svg></div><p>Confirm your payment details</p></header>`);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await document.images[0].decode();
    if (!document.fonts.check('12px Inter')) throw Error('Inter preview font missing');
  });
  const strip = await page.screenshot();
  const zoom = await sharp(strip).resize(1280, 192, { kernel: 'nearest' }).png().toBuffer();
  await sharp({ create: { width: 1280, height: 240, channels: 3, background: bg } })
    .composite([{ input: strip, top: 0, left: 0 }, { input: zoom, top: 48, left: 0 }])
    .png().toFile(local(`preview-${dark ? 'dark' : 'light'}.png`));
}

async function main() {
  const svg = await fs.readFile(local('hook.svg'), 'utf8');
  const light = await renderWordmark(svg, 1, false);
  const dark = await renderWordmark(svg, 1, true);
  await renderWordmark(svg, 2, false);
  await renderWordmark(svg, 2, true);
  const font = await fs.readFile(require.resolve('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2'), 'base64');
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome',
    args: ['--disable-lcd-text'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 48 }, deviceScaleFactor: 1 });
    await renderPreview(page, font, light, false);
    await renderPreview(page, font, dark, true);
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
