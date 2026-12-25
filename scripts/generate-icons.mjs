// Generates the itemGubbins app-icon set, and the two README artworks, from one SVG master.
//
// The icon is the violet gem on the Gubbins family's shared glass tile. The masters are
// `public/icons/itemgubbins.svg` (drawn for 40 pixels and up, and shown in the app) and
// `public/icons/favicon.svg` (simplified for a browser tab). Everything else is rasterised from
// the first, so the manifest icons, the maskable icon and the iOS icon can never drift apart.
//
// The PNG fallbacks (some platforms, notably iOS, ignore SVG manifest icons entirely) are drawn
// with the Playwright Chromium engine the browser smoke already uses, falling back to a system
// Edge or Chrome, so this script adds no dependency.
//
//   node scripts/generate-icons.mjs
//
// Outputs into public/icons/: icon-192.png, icon-512.png, maskable-512.png, apple-touch-icon.png.
// Outputs into .github/assets/: itemgubbins-banner.png, itemgubbins-social.png.

import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const ICONS_DIR = fileURLToPath(new URL('../public/icons/', import.meta.url));
const ASSETS_DIR = fileURLToPath(new URL('../.github/assets/', import.meta.url));

/** The backdrop an opaque icon needs, where the platform would otherwise fill in its own. */
const BACKDROP = 'radial-gradient(circle at 50% 38%, #3a1c66, #150a29 72%)';

/**
 * How much of an opaque icon the tile fills. A platform may crop a maskable icon to a circle of 80%
 * of its width, so the tile stays inside that.
 */
const OPAQUE_SCALE = 0.78;

/** An image as a page can show it, so nothing is loaded from disk while a page renders. */
const dataUri = (svg) => `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;

/** A square icon page: the tile alone on transparency, or smaller on the opaque backdrop. */
function iconPage(master, size, opaque) {
  const tile = Math.round(size * (opaque ? OPAQUE_SCALE : 1));
  return `<!doctype html><meta charset="utf-8"><style>
    body { margin: 0; width: ${size}px; height: ${size}px; display: grid; place-items: center;
      ${opaque ? `background: ${BACKDROP};` : ''} }
    img { width: ${tile}px; height: ${tile}px; }
  </style><img src="${dataUri(master)}">`;
}

/** The README banner, or the taller social preview with its two extra lines of text. */
function artworkPage(master, { width, height, social }) {
  const icon = social ? 300 : 220;
  return `<!doctype html><meta charset="utf-8"><style>
    body { margin: 0; width: ${width}px; height: ${height}px; display: flex; align-items: center;
      gap: ${social ? 44 : 36}px; padding: 0 ${social ? 70 : 76}px; box-sizing: border-box;
      font-family: 'Segoe UI', system-ui, sans-serif; color: #f3ecff; overflow: hidden;
      background:
        radial-gradient(circle at 12% 10%, #7a2f8f99, transparent 42%),
        radial-gradient(circle at 92% 85%, #1c4f7a99, transparent 46%),
        radial-gradient(circle at 62% 0%, #5b2bb0aa, transparent 52%), #120726; }
    img { width: ${icon}px; height: ${icon}px; flex: none; filter: drop-shadow(0 0 34px #9a46f288); }
    h1 { margin: 0; font-size: ${social ? 138 : 116}px; line-height: 1.12; font-weight: 800;
      letter-spacing: -0.03em; color: transparent; background-clip: text;
      background-image: linear-gradient(100deg, #f0e4ff, #c39bff 40%, #9a6bff 72%, #7ec8ff); }
    p { margin: 6px 0 0; font-size: ${social ? 38 : 32}px; font-weight: 600; }
    small { display: block; font-size: 23px; font-weight: 700; letter-spacing: 0.16em; color: #a5dcff; }
    small + h1 { margin-top: 6px; }
    p + small { margin-top: 24px; font-size: 20px; letter-spacing: 0.08em; color: #d9c8f5; }
  </style><img src="${dataUri(master)}"><div>
    ${social ? '<small>LOCAL-FIRST · OFFLINE · PWA</small>' : ''}
    <h1>itemGubbins</h1><p>Track anything you own.</p>
    ${social ? '<small>BARCODE &amp; QR · FULL-TEXT SEARCH · IN YOUR BROWSER</small>' : ''}
  </div>`;
}

async function render(browser, html, { width, height, transparent = false }) {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.setContent(html);
  await page.locator('img').evaluate((image) => image.decode());
  const png = await page.screenshot({ omitBackground: transparent });
  await page.close();
  return png;
}

/** Launch a Chromium engine, trying Playwright's bundled build first, then the
 *  common system channels (Edge, then Chrome). */
async function launchChromium() {
  const attempts = [{}, { channel: 'msedge' }, { channel: 'chrome' }];
  let lastErr;
  for (const opts of attempts) {
    try {
      return await chromium.launch(opts);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

async function main() {
  const master = await readFile(resolve(ICONS_DIR, 'itemgubbins.svg'), 'utf8');
  const icon = (size, opaque) => ({
    html: iconPage(master, size, opaque),
    width: size,
    height: size,
    transparent: !opaque,
  });
  const artwork = (width, height, social) => ({
    html: artworkPage(master, { width, height, social }),
    width,
    height,
  });
  const outputs = [
    [ICONS_DIR, 'icon-192.png', icon(192, false)],
    [ICONS_DIR, 'icon-512.png', icon(512, false)],
    [ICONS_DIR, 'maskable-512.png', icon(512, true)],
    [ICONS_DIR, 'apple-touch-icon.png', icon(180, true)],
    [ASSETS_DIR, 'itemgubbins-banner.png', artwork(1280, 360, false)],
    [ASSETS_DIR, 'itemgubbins-social.png', artwork(1280, 640, true)],
  ];

  const browser = await launchChromium();
  try {
    for (const [directory, name, { html, ...options }] of outputs) {
      await writeFile(resolve(directory, name), await render(browser, html, options));
      console.log(`  wrote ${name} (${options.width}×${options.height})`);
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
