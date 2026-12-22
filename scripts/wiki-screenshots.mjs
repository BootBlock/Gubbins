/**
 * Wiki screenshot generator (issue #39).
 *
 * Drives the preinstalled Edge via Playwright against a running dev server
 * (http://localhost:5173/itemGubbins/ by default — a real cross-origin-isolated OPFS
 * context, same as `scripts/browser-smoke.mjs`), seeds a small set of **synthetic**
 * demo data (invented items/locations — no real people or data, public-repo hygiene),
 * and captures **cropped** screenshots of the documented surfaces into
 * `docs/wiki/images/`. Re-run it to regenerate the images as the UI evolves.
 *
 * Usage: start the dev server (`npm run dev`), then `node scripts/wiki-screenshots.mjs`.
 * The server must send the cross-origin isolation headers itself, as the dev and preview servers
 * do: the run blocks the service worker that adds them on a static host.
 *
 * Each shot is independent — one failing capture logs and is skipped, it never aborts
 * the run — so a partial UI change still refreshes every other image. A failure is counted, and
 * the run then exits with 1.
 *
 * The seed, and each preference that a capture changes for its own image (the view, pagination,
 * the theme), is state that later images depend on. A step that sets up or puts back such state
 * ends the run when it fails (see `endRun`), so no later image is written from it.
 *
 * The app runs on a clock of its own (see `installSlowClock`). Every date in the images is the
 * same on every run, and so is every time of day, which the app shows to the minute. The app shows
 * an age ("3 seconds ago") in no image: that text would depend on how fast the run was.
 *
 * Set `WIKI_TEXT` to a folder to also write the text of each image there, one file for each. Two
 * runs that show the same text and figures write the same files.
 */
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const BASE = process.env.WIKI_BASE ?? 'http://localhost:5173/itemGubbins/';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'docs', 'wiki', 'images');
const TEXT_OUT = process.env.WIKI_TEXT;

// A fixed, generous window so panels aren't clipped and layout is deterministic.
const VIEWPORT = { width: 1440, height: 960 };

/** The date and time that every image shows: 15 June 2026, 10:00 in the morning, in London. */
const CLOCK_START = Date.UTC(2026, 5, 15, 9, 0, 5);
/**
 * How much slower than real time the app's clock runs. A run of some minutes then stays inside
 * one minute of the app's time, and two events that are 100 ms apart still have different times,
 * in the order they happened.
 */
const CLOCK_SLOWDOWN = 100;

/** The real time at which the app's clock started. */
const CLOCK_ORIGIN = Date.now();

/**
 * Give this realm a clock that began at `start` when the real time was `origin` and runs `slowdown`
 * times slower than real time. In a page, give the same clock to each worker that the page starts.
 *
 * Every way to ask for the present time goes through it: `Date.now()`, `new Date()`, `Date()`, the
 * constructor that a date itself names, a date format that is given no date, and `Temporal.Now`.
 *
 * The database lives in a worker and stamps what it writes, so the page alone is not enough: a
 * page and a worker on different clocks disagree about what "the last 30 days" are. Each realm
 * works its time out from the real clock and the same three numbers, so they always agree.
 *
 * A worker that another worker starts keeps the real clock. The only one is SQLite's file proxy,
 * which stamps nothing, and which reads its options from its own address, so it cannot be started
 * through the wrapper below.
 *
 * Serialised into the page and into each worker, so it can use nothing from outside itself.
 */
function installSlowClock(start, origin, slowdown) {
  const RealDate = Date;
  const now = () => start + Math.floor((RealDate.now() - origin) / slowdown);
  globalThis.Date = new Proxy(RealDate, {
    construct: (target, args, newTarget) =>
      Reflect.construct(target, args.length > 0 ? args : [now()], newTarget),
    apply: () => new RealDate(now()).toString(),
    get: (target, key) => (key === 'now' ? now : Reflect.get(target, key, target)),
  });
  // Each date names its constructor, so `new date.constructor()` would otherwise reach the real clock.
  // The prototype is the real one, so this also covers a date that the browser itself made.
  RealDate.prototype.constructor = globalThis.Date;

  // A date format that is given no date formats the present time, which it reads for itself.
  const formatPrototype = Intl.DateTimeFormat.prototype;
  const realFormat = Object.getOwnPropertyDescriptor(formatPrototype, 'format').get;
  const formats = new WeakMap();
  Object.defineProperty(formatPrototype, 'format', {
    configurable: true,
    get() {
      const format = realFormat.call(this);
      // One function for each formatter, as the real getter gives.
      if (!formats.has(this)) formats.set(this, (date) => format(date === undefined ? now() : date));
      return formats.get(this);
    },
  });
  const realFormatToParts = formatPrototype.formatToParts;
  formatPrototype.formatToParts = function formatToParts(date) {
    return realFormatToParts.call(this, date === undefined ? now() : date);
  };

  if (typeof Temporal !== 'undefined') {
    const instant = () => Temporal.Instant.fromEpochMilliseconds(now());
    const zoned = (zone = Temporal.Now.timeZoneId()) => instant().toZonedDateTimeISO(zone);
    for (const [name, value] of Object.entries({
      instant,
      zonedDateTimeISO: zoned,
      plainDateTimeISO: (zone) => zoned(zone).toPlainDateTime(),
      plainDateISO: (zone) => zoned(zone).toPlainDate(),
      plainTimeISO: (zone) => zoned(zone).toPlainTime(),
    })) {
      Object.defineProperty(Temporal.Now, name, { value, writable: true, configurable: true });
    }
  }
  if (typeof document === 'undefined') return;

  const install = `(${installSlowClock})(${start}, ${origin}, ${slowdown});`;
  const scriptUrl = (source) => URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  globalThis.Worker = new Proxy(globalThis.Worker, {
    construct(target, [url, options], newTarget) {
      const worker = JSON.stringify(new URL(url, document.baseURI).href);
      // The clock goes in before any of the worker's own code runs: static imports run in order,
      // and so do the lines of a classic worker.
      const entry =
        options?.type === 'module'
          ? `import ${JSON.stringify(scriptUrl(install))};\nimport ${worker};`
          : `${install}\nimportScripts(${worker});`;
      return Reflect.construct(target, [scriptUrl(entry), options], newTarget);
    },
  });
}

let captured = 0;
let failed = 0;

const browser = await chromium.launch({ channel: 'msedge' });
// Reduced motion, because headline figures count up as a screen loads: a shot taken part-way through
// documents a total that the inventory never had. With it, each figure appears at its value.
const context = await browser.newContext({
  viewport: VIEWPORT,
  deviceScaleFactor: 2,
  reducedMotion: 'reduce',
  // The machine that runs the capture must not decide how a date or an amount is written.
  locale: 'en-GB',
  timezoneId: 'Europe/London',
  // A service worker answers a request from its own cache, where the route below cannot reach it.
  // No documented screen needs one, and the dev server registers none.
  serviceWorkers: 'block',
});
await context.addInitScript(`(${installSlowClock})(${CLOCK_START}, ${CLOCK_ORIGIN}, ${CLOCK_SLOWDOWN});`);
// The app checks its clock against the `Date` header of its own server, corrects itself by the
// difference, and warns about it on every screen. So the server tells the same time as the app.
await context.route(
  (url) => url.searchParams.has('_t'),
  async (route) => {
    const response = await route.fetch();
    const now = CLOCK_START + Math.floor((Date.now() - CLOCK_ORIGIN) / CLOCK_SLOWDOWN);
    await route.fulfill({ response, headers: { ...response.headers(), date: new Date(now).toUTCString() } });
  },
);
// The app shows a "Grant persistent storage" banner above every screen until the browser grants
// it, and a headless browser never does. The banner is not what any page documents, and it moves
// everything below it down, so the captures run as a profile whose storage is already persistent.
await context.addInitScript(() => {
  StorageManager.prototype.persisted = async () => true;
  StorageManager.prototype.persist = async () => true;
  // The browser works its quota out from the free space of the machine that runs the capture, and the
  // space used changes a little from run to run. The dashboard shows both.
  StorageManager.prototype.estimate = async () => ({ usage: 1_800_000, quota: 10_000_000_000 });
});
const page = await context.newPage();
page.setDefaultTimeout(12000);
page.setDefaultNavigationTimeout(20000);

/** Choose an option from a Foundry `role="combobox"` Select by its visible label. */
async function chooseOption(combo, name, { exact = true } = {}) {
  await combo.click();
  await page.getByRole('option', { name, exact }).click();
}

/** What the app draws in place of content that it is still loading: a spinner, skeleton bars, a busy region. */
const LOADING = '.animate-spin, .shimmer, [aria-busy="true"]';

/**
 * Wait until nothing inside `locator` is still loading.
 *
 * Every marker counts, not only the first: a screen of several panels is loaded when the last one
 * is. A panel that never loads is a failure, because it documents nothing. A picture counts too: one
 * that has not arrived, or that failed, is an empty box in the image.
 */
async function waitUntilLoaded(locator) {
  const root = await locator.elementHandle();
  await page.waitForFunction(
    ([el, loading]) =>
      [...el.querySelectorAll(loading)].every((marker) => !marker.checkVisibility()) &&
      [...el.querySelectorAll('img')].every(
        (image) => !image.checkVisibility() || (image.complete && image.naturalWidth > 0),
      ),
    [root, LOADING],
    { timeout: 30000 },
  );
}

const catalogue = JSON.parse(
  await readFile(join(ROOT, 'src', 'features', 'i18n', 'catalogs', 'en.json'), 'utf8'),
);

/** What a dashboard widget says in place of its content when its query, or the widget itself, fails. */
const WIDGET_FAILURES = ['dashboard.widget.error', 'dashboard.widget.crashed'].map((key) => {
  // Without its text the check would find nothing, and so would pass on every image.
  if (!catalogue[key]) throw new Error(`the English catalogue has no ${key}`);
  return catalogue[key];
});

/** Fail when a widget inside `locator` shows that it failed, because the rest of the image looks sound. */
async function refuseFailedWidgets(locator) {
  for (const text of WIDGET_FAILURES) {
    const count = await locator.getByText(text, { exact: true }).filter({ visible: true }).count();
    if (count > 0) throw new Error(`${count} × "${text}"`);
  }
}

/** The characters of `text` as a pattern that matches them and nothing else. */
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Wait until `locator` shows what its image is there to document.
 *
 * `expected` names content that only a loaded screen has. The absence of a loading marker is not
 * enough alone, because a screen has none before its first query starts. Each entry is one of:
 *
 * - a string, which some element inside `locator` must contain, in the same letter case;
 * - a pattern, which the whole text of some element must match, so `^` and `$` are its two ends;
 * - a locator, for content that has no text of its own.
 *
 * A marker must be something that a screen which failed to load does not have. A heading, a label
 * or part of a longer sentence that is always there proves nothing.
 */
async function waitUntilReady(locator, expected = []) {
  for (const content of expected) {
    const target =
      typeof content === 'string'
        ? locator.getByText(new RegExp(literal(content))).first()
        : content instanceof RegExp
          ? locator.getByText(content).first()
          : content;
    await target.waitFor({ state: 'visible', timeout: 30000 });
  }
  await waitUntilLoaded(locator);
}

/**
 * Capture a single cropped shot of `locator` (or the viewport when omitted); tolerant.
 *
 * `opts.expect` is the content that the image must show: see {@link waitUntilReady}.
 */
async function shot(name, locator, opts = {}) {
  const path = join(OUT, `${name}.png`);
  try {
    const subject = locator ?? page.locator('body');
    await subject.waitFor({ state: 'visible', timeout: 8000 });
    // The pointer stays where the last click left it, and what is under it now would be drawn as
    // hovered, or with its tooltip. The corner of the window has nothing in it.
    await page.mouse.move(0, 0);
    await waitUntilReady(subject, opts.expect);
    await page.waitForTimeout(opts.settle ?? 350);
    // Again, because a query can start during the pause.
    await waitUntilLoaded(subject);
    await refuseFailedWidgets(subject);
    if (locator) await locator.screenshot({ path });
    else await page.screenshot({ path, clip: opts.clip });
    if (TEXT_OUT) await writeFile(join(TEXT_OUT, `${name}.txt`), await subject.innerText());
    captured += 1;
    console.log(`  ✓ ${name}.png`);
  } catch (err) {
    failed += 1;
    console.warn(`  ✗ ${name}.png — ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Run the steps that lead to a capture; a failure is logged and counted, and the run goes on. */
async function attempt(name, steps) {
  try {
    await steps();
  } catch (err) {
    failed += 1;
    console.warn(`  ✗ ${name} — ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * End the run, because `name` failed and later images depend on the state that it was to leave.
 * The images already written are sound, and the exit code is 1.
 */
async function endRun(name, err) {
  failed += 1;
  console.warn(`  ✗ ${name} — ${err instanceof Error ? err.message : String(err)}`);
  console.warn(`\nStopped: ${captured} captured, ${failed} failed. No later image was written.`);
  await closeBrowser();
  process.exit(1);
}

/** Run steps that set up or put back state which later images depend on: see {@link endRun}. */
async function required(name, steps) {
  try {
    await steps();
  } catch (err) {
    await endRun(name, err);
  }
}

/**
 * Close the browser on a deadline. The app's SQLite worker can keep the context alive, and a
 * browser that declines to shut down must not hold the run open.
 */
function closeBrowser() {
  return Promise.race([browser.close(), new Promise((resolve) => setTimeout(resolve, 10000))]);
}

/**
 * Run `steps` in a window tall enough to show all of `content`.
 *
 * Content that scrolls, in a pane of its own or with the document, stops at the fold: a capture of a
 * pane ends there, and a panel that loads only when it is on screen stays a spinner below it. Such
 * a panel can grow as it loads and push the next one back below the fold, so the window grows until
 * everything is loaded and nothing is left to scroll to.
 */
async function withFullHeight(content, steps, expected) {
  const hiddenHeight = () =>
    content.evaluate((el) => {
      const panes = [el, ...el.querySelectorAll('*')].filter((pane) =>
        /auto|scroll/.test(getComputedStyle(pane).overflowY),
      );
      // The document scrolls whatever its own overflow says, so it is not behind the filter.
      return Math.max(
        0,
        ...[document.scrollingElement, ...panes].map((pane) => pane.scrollHeight - pane.clientHeight),
      );
    });
  let height = VIEWPORT.height;
  await content.waitFor({ state: 'visible', timeout: 8000 });
  try {
    // A pane of a fixed height hides the same amount in a window of any height. The comparison
    // with the last measurement stops the loop there.
    for (
      let hidden = await hiddenHeight(), last = 0;
      hidden > 0 && hidden !== last;
      hidden = await hiddenHeight()
    ) {
      last = hidden;
      height += hidden;
      await page.setViewportSize({ ...VIEWPORT, height });
      await waitUntilReady(content, expected);
    }
    await steps();
  } finally {
    await page.setViewportSize(VIEWPORT);
  }
}

/** The box of an element that must be on screen: a clip without one would shoot the whole window. */
async function visibleBox(locator) {
  await locator.waitFor({ state: 'visible', timeout: 8000 });
  const box = await locator.boundingBox();
  if (!box) throw new Error('the element to clip to has no box');
  return box;
}

/**
 * A full-width clip that starts just above `anchor` and runs for `height`.
 *
 * The top is measured rather than hardcoded: anything that changes the height of the page above
 * the anchor would otherwise make a fixed offset slice through a toolbar.
 */
async function clipFrom(anchor, height) {
  const box = await visibleBox(anchor);
  const y = Math.max(0, box.y - 12);
  return { x: 0, y, width: VIEWPORT.width, height: Math.min(height, VIEWPORT.height - y) };
}

/** The screen's own header row: the app name, the title and the actions. */
const pageHeader = () => page.locator('header').first();

/**
 * Set the shared items-per-page preference from Settings.
 *
 * Settings is a rail *dialog*, not a page: the control only mounts once its own rail tab is
 * selected, so the tab click is load-bearing rather than incidental.
 */
async function setPageSize(size) {
  await page.goto(`${BASE}settings`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Settings' }).waitFor({ state: 'visible', timeout: 8000 });
  await page.getByRole('tab', { name: 'Inventory' }).click();
  const input = page.locator('[data-testid="setting-page-size"]');
  await input.waitFor({ state: 'visible', timeout: 8000 });
  await input.fill(size);
  await input.blur();
  await page.keyboard.press('Escape').catch(() => {});
}

async function gotoInventory() {
  await page.goto(`${BASE}inventory`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Add item' }).waitFor({ state: 'visible', timeout: 15000 });
}

/**
 * Dismiss the first-run module chooser if it is showing.
 *
 * It *waits* for the dialog rather than testing `isVisible()` once: on a fast machine the app
 * reaches "Add item" before the chooser mounts, so a single probe misses it and the overlay
 * then swallows every subsequent click. Signing in remounts the router, which can re-offer it,
 * so this is called again there rather than only at boot.
 */
async function dismissFirstRun(timeout = 6000) {
  const skip = page.getByTestId('first-run-skip');
  try {
    await skip.waitFor({ state: 'visible', timeout });
  } catch {
    return; // Not offered (already dismissed for this profile) — nothing to do.
  }
  // Past this point the chooser *is* up, so a failure here is real: its overlay swallows every
  // later click, and staying quiet would surface as a baffling timeout on an unrelated locator.
  await skip.click();
  await skip.waitFor({ state: 'hidden', timeout: 5000 });
}

// ── Boot + dismiss the first-run module chooser ──────────────────────────────
await mkdir(OUT, { recursive: true });
if (TEXT_OUT) await mkdir(TEXT_OUT, { recursive: true });
await required('boot', async () => {
  await gotoInventory();
  await dismissFirstRun();
  // The database needs an isolated page, and with the service worker blocked only the server can
  // make it one.
  if (!(await page.evaluate(() => crossOriginIsolated))) {
    throw new Error('the page is not cross-origin isolated: the server must send the COOP and COEP headers');
  }
});

// ── Seed synthetic demo data (idempotent-ish: created once per fresh profile) ─
// A unit cost gives the valuation/spend reports something to show.
async function addBulkItem(name, qty, cost) {
  await page.getByRole('button', { name: 'Add item' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add item' });
  await dialog.getByLabel('Name').fill(name);
  await chooseOption(dialog.getByLabel('Tracking'), 'Bulk');
  await dialog.getByLabel('Initial quantity').fill(String(qty));
  if (cost) await dialog.getByLabel('Unit cost (optional)').fill(String(cost));
  await dialog.getByRole('button', { name: 'Create item' }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 8000 });
  await page.getByText(name).first().waitFor({ state: 'visible', timeout: 8000 });
}

async function addDiscreteItem(name, cost, { category, location } = {}) {
  await page.getByRole('button', { name: 'Add item' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add item' });
  await dialog.getByLabel('Name').fill(name);
  // Tracking defaults to DISCRETE ("Bulk"-labelled family); leave it as-is for a plain unit.
  if (cost) await dialog.getByLabel('Unit cost (optional)').fill(String(cost));
  // A category is what gives the item a custom-field schema, and the location is what it
  // inherits values *from* — both are needed for the inheritance shots.
  // Not exact: both option lists render a `meta` suffix (an item count) inside the option, so
  // its accessible name is "<name> <n> items", not the bare name.
  if (category) await chooseOption(dialog.getByLabel('Category (optional)'), category, { exact: false });
  if (location) {
    await chooseOption(dialog.getByRole('combobox', { name: 'Location' }), location, { exact: false });
  }
  await dialog.getByRole('button', { name: 'Create item' }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 8000 });
  await page.getByText(name).first().waitFor({ state: 'visible', timeout: 8000 });
}

async function addContact(name) {
  await page.goto(`${BASE}contacts`, { waitUntil: 'domcontentloaded' });
  const input = page.getByPlaceholder('Add a contact…');
  await input.waitFor({ state: 'visible', timeout: 10000 });
  await input.fill(name);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByText(name).first().waitFor({ state: 'visible', timeout: 8000 });
}

async function addProject(name) {
  await page.goto(`${BASE}projects`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'New project' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name').fill(name);
  await dialog.getByRole('button', { name: 'Create project' }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 8000 });
  await page.getByText(name).first().waitFor({ state: 'visible', timeout: 8000 });
}

async function addWish(name, price) {
  await page.goto(`${BASE}purchase-orders`, { waitUntil: 'domcontentloaded' });
  await page.getByText('Wishlist', { exact: true }).first().click();
  await page.locator('[data-testid="wishlist-add"]').click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-testid="wishlist-name"]').fill(name);
  if (price) await dialog.locator('[data-testid="wishlist-target-price"]').fill(String(price));
  await dialog.getByRole('button', { name: /Add to wishlist|Save/ }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 8000 });
}

async function addGaugeItem(name) {
  await page.getByRole('button', { name: 'Add item' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add item' });
  await dialog.getByLabel('Name').fill(name);
  await chooseOption(dialog.getByLabel('Tracking'), 'Consumable');
  await dialog.getByLabel('Unit', { exact: true }).fill('g');
  await dialog.getByLabel('Full capacity').fill('1000');
  await dialog.getByLabel('Tare (empty)').fill('250');
  await dialog.getByRole('button', { name: 'Create item' }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 8000 });
  await page.getByText(name).first().waitFor({ state: 'visible', timeout: 8000 });
}

/**
 * Create a category and give it one custom field (issue #97's dictionary).
 *
 * The category manager is a dialog reached from the inventory "More" menu, so this opens it,
 * creates the category, fills the add-field form and closes up again. Seeding a category is
 * what makes the inheritance shots possible at all — without one there is no custom field to
 * hold an inheritable value.
 */
async function addCategoryWithField(categoryName, fieldName) {
  await gotoInventory();
  await page.getByRole('button', { name: 'More inventory actions' }).click();
  await page.getByRole('menuitem', { name: 'Categories', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Categories & schemas' });
  await dialog.waitFor({ state: 'visible', timeout: 8000 });

  await dialog.getByRole('textbox', { name: 'New category name' }).fill(categoryName);
  await dialog.getByRole('button', { name: 'Add category' }).click();
  await dialog.getByRole('button', { name: new RegExp(categoryName) }).click();

  await dialog.getByRole('textbox', { name: 'Field name' }).fill(fieldName);
  await dialog.getByRole('button', { name: /Add field/ }).click();
  await dialog.getByText(fieldName).first().waitFor({ state: 'visible', timeout: 8000 });

  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden', timeout: 8000 });
}

/**
 * Wait for any success toast to disappear.
 *
 * Toasts stack in an overlay above the page and intercept pointer events while they animate
 * out, so a click issued straight after a save-driven toast retries until it times out — even
 * though its target is visible and enabled the whole time.
 */
async function waitForToastsToClear() {
  // Not tolerant: a toast that stays would be in the next image, or would take its clicks.
  await page.waitForFunction(
    () => [...document.querySelectorAll('[data-testid="toast"]')].every((toast) => !toast.checkVisibility()),
    null,
    { timeout: 15000 },
  );
}

/** Open a location's Edit dialog from its row in the tree. */
async function openLocationEditor(locationName) {
  await gotoInventory();
  const row = page.getByRole('treeitem', { name: new RegExp(locationName) }).first();
  await row.hover();
  await row.getByRole('button', { name: `Edit ${locationName}` }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit location' });
  await dialog.waitFor({ state: 'visible', timeout: 8000 });
  return dialog;
}

/**
 * Give a location an inheritable value for a dictionary field (issue #97) — the offer that
 * everything stored inside it can then adopt.
 */
async function setInheritableLocationField(locationName, fieldName, value) {
  const dialog = await openLocationEditor(locationName);
  await chooseOption(dialog.getByRole('combobox', { name: 'Custom field to add' }), fieldName);
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();

  // The row's value box commits on blur, not per keystroke.
  const input = dialog.getByRole('textbox', { name: fieldName });
  await input.waitFor({ state: 'visible', timeout: 8000 });
  await input.fill(value);
  await input.blur();
  await page.waitForTimeout(600);
  return dialog;
}

async function addLocation(name, { description, colour, parent } = {}) {
  await page.getByRole('button', { name: 'Add location' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add location' });
  await dialog.getByLabel('Name').fill(name);
  if (description) await dialog.getByLabel('Description (optional)').fill(description);
  if (colour) await dialog.getByRole('radio', { name: colour }).click();
  // Always chosen, never left alone: the dialog offers the selected location as the parent, and
  // creating a location selects it, so an untouched picker nests each one inside the last.
  await dialog.getByRole('combobox', { name: 'Parent (optional)' }).click();
  await page.getByRole('option', { name: parent ?? '— Top level —' }).click();
  await dialog.getByRole('button', { name: 'Create' }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 8000 });
  await page.getByText(name).first().waitFor({ state: 'visible', timeout: 8000 });
}

// Every image shows the seed, so a seed that fails ends the run.
await required('seed', async () => {
  console.log('Seeding synthetic demo data…');
  await addLocation('Garage', { description: 'Main workshop and storage', colour: 'Teal' });
  await addLocation('Workshop Shelf A', { parent: 'Garage' });
  await addLocation('Kitchen', { description: 'Household consumables', colour: 'Amber' });
  // A category with a custom field, and a location offering an inheritable value for it —
  // the setup the location-inheritance shots photograph (issue #97).
  await addCategoryWithField('Power tools', 'Storage conditions');
  await waitForToastsToClear();
  await setInheritableLocationField('Garage', 'Storage conditions', 'Dry, unheated');
  await page.keyboard.press('Escape').catch(() => {});
  // The save toast overlays the page and would swallow the next dialog's clicks.
  await waitForToastsToClear();

  await addBulkItem('M3 × 10 Socket Screws', 250, 0.05);
  await addBulkItem('USB-C Cable 1m', 12, 4.5);
  await addDiscreteItem('Raspberry Pi 5 (8GB)', 65);
  // Sits inside Garage, so it can inherit the Storage conditions the Garage offers.
  await addDiscreteItem('Cordless Drill', 45, {
    category: 'Power tools',
    location: 'Workshop Shelf A',
  });
  await addGaugeItem('PLA Filament — Galaxy Black');
  // A few more so a long list spans more than one page for the pagination shot.
  await addDiscreteItem('Multimeter', 30);
  await addBulkItem('Heat-shrink Assortment', 200, 0.02);
  await addDiscreteItem('Label Printer', 55);
  // Data for the people/purchasing/reports screens (all invented — public-repo hygiene).
  await addContact('Alex Rivera');
  await addProject('Workshop LED Sign');
  await addWish('Cordless impact driver', 120);
});

/**
 * Give an item a **synthetic** photo, so the photo-led views (Card, Gallery) document what they
 * actually look like in use rather than a wall of "no image" glyphs (issue #444).
 *
 * The picture is generated in-page on a canvas, for the same two reasons the location photo is
 * (see below): the repo stays free of binary fixtures, and the sample can never be a real
 * photograph of a real thing. Each item gets its own hue, so the wall reads as several distinct
 * pictures rather than one repeated tile.
 */
async function addItemPhoto(itemName, hue) {
  const card = page
    .locator('#main-content')
    .getByRole('heading', { name: itemName })
    .locator('xpath=ancestor::div[contains(@class,"select-none")][1]');
  await card.first().getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Edit details' }).click();
  const dialog = page.getByRole('dialog').first();
  // "Images" is a section *inside* the "Media & docs" rail tab, not a tab of its own.
  await dialog.getByRole('tab', { name: 'Media & docs' }).click();
  await dialog.getByRole('heading', { name: 'Images' }).waitFor({ state: 'visible', timeout: 8000 });

  const bytes = await page.evaluate(async (h) => {
    const canvas = document.createElement('canvas');
    canvas.width = 600;
    canvas.height = 600;
    const g = canvas.getContext('2d');
    const grad = g.createLinearGradient(0, 0, 600, 600);
    grad.addColorStop(0, `hsl(${h} 45% 62%)`);
    grad.addColorStop(1, `hsl(${(h + 40) % 360} 40% 34%)`);
    g.fillStyle = grad;
    g.fillRect(0, 0, 600, 600);
    g.fillStyle = 'rgba(255,255,255,0.22)';
    for (let i = 0; i < 5; i += 1) g.fillRect(0, 60 + i * 110, 600, 26);
    g.fillStyle = 'rgba(0,0,0,0.28)';
    g.beginPath();
    g.arc(420, 200, 110, 0, Math.PI * 2);
    g.fill();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.9));
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  }, hue);

  await dialog
    .locator('input[type="file"]')
    .first()
    .setInputFiles({ name: 'sample.webp', mimeType: 'image/webp', buffer: Buffer.from(bytes) });
  // The tab has no picture until the upload is stored.
  await waitUntilReady(dialog, [dialog.locator('img').first()]);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden', timeout: 8000 });
}

// Photograph a few of the seeded items. Part of the seed: without it, each image of the inventory
// would show the no-image fallback in place of a photo.
await required('item photos', async () => {
  await gotoInventory();
  const photographed = [
    ['Cordless Drill', 28],
    ['Raspberry Pi 5 (8GB)', 150],
    ['Label Printer', 210],
    ['Multimeter', 330],
    ['USB-C Cable 1m', 95],
  ];
  for (const [name, hue] of photographed) {
    const card = page
      .locator('#main-content')
      .getByRole('heading', { name })
      .locator('xpath=ancestor::div[contains(@class,"select-none")][1]')
      .first();
    await card.waitFor({ state: 'visible', timeout: 8000 });
    // Skip an item that already carries a photo, so a re-run against a seeded profile does not
    // stack a second identical image onto every one of them.
    if ((await card.locator('img').count()) > 0) continue;
    await addItemPhoto(name, hue);
    await card.locator('img').first().waitFor({ state: 'visible', timeout: 8000 });
  }
});

// ── Captures ─────────────────────────────────────────────────────────────────
console.log('Capturing screenshots…');

// Dashboard overview.
await attempt('dashboard.png', async () => {
  await page.goto(`${BASE}`, { waitUntil: 'domcontentloaded' });
  // The stock value of the seed: a widget that still loads has skeleton bars in place of it. The
  // database widget shows the version that the engine reported.
  await shot('dashboard', page.locator('#main-content'), {
    settle: 800,
    expect: ['£265.50', 'Workshop LED Sign', 'Label Printer', /^SQLite \d/],
  });
});

// Inventory workspace (location tree + item list).
await attempt('inventory-workspace.png', async () => {
  await gotoInventory();
  await shot('inventory-workspace', page.locator('#main-content'), {
    settle: 600,
    expect: ['M3 × 10 Socket Screws', 'Label Printer'],
  });
});

// The location tree on its own.
// Clipped to its rows: the tree element itself stretches to the foot of the window.
await attempt('locations-tree.png', async () => {
  const tree = page.getByRole('tree', { name: 'Locations' });
  const treeBox = await visibleBox(tree);
  const lastRow = await visibleBox(tree.getByRole('treeitem').last());
  await shot('locations-tree', null, {
    clip: { ...treeBox, height: lastRow.y + lastRow.height - treeBox.y + 8 },
    expect: ['Garage', 'Workshop Shelf A', 'Kitchen'].map((name) =>
      tree.getByRole('treeitem', { name: new RegExp(name) }).first(),
    ),
  });
});

// --- Location photos & regions (issue #81) ---------------------------------------
// The photo is *generated in-page* rather than loaded from a fixture: it keeps the repo free
// of a binary asset, and it guarantees the sample stays synthetic — a real photograph of a
// real space is exactly the personal data public-repo hygiene forbids.
try {
  const dialog = await openLocationEditor('Workshop Shelf A');
  await dialog.getByRole('tab', { name: 'Photos' }).click();

  const bytes = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 800;
    const g = canvas.getContext('2d');
    g.fillStyle = '#8a6a44';
    g.fillRect(0, 0, canvas.width, canvas.height);
    ['#c9d6df', '#e8d5b7', '#bcd4c4', '#d9c2d4'].forEach((fill, i) => {
      g.fillStyle = fill;
      g.fillRect(40 + i * 290, 120, 250, 560);
      g.fillStyle = '#333';
      g.font = 'bold 40px sans-serif';
      g.fillText(`Bay ${i + 1}`, 70 + i * 290, 730);
    });
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.9));
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  });

  await dialog
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name: 'shelf-bays.webp',
      mimeType: 'image/webp',
      buffer: Buffer.from(bytes),
    });
  // The photo itself: the tab has no picture until the upload is stored.
  await shot('location-photos-tab', dialog, { settle: 500, expect: [dialog.locator('img').first()] });

  await dialog
    .getByRole('button', { name: /Draw regions/i })
    .first()
    .click();
  const editor = page.getByRole('dialog').last();
  await editor.waitFor({ state: 'visible', timeout: 8000 });
  await page.waitForTimeout(1200);

  // Drag a rectangle over the second bay, in the image's own proportions.
  await editor.getByRole('radio', { name: 'Rectangle' }).first().click();
  // Not tolerant: without the photo or the name field there is no region to document.
  const photo = editor.locator('img').first();
  const photoBox = await visibleBox(photo);
  // The photo keeps its proportions inside its element, with an empty band on two sides.
  const { width, height } = await photo.evaluate((img) => ({
    width: img.naturalWidth,
    height: img.naturalHeight,
  }));
  const scale = Math.min(photoBox.width / width, photoBox.height / height);
  const at = (fx, fy) => ({
    x: photoBox.x + photoBox.width / 2 + (fx - 0.5) * width * scale,
    y: photoBox.y + photoBox.height / 2 + (fy - 0.5) * height * scale,
  });
  const from = at(0.27, 0.14);
  const to = at(0.488, 0.86);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
  const nameField = editor.getByLabel(/Region name/i).first();
  await nameField.waitFor({ state: 'visible', timeout: 8000 });
  await nameField.fill('Bay 2 — capacitors');
  await nameField.blur();
  await page.waitForTimeout(600);
  await shot('location-region-editor', editor, { settle: 500 });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.keyboard.press('Escape');
} catch (err) {
  failed += 1;
  console.warn(`  ✗ location photos — ${err instanceof Error ? err.message : String(err)}`);
}

// --- Location statistics (issues #458 + #457) ------------------------------------
// Showcase the value AND volumetric tiles together: give the Cordless Drill a size and Workshop
// Shelf A (the location it sits in) an internal size, so the Statistics tab shows a real "Space
// used" against the shelf's capacity, plus the value-by-category breakdown.
try {
  // 1. Size the drill (300 × 200 × 150 mm) via its edit-details dialog.
  await gotoInventory();
  const drillCard = page
    .locator('#main-content')
    .getByRole('heading', { name: 'Cordless Drill' })
    .locator('xpath=ancestor::div[contains(@class,"select-none")][1]');
  await drillCard.first().getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Edit details' }).click();
  const detail = page.getByRole('dialog');
  await detail.getByTestId('item-details-width').fill('300');
  await detail.getByTestId('item-details-height').fill('200');
  await detail.getByTestId('item-details-depth').fill('150');
  const saveDetail = detail.getByTestId('item-details-save');
  await saveDetail.click();
  await saveDetail.filter({ hasText: 'Saved' }).waitFor({ state: 'visible', timeout: 5000 });
  await page.keyboard.press('Escape');

  // 2. Give Workshop Shelf A an internal size (400 × 300 × 300 mm ≈ 36 L).
  let shelf = await openLocationEditor('Workshop Shelf A');
  await shelf.getByTestId('location-width').fill('400');
  await shelf.getByTestId('location-height').fill('300');
  await shelf.getByTestId('location-depth').fill('300');
  await shelf.getByRole('button', { name: 'Save changes' }).click();
  await shelf.waitFor({ state: 'detached', timeout: 5000 });

  // 3. Capture the Statistics tab — value, items, units and space used, with utilisation.
  shelf = await openLocationEditor('Workshop Shelf A');
  await shelf.getByRole('tab', { name: 'Statistics' }).click();
  await shelf.getByTestId('location-stats-volume').waitFor({ state: 'visible', timeout: 8000 });
  await shot('location-statistics', shelf, { settle: 600 });
  await page.keyboard.press('Escape');
} catch (err) {
  failed += 1;
  console.warn(`  ✗ location statistics — ${err instanceof Error ? err.message : String(err)}`);
}

// A single item card (crop). The card root Surface carries the `select-none` class.
const firstCard = page
  .locator('#main-content')
  .getByRole('heading', { name: 'M3 × 10 Socket Screws' })
  .locator('xpath=ancestor::div[contains(@class,"select-none")][1]');
await shot('item-card', firstCard.first());

// The Add-item dialog.
await attempt('add-item-dialog.png', async () => {
  await gotoInventory();
  await page.getByRole('button', { name: 'Add item' }).click();
  await shot('add-item-dialog', page.getByRole('dialog', { name: 'Add item' }));
  await page.keyboard.press('Escape');
});

// The container-weight (tare) picker, reached from the gauge fields of the Add-item dialog.
// It only appears once the gauge is measured by mass, so the unit is set to `g` first.
await attempt('tare-preset-picker.png', async () => {
  await gotoInventory();
  await page.getByRole('button', { name: 'Add item' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add item' });
  await chooseOption(dialog.getByLabel('Tracking'), 'Consumable');
  await dialog.getByLabel('Unit', { exact: true }).fill('g');
  await dialog.getByTestId('create-item-tare-preset').click();
  const picker = page.getByRole('dialog', { name: 'Pick a container' });
  await picker.waitFor({ state: 'visible', timeout: 8000 });
  // The list is the built-in catalogue, which needs no query. The seed saves no container of its own,
  // so the query for those has nothing to add, and the list is complete when its first entry is there.
  await shot('tare-preset-picker', picker, { settle: 500, expect: [picker.getByRole('listitem').first()] });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
});

// ── Search ───────────────────────────────────────────────────────────────────
// Quick search: type a term and capture the top of the screen — the header, the search box
// with the query, and the matching result. A clipped viewport region reads far better than
// the full-height list panel (which is mostly empty when a query narrows to a few results).
await attempt('search-quick.png', async () => {
  await gotoInventory();
  // The search has narrowed the list when an item that does not match was there and has left it.
  const results = page.locator('#main-content');
  const other = results.getByRole('heading', { name: 'Label Printer' });
  await other.waitFor({ state: 'visible' });
  await page.getByLabel('Search items').fill('screw');
  await other.waitFor({ state: 'hidden' });
  await shot('search-quick', null, {
    settle: 400,
    clip: await clipFrom(pageHeader(), 500),
    expect: [results.getByRole('heading', { name: 'M3 × 10 Socket Screws' })],
  });
  await page.getByLabel('Search items').fill('');
});

// Visual builder: open it from the More menu and capture the panel (its NL box, text-query
// box and the graphical condition group are all in one Surface headed "Visual search").
// The menu row is a checkbox item (it toggles the panel), so it has the menuitemcheckbox role.
try {
  await page.getByRole('button', { name: 'More inventory actions' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Visual search' }).click();
  const builder = page
    .getByRole('heading', { name: 'Visual search' })
    .locator('xpath=ancestor::div[contains(@class,"space-y-3")][1]');
  await shot('search-visual-builder', builder.first(), { settle: 500 });
} catch (err) {
  failed += 1;
  console.warn(`  ✗ search-visual-builder.png — ${err instanceof Error ? err.message : String(err)}`);
}

// ── Inventory detail & views ─────────────────────────────────────────────────
// A consumable item's card, to show the gauge (crop of the PLA filament card).
await attempt('item-card-gauge.png', async () => {
  await gotoInventory();
  const gaugeCard = page
    .locator('#main-content')
    .getByRole('heading', { name: 'PLA Filament — Galaxy Black' })
    .locator('xpath=ancestor::div[contains(@class,"select-none")][1]');
  await shot('item-card-gauge', gaugeCard.first());
});

// The tabbed item-detail dialog (reused across many feature pages): open a card's More menu
// and choose "Edit details…".
try {
  const drillCard = page
    .locator('#main-content')
    .getByRole('heading', { name: 'Cordless Drill' })
    .locator('xpath=ancestor::div[contains(@class,"select-none")][1]');
  await drillCard.first().getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Edit details' }).click();
  await shot('item-detail', page.getByRole('dialog').first(), { settle: 600 });
  await page.keyboard.press('Escape').catch(() => {});
} catch (err) {
  failed += 1;
  console.warn(`  ✗ item-detail.png — ${err instanceof Error ? err.message : String(err)}`);
}

/**
 * Choose how the inventory lists its items: More → View → `mode`.
 *
 * The row of the menu names the view in use, so the menu is opened again to prove that the choice
 * took effect: a list is drawn the same way while it waits for one. The menu gives the focus back to
 * its button as it closes, so the button loses it here, or the image would show its focus ring.
 */
async function chooseView(mode) {
  const more = page.getByRole('button', { name: 'More inventory actions' });
  await more.click();
  await page.getByRole('menuitem', { name: /^View:/ }).click();
  await page.getByRole('menuitemradio', { name: mode }).click();
  await page.getByRole('menuitemradio', { name: mode }).waitFor({ state: 'hidden', timeout: 8000 });

  await more.click();
  const chosen = page.getByRole('menuitem', { name: `View: ${mode}`, exact: true });
  await chosen.waitFor({ state: 'visible', timeout: 8000 });
  await page.keyboard.press('Escape');
  await chosen.waitFor({ state: 'hidden', timeout: 8000 });
  await more.blur();
}

// The Table (spreadsheet), Gallery and Compact views (issue #444). The Table shot starts at the
// app header; the other two are cropped below it, so each is the list itself.
for (const [name, mode, anchor, height] of [
  ['inventory-table', 'Table', pageHeader, 620],
  ['inventory-gallery', 'Gallery', () => page.locator('#main-content'), 640],
  ['inventory-compact', 'Compact', () => page.locator('#main-content'), 470],
]) {
  await attempt(`${name}.png`, async () => {
    await gotoInventory();
    await chooseView(mode);
    await shot(name, null, {
      settle: 500,
      clip: await clipFrom(anchor(), height),
      expect: ['Cordless Drill', ...(mode === 'Table' ? [page.getByRole('table')] : [])],
    });
  });
  // Put Card view back, whether or not the capture succeeded, from a fresh load of the screen so
  // that a menu which a failed step left open is not in the way. The view is a saved preference,
  // and every later image of the inventory would show it.
  await required(`card view after ${name}.png`, async () => {
    await gotoInventory();
    await chooseView('Card');
  });
}

/** Switch "Paginate list" on or off, from the state that the menu shows it to be in. */
async function setPaginated(on) {
  await page.getByRole('button', { name: 'More inventory actions' }).click();
  const item = page.getByRole('menuitemcheckbox', { name: 'Paginate list' });
  await item.waitFor({ state: 'visible', timeout: 8000 });
  if (((await item.getAttribute('aria-checked')) === 'true') !== on) await item.click();
  if (await item.isVisible()) await page.keyboard.press('Escape');
  await item.waitFor({ state: 'hidden', timeout: 8000 });
  await page.getByTestId('inventory-pagination').waitFor({ state: on ? 'visible' : 'hidden', timeout: 8000 });
}

// The pagination control (issue #20) — enable "Paginate list", shrink the page size so the
// seeded items span more than one page, and capture the control at the foot of the list.
//
// The page size is set from **Settings**, not from the control's own picker: `Pagination`
// renders nothing at all while there is only one page (`pageCount <= 1`), and the default size
// of 50 comfortably holds the whole seeded inventory — so the picker does not exist yet at the
// moment it is needed. Setting the preference first is what splits the list and brings the
// control into being.
await attempt('inventory-pagination.png', async () => {
  await setPageSize('5');
  await gotoInventory();
  await setPaginated(true);
  await shot('inventory-pagination', page.getByTestId('inventory-pagination'), { settle: 400 });
});
// Both are saved preferences, and every later image of the inventory would show them.
await required('scrolling list after inventory-pagination.png', async () => {
  await gotoInventory();
  await setPaginated(false);
  await setPageSize('50');
});

// ── Location-inherited custom fields (issue #97) ─────────────────────────────
// The location's side of the feature: the "Fields" panel in the Edit-location dialog, where a
// location sets a value and chooses whether to offer it to its contents.
try {
  const dialog = await openLocationEditor('Garage');
  const panel = dialog.getByText('Fields', { exact: true }).locator('xpath=ancestor::section[1]');
  // The row of the field that the seed gave the location: the panel is empty until it is read.
  await shot('location-inheritable-fields', panel.first(), {
    settle: 500,
    expect: [dialog.getByRole('textbox', { name: 'Storage conditions' })],
  });
  await page.keyboard.press('Escape').catch(() => {});
} catch (err) {
  failed += 1;
  console.warn(`  ✗ location-inheritable-fields.png — ${err instanceof Error ? err.message : String(err)}`);
}

// ── Location dimensions & derived volume (issue #457) ────────────────────────
// The internal size fields on the Edit-location dialog: width, height and depth (in the user's
// dimension unit) with the live derived-volume preview beneath. Filled to 400 × 300 × 250 mm =
// 30,000,000 mm³ = 30 L so the "Volume ≈ 30 L" line is captured. Not saved — the shot is of the
// live preview, so this leaves the synthetic Garage location unchanged for later captures.
try {
  const dialog = await openLocationEditor('Garage');
  await dialog.getByTestId('location-width').fill('400');
  await dialog.getByTestId('location-height').fill('300');
  await dialog.getByTestId('location-depth').fill('250');
  await dialog.getByTestId('location-volume-preview').waitFor({ state: 'visible', timeout: 8000 });
  // The outer wrapper holds both the header + fields and the volume-preview line.
  const group = dialog.getByText('Dimensions (optional)', { exact: true }).locator('xpath=ancestor::div[2]');
  await shot('location-dimensions', group.first(), { settle: 400 });

  // The Advanced disclosure (Phase 2): the usable-volume override + packing-efficiency % that
  // refine cube utilisation. Open it and fill both so the shot shows real values, not blanks.
  await dialog.getByTestId('location-advanced-toggle').click();
  await dialog.getByTestId('location-usable-volume').waitFor({ state: 'visible', timeout: 8000 });
  await dialog.getByTestId('location-usable-volume').fill('28');
  await dialog.getByTestId('location-packing-factor').fill('70');
  const advanced = dialog.getByTestId('location-advanced-toggle').locator('xpath=ancestor::div[1]');
  await shot('location-advanced', advanced.first(), { settle: 400 });
  await page.keyboard.press('Escape').catch(() => {});
} catch (err) {
  failed += 1;
  console.warn(`  ✗ location-dimensions.png — ${err instanceof Error ? err.message : String(err)}`);
}

// The item's side: the source picker on the Classification tab, offering
// "Inherit — <value> (from <location>)" beside the option to set the item's own value.
try {
  await gotoInventory();
  const drillCard = page
    .locator('#main-content')
    .getByRole('heading', { name: 'Cordless Drill' })
    .locator('xpath=ancestor::div[contains(@class,"select-none")][1]');
  await drillCard.first().getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Edit details' }).click();
  const detail = page.getByRole('dialog').first();
  await detail.getByRole('tab', { name: 'Classification' }).click();

  // Switch the field to Inherit before capturing. The picker defaults to "Set a value for this
  // item", so an untouched shot would document the option the page *isn't* about — the point
  // here is the resolved inherited value and where it came from.
  await chooseOption(
    detail.getByRole('combobox', { name: 'Storage conditions — Where this value comes from' }),
    /^Inherit —/,
    { exact: false },
  );
  await page.waitForTimeout(600);

  const fields = detail.getByText('Custom fields', { exact: true }).locator('xpath=ancestor::section[1]');
  await shot('item-inherited-field', fields.first(), { settle: 600 });
  await page.keyboard.press('Escape').catch(() => {});
} catch (err) {
  failed += 1;
  console.warn(`  ✗ item-inherited-field.png — ${err instanceof Error ? err.message : String(err)}`);
}

// The category manager's "Fill from an open database" panel (issue #616), photographed on the
// `Movie` preset — the one preset that ships with a database already attached, so the shot shows
// the feature in the state a user first meets it rather than an empty tick-box.
try {
  await gotoInventory();
  await page.getByRole('button', { name: 'More inventory actions' }).click();
  await page.getByRole('menuitem', { name: 'Categories', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Categories & schemas' });
  await dialog.waitFor({ state: 'visible', timeout: 8000 });

  await dialog.getByRole('button', { name: /Add from a preset/ }).click();
  const picker = page.getByRole('dialog', { name: 'Add a category from a preset' });
  await picker.waitFor({ state: 'visible', timeout: 8000 });
  await picker.getByRole('textbox', { name: 'Search presets' }).fill('Movie');
  await picker.getByRole('button', { name: 'Add Movie preset' }).click();
  await picker.waitFor({ state: 'hidden', timeout: 20000 });

  // Wait for the preset's *last* field, not for the category row: the seed creates the category
  // first and then adds its sixteen fields one at a time, and the panel below resolves each of the
  // database's values against those fields — captured too early it would report them as missing.
  await dialog.getByText('Watched', { exact: true }).waitFor({ state: 'visible', timeout: 30000 });

  await shot('category-lookup-sources', dialog.getByRole('group', { name: /Fill from an open database/ }), {
    settle: 500,
  });
  await page.keyboard.press('Escape').catch(() => {});
  await dialog.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
  await waitForToastsToClear();
} catch (err) {
  failed += 1;
  console.warn(`  ✗ category-lookup-sources.png — ${err instanceof Error ? err.message : String(err)}`);
}

/** The card of an item in the inventory list. The card root Surface carries the `select-none` class. */
const itemCard = (name) =>
  page
    .locator('#main-content')
    .getByRole('heading', { name })
    .locator('xpath=ancestor::div[contains(@class,"select-none")][1]')
    .first();

/**
 * Wait until the database holds the change to an item that its own history describes as `entry`.
 *
 * The card shows a new quantity before it is written, and a page that is left in between loses the
 * write. The history is read from the database, and read again when a write ends.
 */
async function waitUntilRecorded(name, entry) {
  await itemCard(name).getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Edit details' }).click();
  const dialog = page.getByRole('dialog').first();
  await dialog.getByRole('tab', { name: 'Activity' }).click();
  await dialog.getByText(entry).first().waitFor({ state: 'visible', timeout: 15000 });
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden', timeout: 8000 });
}

/** Type an exact quantity into the card of an item, which is one row in the Activity Log. */
async function setQuantity(name, quantity) {
  const card = itemCard(name);
  await card.getByTestId('quantity-edit').click();
  const input = card.getByTestId('quantity-input');
  await input.fill(String(quantity));
  await input.press('Enter');
  await card
    .getByTestId('quantity-edit')
    .filter({ hasText: new RegExp(`^${quantity}$`) })
    .waitFor({ state: 'visible', timeout: 8000 });
  await waitUntilRecorded(name, `(now ${quantity})`);
}

// Draw stock down, so the Reports screen has consumption to report: a rate for each unit of measure
// (grams from the gauge, bare units from the rest), a turnover and the days of cover. Deliberately
// placed *after* the `item-card-gauge` capture above so that image still shows a full gauge. Part of
// the seed: without it, the Reports and Activity images would not show the documented figures.
//
// The amounts are what a workshop uses in a season, so that the figures are ones a reader can
// believe: £33.20 of the £265.50 in stock, which is a turnover of 0.1× and 675 days of cover.
// Each quantity is typed, not stepped to: every step is its own Activity Log row, and the activity
// capture below should read as a varied log rather than a column of identical decrements.
await required('consumption seed', async () => {
  await gotoInventory();
  await itemCard('PLA Filament — Galaxy Black').getByRole('button', { name: 'Update gauge' }).click();
  const gaugeDialog = page.getByRole('dialog');
  await gaugeDialog.getByLabel(/Amount used/).fill('150');
  await gaugeDialog.getByTestId('gauge-apply').click();
  await gaugeDialog.waitFor({ state: 'hidden', timeout: 8000 });
  await waitForToastsToClear();
  await waitUntilRecorded('PLA Filament — Galaxy Black', '(now 850g)');

  await setQuantity('M3 × 10 Socket Screws', 150); // 100 used, at £0.05
  await setQuantity('USB-C Cable 1m', 6); // 6 used, at £4.50
  await setQuantity('Heat-shrink Assortment', 140); // 60 used, at £0.02
  await waitForToastsToClear();
});

// ── Data-dependent screens (need the seed above) ─────────────────────────────
/**
 * Capture the main region of the screen at `path`, once it shows each of `expect`: a list, or a
 * function that makes one from the main region.
 *
 * `fullHeight` is for a screen that loads a panel only when the panel is on screen.
 */
async function screenShot(name, path, { expect: markers, fullHeight = false }) {
  try {
    await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' });
    const main = page.locator('#main-content');
    const expect = typeof markers === 'function' ? markers(main) : markers;
    const capture = () => shot(name, main, { settle: 400, expect });
    await (fullHeight ? withFullHeight(main, capture, expect) : capture());
  } catch (err) {
    failed += 1;
    console.warn(`  ✗ ${name}.png — ${err instanceof Error ? err.message : String(err)}`);
  }
}

await screenShot('contacts', 'contacts', { expect: ['Alex Rivera'] });
await screenShot('bookings', 'bookings', { expect: ['No bookings yet'] });
// Reports loads a panel only when it is on screen, and most of its panels are below the fold. The
// figures are the seed's: stock worth £232.30 after the draw-down above, at 5 g of filament a day,
// with 675 days of cover. Each panel is named by what it draws from its own query, because its
// title is there before the query starts and stays there when the query fails. The low-stock and
// dead-stock cards show a dash when their query fails, so each must show a figure.
await screenShot('reports', 'reports', {
  fullHeight: true,
  expect: (main) => [
    '£232.30',
    '5g/day',
    /^675 days$/,
    ...['stat-low-stock', 'stat-dead-stock'].map((card) => main.getByTestId(card).filter({ hasText: /\d/ })),
    ...[
      'value-breakdown',
      'consumption-breakdown',
      'movement-chart',
      'abc-breakdown',
      'turnover-table',
      'stock-aging-chart',
      'hygiene-summary',
      'hygiene-checklist',
      'spend-empty',
      'sales-empty',
    ].map((panel) => main.getByTestId(panel).first()),
    main.getByTestId('valuation-sparkline').locator('polyline').first(),
  ],
});
// The newest row and the oldest: the log is complete when both are there.
await screenShot('activity', 'activity', {
  expect: ['Quantity -60 (now 140)', 'Gauge updated', 'Created "M3 × 10 Socket Screws"'],
});
await screenShot('alerts', 'alerts', { expect: ['No active alerts'] });
await screenShot('upcoming', 'upcoming', { expect: ['Nothing upcoming'] });
// These two screens read nothing from the database: their own text is all that they have to show.
await screenShot('sync', 'sync', { expect: ['Share settings between my devices', 'Push now'] });
await screenShot('home-assistant', 'home-assistant', { expect: ['What you are about to build'] });

// ── A project with a budget, expenses and a bill of materials ────────────────
// Filled in here rather than with the rest of the seed, so that its spend and its shopping list
// stay out of the reports, activity, alerts and upcoming images above.
await attempt('projects.png', async () => {
  await page.goto(`${BASE}projects`, { waitUntil: 'domcontentloaded' });
  const detail = page.locator('#main-content');
  await detail.getByRole('heading', { name: 'Bill of materials' }).waitFor({ state: 'visible' });

  await page.getByTestId('set-budget').click();
  const budget = page.getByRole('dialog', { name: 'Project budget' });
  await budget.getByTestId('budget-amount-input').fill('80');
  await budget.getByTestId('budget-save').click();
  await budget.waitFor({ state: 'hidden', timeout: 8000 });

  for (const [name, amount] of [
    ['Electronics', '50'],
    ['Shipping', '10'],
  ]) {
    await page.getByTestId('category-name-input').fill(name);
    await page.getByTestId('category-amount-input').fill(amount);
    await page.getByTestId('add-category').click();
    await detail.getByRole('button', { name: `Remove ${name}` }).waitFor({ state: 'visible' });
  }

  for (const [description, amount, category] of [
    ['LED strip and controller', '32.50', 'Electronics'],
    ['Postage', '4.95', 'Shipping'],
  ]) {
    await waitForToastsToClear();
    await page.getByTestId('add-expense').click();
    const expense = page.getByRole('dialog', { name: 'Add expense' });
    await expense.getByLabel('Description').fill(description);
    await expense.getByTestId('expense-amount-input').fill(amount);
    await chooseOption(expense.getByRole('combobox', { name: 'Category (optional)' }), category);
    await expense.getByTestId('expense-save').click();
    await expense.waitFor({ state: 'hidden', timeout: 8000 });
    await detail.getByText(description).first().waitFor({ state: 'visible' });
  }
  await waitForToastsToClear();

  // Two parts from the inventory and one that is not in it, which is what a parts list is for.
  for (const { item, description, quantity } of [
    { item: 'M3 × 10 Socket Screws', quantity: '8' },
    { item: 'USB-C Cable 1m', quantity: '1' },
    { description: 'Frosted acrylic sheet, A4', quantity: '2' },
  ]) {
    await page.getByRole('button', { name: 'Add line' }).click();
    const line = page.getByRole('dialog', { name: 'Add BOM line' });
    if (item) {
      await line.getByRole('combobox', { name: 'Inventory item (optional)' }).fill(item);
      await page.getByRole('option', { name: item }).click();
    } else {
      await line.getByLabel('Description').fill(description);
    }
    await line.getByLabel('Quantity').fill(quantity);
    await line.getByRole('button', { name: 'Add line' }).click();
    await line.waitFor({ state: 'hidden', timeout: 8000 });
    await detail
      .getByText(item ?? description)
      .first()
      .waitFor({ state: 'visible' });
  }
  await waitForToastsToClear();
  const filled = ['LED strip and controller', 'Postage', 'Frosted acrylic sheet, A4'];
  await withFullHeight(detail, () => shot('projects', detail, { settle: 600, expect: filled }), filled);
});

// ── Webhooks ─────────────────────────────────────────────────────────────────
// The Add dialog first (captured before submitting, so the form is shown filled in), then the
// screen itself with the resulting row.
//
// The signing mode is left on its default — a secret held by the bridge — which stores only a
// *name*. That is deliberate: the alternative generates a real secret and shows it once, and a
// screenshot of anything secret-shaped has no business in a public repository. The endpoint is a
// reserved `example.test` address for the same reason.
const WEBHOOK_NAME = 'Workshop automation';

try {
  await page.goto(`${BASE}webhooks`, { waitUntil: 'domcontentloaded' });
  const addButton = page.getByRole('button', { name: 'Add webhook' }).first();
  await addButton.waitFor({ state: 'visible', timeout: 12000 });

  // The dialog is always opened and always captured, so the form shot stays current — but it is
  // only *submitted* when this profile hasn't got the webhook already: submitting
  // unconditionally would stack up another row on every re-run against a persistent profile.
  const alreadyAdded = await page
    .getByText(WEBHOOK_NAME, { exact: true })
    .first()
    .isVisible()
    .catch(() => false);

  await addButton.click();
  const dialog = page.getByRole('dialog', { name: 'Add webhook' });
  await dialog.waitFor({ state: 'visible', timeout: 8000 });
  // Exact: `getByLabel` matches on substring by default, and "Name" is also a substring of the
  // signing block's "Secret name" — an inexact match would depend on field order to pick right.
  await dialog.getByLabel('Name', { exact: true }).fill(WEBHOOK_NAME);
  await dialog.getByLabel('URL').fill('https://automation.example.test/itemgubbins');
  await dialog.getByLabel('Secret name').fill('workshop-hook');
  await shot('webhooks-form', dialog, { settle: 600 });

  if (alreadyAdded) {
    await page.keyboard.press('Escape');
  } else {
    await dialog.getByRole('button', { name: 'Add webhook' }).click();
  }
  await dialog.waitFor({ state: 'hidden', timeout: 8000 });
  await waitForToastsToClear();

  // The clip is *measured*, not hardcoded. An element shot of `#main-content` is mostly empty
  // space — main is a flex column that stretches to the viewport, and one webhook fills little of
  // it — but a fixed top-region clip is no better: it cuts the content off as soon as anything
  // above it changes height. Measuring main and its last child instead brackets exactly the
  // content, whatever sits above it.
  const main = page.locator('#main-content');
  const mainBox = await main.boundingBox();
  const lastBox = await main.locator('> *').last().boundingBox();
  await shot('webhooks', null, {
    settle: 600,
    expect: [main.getByText(WEBHOOK_NAME, { exact: true }).first()],
    clip:
      mainBox && lastBox
        ? {
            // Flush to main's top edge rather than a few pixels above it: anything above is the
            // page header, and a clip that reaches for breathing room catches a sliver of its
            // button instead.
            x: 0,
            y: mainBox.y,
            width: VIEWPORT.width,
            height: lastBox.y + lastBox.height - mainBox.y + 24,
          }
        : undefined,
  });
} catch (err) {
  failed += 1;
  console.warn(`  ✗ webhooks — ${err instanceof Error ? err.message : String(err)}`);
}

// The Purchase Orders screen — a top-region clip so the Orders/Reorder/Wishlist tab bar and
// the New-order button (which sit above #main-content) are included, not just the empty list.
try {
  await page.goto(`${BASE}purchase-orders`, { waitUntil: 'domcontentloaded' });
  // The empty state is drawn only when the list of orders has loaded, and loaded empty.
  await shot('purchase-orders', null, {
    settle: 400,
    clip: await clipFrom(pageHeader(), 420),
    expect: [page.getByTestId('po-empty')],
  });
  // Then the Wishlist tab with the seeded entry.
  await page.getByText('Wishlist', { exact: true }).first().click();
  await shot('wishlist', null, {
    settle: 400,
    clip: await clipFrom(pageHeader(), 480),
    expect: ['Cordless impact driver'],
  });
} catch (err) {
  failed += 1;
  console.warn(`  ✗ purchase-orders/wishlist.png — ${err instanceof Error ? err.message : String(err)}`);
}

// The Modules manager (populated purely from the feature registry — no seed data needed).
try {
  await page.goto(`${BASE}modules`, { waitUntil: 'domcontentloaded' });
  // Each module's control is a Select, so the first of them is there once the list is.
  await shot('modules', page.locator('#main-content'), {
    settle: 400,
    expect: [page.locator('#main-content').getByRole('combobox').first()],
  });
} catch (err) {
  failed += 1;
  console.warn(`  ✗ modules.png — ${err instanceof Error ? err.message : String(err)}`);
}

// The Achievements screen (issue #412). Captured after the seeding above, so the item-count
// achievements the run has crossed show as unlocked beside the ones still to earn.
// Each marker is the whole status line of a card: the progress line above the cards has the word
// "unlocked" in it whatever the cards show.
await screenShot('achievements', 'achievements', { expect: [/^Unlocked \d/, /^Locked$/] });

/** Open the Appearance tab of Settings. */
async function openAppearance() {
  await page.goto(`${BASE}settings`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Settings' }).waitFor({ state: 'visible', timeout: 8000 });
  await page.getByRole('tab', { name: 'Appearance' }).click();
}

/** Choose a theme on the Appearance tab, and wait for the app to wear it. */
async function chooseTheme(scheme) {
  await page.getByTestId(`mode-${scheme}`).click();
  // The theme is a class on the root element.
  await page.waitForFunction(
    (wanted) => document.documentElement.classList.contains('dark') === (wanted === 'dark'),
    scheme,
  );
}

// Settings: Appearance (light, then dark), the filter box and the unit rows. One attempt for the four
// images, so that one cause is one failure: each step that fails ends the block, and no later image is
// taken of a dialog that the step left in the wrong state.
await attempt('settings', async () => {
  await openAppearance();
  const dialog = page.getByRole('dialog').first();

  // Force Light, capture; then Dark, capture — so the pair genuinely contrasts the themes
  // (the app's default is Dark, so an untoggled shot would be dark twice).
  try {
    for (const [name, scheme] of [
      ['settings-appearance', 'light'],
      ['settings-appearance-dark', 'dark'],
    ]) {
      await chooseTheme(scheme);
      await shot(name, dialog, { settle: 1200 });
    }
  } finally {
    // The theme is a saved preference, and every later image is documented in Dark. So a step that
    // failed after Light was chosen must not leave it there.
    await required('dark theme after settings-appearance.png', async () => {
      if (await page.evaluate(() => document.documentElement.classList.contains('dark'))) return;
      await openAppearance();
      await chooseTheme('dark');
    });
  }

  // The cross-tab filter box (issue #133). "stock" is chosen because it matches rows in more than
  // one section, so the shot actually shows the point of it: results from across the whole dialog,
  // each group captioned with the section it came from.
  const search = page.getByTestId('settings-search');
  await search.fill('stock');
  await shot('settings-search', dialog, { settle: 1200 });
  await search.fill('');
  await page.waitForTimeout(300);

  // The unit rows (issue #267). The *volume* row is what's scrolled to rather than the weight one:
  // scrolling stops as soon as the target is visible, so aiming at the last of the three leaves
  // the two above it in frame, which is the point of the shot.
  await page.getByTestId('setting-volume-unit').scrollIntoViewIfNeeded();
  await shot('settings-units', dialog, { settle: 900 });
});

// ── Users, roles & sign-in (issue #79) ───────────────────────────────────────
// Deliberately last. The `users` module is opt-in and switching it on raises the sign-in gate
// in front of the whole app, so anything captured after this point would have to sign in first.
// Every account here is invented (public-repo hygiene) and `example.com` is the only domain.
try {
  await page.keyboard.press('Escape').catch(() => {});
  await page.goto(`${BASE}modules`, { waitUntil: 'domcontentloaded' });
  // Each module's control is a Foundry Select of On/Off, not a switch — it has to be opened
  // and the option chosen, or the click merely expands the listbox.
  const usersToggle = page.getByTestId('module-toggle-users');
  await usersToggle.waitFor({ state: 'visible', timeout: 10000 });
  await chooseOption(usersToggle, 'On');
  // Enabling is confirmed against a live "can anyone still sign in?" check, so the confirm
  // button only becomes clickable once that read resolves.
  const confirmEnable = page.getByTestId('confirm-users-enable');
  await confirmEnable.waitFor({ state: 'visible', timeout: 8000 });
  await confirmEnable.click({ timeout: 8000 });

  // The gate goes up immediately; the built-in Admin account has no password, so one click in.
  const adminTile = page.getByRole('button', { name: /Admin/ }).first();
  await adminTile.waitFor({ state: 'visible', timeout: 10000 });
  await adminTile.click();

  await page.goto(`${BASE}users`, { waitUntil: 'domcontentloaded' });
  await dismissFirstRun(3000);
  await page.getByRole('button', { name: 'Add user' }).waitFor({ state: 'visible', timeout: 12000 });

  /** Create one synthetic account with a role assigned. */
  async function addUser(username, displayName, email, role) {
    await page.getByRole('button', { name: 'Add user' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add user' });
    await dialog.getByLabel('Username').fill(username);
    await dialog.getByLabel('Display name').fill(displayName);
    await dialog.getByLabel('Email (optional)').fill(email);
    await chooseOption(dialog.getByRole('combobox', { name: 'Role' }), role, { exact: false });
    await dialog.getByRole('button', { name: 'Save' }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 8000 });
    await page.getByText(displayName).first().waitFor({ state: 'visible', timeout: 8000 });
  }

  await addUser('sam', 'Sam Okonkwo', 'sam@example.com', 'Manager');
  await addUser('priya', 'Priya Nair', 'priya@example.com', 'Stocker');
  await addUser('jo', 'Jo Brennan', 'jo@example.com', 'Viewer');

  // Give one account a password so both states appear side by side — the wiki is explicit that
  // an account may legitimately have none, and a list where every row says so shows only half of
  // it. The value is throwaway demo data for a fresh browser profile, not a credential.
  const samRow = page.locator('li', { hasText: 'Sam Okonkwo' }).first();
  await samRow.getByRole('button', { name: 'Password' }).click();
  const pwDialog = page.getByRole('dialog').first();
  await pwDialog.waitFor({ state: 'visible', timeout: 8000 });
  await pwDialog.getByLabel('New password', { exact: true }).fill('demo-passphrase-1');
  await pwDialog.getByLabel('Confirm password', { exact: true }).fill('demo-passphrase-1');
  await pwDialog.getByRole('button', { name: 'Save password' }).click();
  await pwDialog.waitFor({ state: 'hidden', timeout: 8000 });

  await shot('users-screen', page.locator('#main-content'), {
    settle: 600,
    expect: ['Sam Okonkwo', 'Priya Nair', 'Jo Brennan'],
  });

  // The role editor for Stocker — a partly-ticked role shows the grid far better than an
  // all-or-nothing one. Scoped to the row naming Stocker rather than a positional index, so
  // adding or reordering a built-in role fails the capture loudly instead of quietly shooting
  // some other role's grid while the page around it still says "Stocker".
  // `role="dialog"` sits on the full-screen Modal wrapper, so the shot targets the panel inside
  // it (the sibling after the overlay) to get a cropped image.
  // Both lists are `<li>`s and an account row shows its role name too ("priya · Stocker"), so
  // the row is pinned by *also* holding an "Edit role" button — which only a role row does.
  const stockerRow = page
    .locator('li')
    .filter({ hasText: 'Stocker' })
    .filter({ has: page.getByRole('button', { name: 'Edit role' }) });
  await stockerRow.getByRole('button', { name: 'Edit role' }).click();
  const roleDialog = page.getByRole('dialog').first();
  await roleDialog.waitFor({ state: 'visible', timeout: 8000 });
  // The name field holds the role that the grid belongs to: the dialog is empty until it is read.
  await page.waitForFunction(
    (field) => field.value === 'Stocker',
    await roleDialog.getByRole('textbox').first().elementHandle(),
    { timeout: 8000 },
  );
  await shot('users-role-editor', roleDialog.locator('> div').nth(1), { settle: 900 });
  await page.keyboard.press('Escape').catch(() => {});

  // Sign out to capture the gate itself, now that there are several accounts to show.
  await page.getByRole('button', { name: 'Navigation menu' }).click();
  const signOut = page.getByTestId('app-nav-sign-out');
  await signOut.waitFor({ state: 'visible', timeout: 8000 });
  await signOut.click();
  await page
    .getByRole('heading', { name: /Who’s using itemGubbins/ })
    .waitFor({ state: 'visible', timeout: 10000 });
  await shot('sign-in', page.locator('#main-content'), { settle: 700, expect: ['Sam Okonkwo'] });

  // Leave the profile as the run found it: the gate would otherwise front every later shot
  // if a capture step is ever appended below this one.
  await page.getByRole('button', { name: /Can’t sign in/ }).click();
  await page.getByTestId('sign-in-turn-off-users').click();
  // The gate comes down in place, leaving the router on whichever route it was on (`/users`,
  // which is now module-guarded) — so navigate rather than waiting for a screen to appear.
  await gotoInventory();
} catch (err) {
  failed += 1;
  console.warn(`  ✗ users screenshots — ${err instanceof Error ? err.message : String(err)}`);
}

console.log(`\nDone: ${captured} captured, ${failed} failed. → ${OUT}`);

// Every image is on disk by this point, and the exit code reflects the captures.
await closeBrowser();
process.exit(failed > 0 ? 1 : 0);
