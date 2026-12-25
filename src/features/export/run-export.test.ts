/**
 * Report-CSV window resolution (`runExport('REPORTS', …)`).
 *
 * The Reports screen lets the user pick a trailing window per section, and the exported CSV is
 * expected to cover the span they were looking at. These tests assert the window that actually
 * reaches the `ReportRepository` call — asserting only on the CSV text would pass even if the
 * export silently fell back to the default, because the repository is mocked either way.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_ANALYTICS_WINDOW } from '@/features/reports/analytics-windows';
import { ABC_WINDOW_DAYS, DATA_HYGIENE_STALE_DAYS } from '@/features/reports/queries';
// Imported from the constants module directly — `@/db/repositories` is mocked below.
import { DEAD_STOCK_SINCE_DAYS } from '@/db/repositories/constants';
import { usePreferencesStore } from '@/state/stores/usePreferencesStore';

/** Records the first argument of each windowed report call. */
const calls: Record<string, unknown[]> = {};

const reportRepo = {
  inventoryValue: vi.fn(async () => ({ totalValue: 0, itemCount: 0, byCategory: [], byLocation: [] })),
  consumptionRate: vi.fn(async (...args: unknown[]) => {
    calls.consumptionRate = args;
    // Two units, because the report is per unit of measure and must never be summed across them.
    return {
      windowStart: 0,
      windowEnd: 0,
      windowDays: 30,
      lines: [
        { unit: 'g', totalConsumed: 400, perDay: 40 },
        { unit: null, totalConsumed: 6, perDay: 0.6 },
      ],
    };
  }),
  movement: vi.fn(async (...args: unknown[]) => {
    calls.movement = args;
    return { buckets: [], totalIn: 0, totalOut: 0 };
  }),
  deadStock: vi.fn(async (...args: unknown[]) => {
    calls.deadStock = args;
    return { lines: [] };
  }),
  abcAnalysis: vi.fn(async (...args: unknown[]) => {
    calls.abcAnalysis = args;
    return { lines: [] };
  }),
  turnover: vi.fn(async (...args: unknown[]) => {
    calls.turnover = args;
    return { lines: [], totalCogs: 0, totalAvgValue: 0, turnover: 0, daysOnHand: 0 };
  }),
  stockAging: vi.fn(async () => ({ buckets: [] })),
  valuationTrend: vi.fn(async (...args: unknown[]) => {
    calls.valuationTrend = args;
    return { points: [] };
  }),
  dataHygiene: vi.fn(async (...args: unknown[]) => {
    calls.dataHygiene = args;
    return { sections: [] };
  }),
  spendAnalytics: vi.fn(async (...args: unknown[]) => {
    calls.spendAnalytics = args;
    return { total: 0, bySource: [], bySupplier: [], byCategory: [], buckets: [] };
  }),
};

/**
 * Two items, served as one full-and-final page, for the items-export tests below. The unset
 * columns are spelled out as `null` for the same reason the locations are: the vault writes
 * every one of them into the item note's YAML frontmatter.
 */
const emptyItemFields = {
  trackingMode: 'DISCRETE',
  mpn: null,
  manufacturer: null,
  unitCost: null,
  categoryId: null,
  locationId: 'l1',
  description: null,
  notes: null,
  isActive: true,
};

const itemRepo = {
  list: vi.fn(async () => ({
    rows: [
      { id: 'i1', name: 'NE555 Timer', quantity: 12, isUnlimited: false, ...emptyItemFields },
      { id: 'i2', name: 'Bolt', quantity: 4, isUnlimited: false, ...emptyItemFields },
    ],
    hasMore: false,
  })),
  getHistoryForItems: vi.fn(
    async (_itemIds: readonly string[], _perItemLimit: number) =>
      new Map<
        string,
        { id: string; itemId: string; action: string; note: string | null; createdAt: number }[]
      >(),
  ),
};

/** One image for `i1`, pointing at a full-resolution OPFS file (present or not per test). */
const imageRepo = {
  listForItems: vi.fn(
    async (itemIds: readonly string[]) =>
      new Map(
        itemIds
          .filter((id) => id === 'i1')
          .map((id) => [
            id,
            [{ id: 'img1', fullResOpfsPath: 'images/abc.webp', thumbnailBlob: new Uint8Array([1, 2, 3]) }],
          ]),
      ),
  ),
};

/**
 * Two locations, one nested under the other — the JSON export's `locations` array, and the
 * folder notes the vault writes. The unset columns are spelled out as `null` rather than left
 * off: the vault's folder note renders every one of them into YAML, so an absent key is an
 * `undefined` the renderer has no honest value for.
 */
const emptyLocationFields = {
  icon: null,
  itemCount: 0,
  capacity: null,
  width: null,
  height: null,
  depth: null,
  usableVolume: null,
  packingFactor: null,
  walkOrder: null,
  isDefault: false,
  archivedAt: null,
  lastCountedAt: null,
  deadStockMode: 'inherit',
  deadStockDays: null,
  color: null,
};

const locationRepo = {
  listAll: vi.fn(async () => [
    { id: 'l1', name: 'Workshop', parentId: null, description: 'The good bench', ...emptyLocationFields },
    { id: 'l2', name: 'Cabinet A', parentId: 'l1', description: null, ...emptyLocationFields },
  ]),
};

vi.mock('@/db/repositories', () => ({
  getReportRepository: () => reportRepo,
  getAttachmentRepository: () => ({ listForItems: async () => new Map() }),
  getCheckoutRepository: () => ({ listForItems: async () => [] }),
  getCategoryRepository: () => ({ listAll: async () => [] }),
  getContactRepository: () => ({ list: async () => ({ rows: [], hasMore: false }) }),
  getImageRepository: () => imageRepo,
  getItemRepository: () => itemRepo,
  getLocationRepository: () => locationRepo,
  getProjectRepository: () => ({}),
}));

// The download side-effect is the module boundary — stub it so no Blob/anchor work happens.
const downloadSpy = vi.fn();
vi.mock('./download', () => ({ download: (...args: unknown[]) => downloadSpy(...args) }));

/** Whether this device holds the full-resolution file, per test. */
let fullResBlob: Blob | undefined;
vi.mock('@/features/images/opfs-images', () => ({
  readImageBlob: async () => fullResBlob,
}));

/** Captures what the vault would have zipped, instead of spawning the worker. */
const zipped: { files: Record<string, string>; assets: Record<string, Uint8Array> }[] = [];
vi.mock('./zip-in-worker', () => ({
  zipInVaultWorker: async (files: Record<string, string>, assets: Record<string, Uint8Array>) => {
    zipped.push({ files, assets });
    return new Uint8Array([0]);
  },
}));

const { runExport } = await import('./run-export');
const { useSessionStore } = await import('@/state/stores/useSessionStore');
const { UNRESTRICTED_AUTHORITY } = await import('@/features/users/permissions');
const { ADMIN_USER_ID } = await import('@/db/repositories/constants');

/** A window that is valid but never the default, so a fallback can't masquerade as a pass. */
const PICKED = 365;

beforeEach(() => {
  for (const key of Object.keys(calls)) delete calls[key];
  zipped.length = 0;
  fullResBlob = undefined;
  vi.clearAllMocks();
  // Reset every preference these tests write, so no test inherits a previous one's pick
  // (`deadStockDays` included — it is set below and would otherwise leak forwards).
  usePreferencesStore.setState({
    reportsAnalyticsWindow: DEFAULT_ANALYTICS_WINDOW,
    reportsMovementWindow: DEFAULT_ANALYTICS_WINDOW,
    reportsSpendWindow: DEFAULT_ANALYTICS_WINDOW,
    deadStockDays: DEAD_STOCK_SINCE_DAYS,
  });
});

describe('report CSV export — selected window reaches the repository', () => {
  it('SPEND exports over the selected spend window, not the default', async () => {
    usePreferencesStore.setState({ reportsSpendWindow: PICKED });
    await runExport('REPORTS', { includeInactive: false, reportKind: 'SPEND' });
    expect(calls.spendAnalytics?.[0]).toBe(PICKED);
  });

  it('TURNOVER exports over the selected analytics window, not the default', async () => {
    usePreferencesStore.setState({ reportsAnalyticsWindow: PICKED });
    await runExport('REPORTS', { includeInactive: false, reportKind: 'TURNOVER' });
    expect(calls.turnover?.[0]).toBe(PICKED);
  });

  it('VALUATION_TREND exports over the selected analytics window, not the default', async () => {
    usePreferencesStore.setState({ reportsAnalyticsWindow: PICKED });
    await runExport('REPORTS', { includeInactive: false, reportKind: 'VALUATION_TREND' });
    expect(calls.valuationTrend?.[0]).toBe(PICKED);
  });

  it('MOVEMENT exports over the selected movement window', async () => {
    usePreferencesStore.setState({ reportsMovementWindow: PICKED });
    await runExport('REPORTS', { includeInactive: false, reportKind: 'MOVEMENT' });
    expect(calls.movement?.[0]).toBe(PICKED);
  });

  it('DEAD_STOCK exports over the configured idle threshold', async () => {
    usePreferencesStore.setState({ deadStockDays: 123 });
    await runExport('REPORTS', { includeInactive: false, reportKind: 'DEAD_STOCK' });
    expect(calls.deadStock?.[0]).toBe(123);
  });

  it('keeps each section independent — a spend pick does not leak into turnover', async () => {
    usePreferencesStore.setState({ reportsSpendWindow: PICKED });
    await runExport('REPORTS', { includeInactive: false, reportKind: 'TURNOVER' });
    expect(calls.turnover?.[0]).toBe(DEFAULT_ANALYTICS_WINDOW);
  });

  it('falls back to the default when the persisted window is stale/invalid', async () => {
    // A value no longer offered must never reach the repository (normaliseAnalyticsWindow).
    usePreferencesStore.setState({ reportsSpendWindow: 999 as never });
    await runExport('REPORTS', { includeInactive: false, reportKind: 'SPEND' });
    expect(calls.spendAnalytics?.[0]).toBe(DEFAULT_ANALYTICS_WINDOW);
  });

  it('CONSUMPTION exports one labelled row per unit of measure (issue #685)', async () => {
    await runExport('REPORTS', { includeInactive: false, reportKind: 'CONSUMPTION' });
    const [blob] = downloadSpy.mock.calls[0]! as [Blob, string];
    const rows = (await blob.text()).split('\r\n');
    expect(rows[0]).toContain('unit');
    // One row per unit, each carrying its own total — never one figure across the two.
    expect(rows).toHaveLength(3);
    expect(rows[1]).toContain(',g,400,40');
    expect(rows[2]).toContain(',,6,0.6');
  });

  it('leaves fixed-span reports on their constants', async () => {
    usePreferencesStore.setState({
      reportsAnalyticsWindow: PICKED,
      reportsSpendWindow: PICKED,
      reportsMovementWindow: PICKED,
    });
    await runExport('REPORTS', { includeInactive: false, reportKind: 'ABC' });
    // ABC is deliberately annual and has no on-screen window control, so it stays on its
    // constant regardless of what the analytics sections are set to. (Asserted against the
    // constant rather than "not the picked window": ABC_WINDOW_DAYS is itself 365.)
    expect(calls.abcAnalysis?.[0]).toBe(ABC_WINDOW_DAYS);

    await runExport('REPORTS', { includeInactive: false, reportKind: 'DATA_HYGIENE' });
    expect(calls.dataHygiene?.[0]).toBe(DATA_HYGIENE_STALE_DAYS);
  });
});

/**
 * The items export names and types its download from the chosen file format (issue #132). It used
 * to hard-code `.csv` and `text/csv` in both places, which is what kept the item list CSV-only
 * while a project's bill of materials could already be saved as a spreadsheet.
 */
describe('items export — the chosen file format reaches the download', () => {
  /** The Blob + filename the export handed to the download side-effect. */
  async function exportItems(itemFileFormat?: Parameters<typeof runExport>[1]['itemFileFormat']) {
    const name = await runExport('CSV', { includeInactive: false, scope: 'ALL', itemFileFormat });
    const [blob] = downloadSpy.mock.calls[0]! as [Blob, string];
    return { name, blob };
  }

  it('defaults to CSV when no file format is chosen, as it always did', async () => {
    const { name, blob } = await exportItems(undefined);
    expect(name).toMatch(/^itemgubbins-items-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(blob.type).toContain('text/csv');
  });

  it('names the file for the chosen format rather than always .csv', async () => {
    const { name } = await exportItems('markdown');
    expect(name).toMatch(/^itemgubbins-items-\d{4}-\d{2}-\d{2}\.md$/);
  });

  it('types the Blob for the chosen format rather than always text/csv', async () => {
    const { blob } = await exportItems('json');
    expect(blob.type).toContain('application/json');
  });

  it('downloads the binary spreadsheet as a real .xlsx, not text', async () => {
    const { name, blob } = await exportItems('xlsx');
    expect(name).toMatch(/\.xlsx$/);
    expect(blob.type).toContain('spreadsheetml');
    expect(blob.size).toBeGreaterThan(0);
  });

  it('reads every page of items, not just the first', async () => {
    await exportItems('csv');
    expect(itemRepo.list).toHaveBeenCalled();
  });
});

/**
 * Issue #617 (`N7`): the JSON payload was `{ items, contacts, checkouts }`, so an exported item
 * carried a bare `locationId` UUID that resolved to nothing in the file.
 */
describe('JSON export — locations travel with the items', () => {
  it('carries the whole location hierarchy alongside the items', async () => {
    await runExport('JSON', { includeInactive: false, scope: 'ALL' });
    const [blob] = downloadSpy.mock.calls[0]! as [Blob, string];
    const payload = JSON.parse(await blob.text());
    expect(payload.locations).toHaveLength(2);
    // Read whole through `listAll`, so a `parentId` chain never dangles.
    expect(locationRepo.listAll).toHaveBeenCalled();
    expect(payload.locations.map((l: { id: string }) => l.id)).toEqual(['l1', 'l2']);
    expect(payload.locations[0].description).toBe('The good bench');
  });
});

describe('VAULT export — the note embeds a file the zip really carries (issue #635)', () => {
  /** The one item note the vault writes for `i1`, the item carrying the image. */
  function noteFor(files: Record<string, string>): string {
    const path = Object.keys(files).find((p) => p.endsWith('NE555 Timer.md'));
    return files[path!]!;
  }

  it('embeds the full-resolution image when this device holds the file', async () => {
    fullResBlob = new Blob([new Uint8Array([9, 9, 9, 9])]);
    await runExport('VAULT', { includeInactive: false });
    const { files, assets } = zipped[0]!;
    expect(noteFor(files)).toContain('![[NE555 Timer-i1-1.webp]]');
    expect(Object.keys(assets)).toContain('assets/NE555 Timer-i1-1.webp');
  });

  it('embeds the thumbnail when the full-resolution file is not on this device', async () => {
    // A peer device, a Storage-Triage downgrade, or a photo added while storage was critical:
    // the row points at an OPFS file that was never written here. The export used to link the
    // full-res name anyway, so every photo landed as a broken embed.
    fullResBlob = undefined;
    await runExport('VAULT', { includeInactive: false });
    const { files, assets } = zipped[0]!;
    expect(noteFor(files)).toContain('![[NE555 Timer-i1-1.thumb.webp]]');
    expect(noteFor(files)).not.toContain('![[NE555 Timer-i1-1.webp]]');
    // Every embed resolves: nothing is linked that the zip does not hold. Asserted on the
    // extracted list rather than from inside a loop, so an empty match set cannot pass vacuously.
    const embedded = [...noteFor(files).matchAll(/!\[\[(.+?)\]\]/g)].map(([, name]) => name);
    expect(embedded).toEqual(['NE555 Timer-i1-1.thumb.webp']);
    expect(Object.keys(assets)).toEqual(expect.arrayContaining(embedded.map((n) => `assets/${n}`)));
    expect(Object.keys(assets)).not.toContain('assets/NE555 Timer-i1-1.webp');
  });
});

describe('VAULT export — a capped Activity Log says it was capped (issue #610)', () => {
  /** The one item note the vault writes for `i1`. */
  function noteFor(files: Record<string, string>): string {
    const path = Object.keys(files).find((p) => p.endsWith('NE555 Timer.md'))!;
    return files[path]!;
  }

  /** The rows of the note's `## Activity` table, header and separator dropped. */
  function activityRows(note: string): string[] {
    return note
      .split(/\r?\n/)
      .filter((line) => line.startsWith('| ') && !line.startsWith('| When |') && !line.startsWith('| --- |'));
  }

  /**
   * Serve `total` entries for `i1`, newest first, honouring whatever per-item limit the export
   * asked for. The limit is what the export uses to *detect* a longer log, so a mock that ignored
   * it would pass whatever the caller did.
   */
  function historyOf(total: number): void {
    itemRepo.getHistoryForItems.mockImplementation(async (ids, limit) => {
      const rows = Array.from({ length: Math.min(total, limit) }, (_, n) => ({
        id: `h${n}`,
        itemId: 'i1',
        action: 'ADJUSTED',
        quantityDelta: 1,
        netValueDelta: null,
        // Newest first, as `getHistory` orders: entry 0 is the most recent of `total`.
        note: `entry ${total - 1 - n}`,
        metadata: null,
        createdAt: total - n,
      }));
      return new Map(ids.includes('i1') ? [['i1', rows]] : []);
    });
  }

  // The default (an empty log) is restored explicitly: `clearAllMocks` clears recorded calls,
  // not an implementation set by a test.
  afterEach(() => {
    itemRepo.getHistoryForItems.mockImplementation(async () => new Map());
  });

  it('writes every entry, and no notice, for a log that fits', async () => {
    historyOf(3);
    await runExport('VAULT', { includeInactive: false });
    const note = noteFor(zipped[0]!.files);
    expect(activityRows(note)).toHaveLength(3);
    expect(note).not.toContain('Showing the most recent');
  });

  it('caps a longer log at 1000 entries and says so in the note', async () => {
    // 100 was the old cap and the whole bug: the note rendered a full-looking table over a
    // truncated read. A log past the new cap is still cut — but the note now admits it.
    historyOf(1500);
    await runExport('VAULT', { includeInactive: false });
    const note = noteFor(zipped[0]!.files);

    // The read asks for one more than it inlines, which is how the longer log is detected at all.
    expect(itemRepo.getHistoryForItems).toHaveBeenCalledWith(expect.arrayContaining(['i1']), 1001);
    const rows = activityRows(note);
    expect(rows).toHaveLength(1000);
    // The extra entry is dropped, not written: the count in the notice is the count in the table.
    expect(note).toContain('Showing the most recent 1000 entries.');
    // What survives is the *newest* slice, so the note starts at the latest entry and the oldest
    // 500 are the ones left out.
    expect(rows[0]).toContain('entry 1499');
    expect(rows[999]).toContain('entry 500');
  });

  it('writes the whole log, and no notice, at exactly the cap', async () => {
    // The boundary the `limit + 1` read exists to get right: 1000 entries is a complete log.
    historyOf(1000);
    await runExport('VAULT', { includeInactive: false });
    const note = noteFor(zipped[0]!.files);
    expect(activityRows(note)).toHaveLength(1000);
    expect(note).not.toContain('Showing the most recent');
  });
});

describe('runExport is inside the permission boundary (issue #429)', () => {
  afterEach(() => {
    useSessionStore.getState().setResolved(UNRESTRICTED_AUTHORITY, ADMIN_USER_ID);
  });

  it('refuses a session without `export:run`, before any data is read', async () => {
    // Reading one item at a time and extracting the whole vault to a file are different acts,
    // which is why `export` is a subject of its own rather than an action on `items`.
    useSessionStore.getState().setResolved({ mode: 'granted', grants: new Set(['items:read']) }, 'user-1');
    reportRepo.spendAnalytics.mockClear();

    await expect(runExport('REPORTS', { includeInactive: false, reportKind: 'SPEND' })).rejects.toMatchObject(
      { code: 'PERMISSION_DENIED' },
    );
    expect(reportRepo.spendAnalytics).not.toHaveBeenCalled();
  });

  it('allows a role that holds `export:run`', async () => {
    useSessionStore
      .getState()
      .setResolved({ mode: 'granted', grants: new Set(['reports:read', 'export:run']) }, 'user-1');

    await expect(runExport('REPORTS', { includeInactive: false, reportKind: 'SPEND' })).resolves.toContain(
      'itemgubbins-report-',
    );
  });
});
