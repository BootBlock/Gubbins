import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { BARCODE_MATCH_LIMIT, type Item } from '@/db/repositories';

/**
 * Behaviour tests for the {@link ScannerOverlay} Discrete result card's quick actions (the
 * scan→act loop). The scanner's pure seams — payload parsing, the state machine, the batch
 * runner — are covered by `scanner.test.ts`; this pins the *card's* contract: which controls
 * a scanned item offers per tracking mode, and that each routes through the right hook.
 *
 * Per the component-test conventions every hook the overlay touches is mocked (a new hook →
 * extend the mock), the camera/decoder is neutered (`useScanner`) and a scan is driven through
 * the always-available manual-entry seam rather than a faked camera frame. Fixtures are synthetic.
 */

const UUID = '00000000-0000-4000-8000-0000000000ab';

const adjustMutate = vi.fn();
const moveMutateAsync = vi.fn().mockResolvedValue(undefined);
const checkoutMutateAsync = vi.fn().mockResolvedValue(undefined);

// getById drives what the scanned code resolves to; each test sets `scanResult` first.
let scanResult: Item | null = null;
// What a typed/scanned short code resolves to (issue #338) — empty, one item, or ambiguous.
let shortCodeMatches: Item[] = [];
// What an item's stored Barcode field resolves to, and every value the overlay looked up —
// the scanner resolves *any* symbology it captured, not only a valid GTIN (issue #506). More
// than one match is the shared-barcode case the picker exists for (issue #513).
let barcodeMatches: Item[] = [];
const barcodeQueries: string[] = [];
// Every id the overlay asked the repository for. The count is the point: the double-scan guard
// has to sit in *front* of the read, or a label resting in the viewfinder costs one round-trip
// per animation frame (issue #512).
const idQueries: string[] = [];

// The camera/decoder is neutered, but the props the overlay hands the hook are kept so a test can
// play the part of the decode loop — specifically reporting the engine it resolved (issue #678).
const scannerProps = vi.hoisted(() => ({ current: null as { onEngine?: (e: string) => void } | null }));
vi.mock('../useScanner', () => ({
  useScanner: (props: { onEngine?: (e: string) => void }) => {
    scannerProps.current = props;
  },
}));
// The non-visual §6.5 feedback is a browser API surface, but *which* of its two tones fires is
// the whole user-facing point of issue #512 — a rejected re-scan used to sound exactly like a
// code that failed to read — so the stub records the calls rather than swallowing them.
const feedbackCalls = vi.hoisted(() => ({ confirm: 0, repeat: 0 }));
vi.mock('../feedback', () => ({
  ScanFeedback: class {
    prime() {}
    confirm() {
      feedbackCalls.confirm += 1;
    }
    repeat() {
      feedbackCalls.repeat += 1;
    }
    dispose() {}
  },
}));
vi.mock('@/features/contacts/components/CheckoutDialog', () => ({ CheckoutDialog: () => null }));
vi.mock('@/features/contacts/contacts', () => ({
  useCheckoutItem: () => ({ mutateAsync: checkoutMutateAsync, isPending: false }),
}));
vi.mock('@/features/inventory/mutations', () => ({
  useMoveItem: () => ({ mutateAsync: moveMutateAsync, isPending: false }),
  useAdjustQuantity: () => ({ mutate: adjustMutate }),
}));
vi.mock('@/features/inventory/queries', () => ({
  // The card falls back to the scan snapshot until this resolves; leaving it empty keeps the
  // test driving the snapshot from `getById` (below) without a QueryClient.
  useItem: () => ({ data: undefined }),
  useLocations: () => ({
    data: {
      rows: [
        { id: 'loc-2', name: 'Shelf B' },
        // A real-shaped id, so the location arm of the short-code lookup can be exercised.
        { id: '0000000c-0000-4000-8000-00000000000c', name: 'Bin 7' },
      ],
    },
  }),
}));
vi.mock('@/lib/useFormatters', () => ({
  useFormatters: () => ({ quantity: (n: number) => String(n) }),
}));
vi.mock('@/db/repositories', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/db/repositories')>()),
  getItemRepository: () => ({
    getById: (id: string) => {
      idQueries.push(id);
      return Promise.resolve(scanResult);
    },
    findByBarcode: (value: string) => {
      barcodeQueries.push(value);
      return Promise.resolve(barcodeMatches);
    },
    findByShortCode: () => Promise.resolve(shortCodeMatches),
  }),
}));

// Stub the product-lookup panel: its own network/consent path is unit-tested in the scraping
// feature. Here it just surfaces a button that resolves a fixed product, so the overlay's *wiring*
// (issue #59) — showing the found product and carrying it into the Add-item hand-off — is pinned
// without a real bridge/toast provider tree.
vi.mock('@/features/scraping', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/scraping')>()),
  ProductLookupPanel: ({
    barcode,
    onResult,
  }: {
    barcode: string;
    onResult: (p: {
      gtin: string;
      name: string;
      brand: string | null;
      description: string | null;
      quantity: string | null;
    }) => void;
  }) => (
    <button
      data-testid="stub-product-lookup"
      onClick={() =>
        onResult({
          gtin: barcode,
          name: 'Vitamin C tablets',
          brand: 'Acme',
          description: null,
          quantity: null,
        })
      }
    >
      look up
    </button>
  ),
}));

import { openModalCount } from '@/components/foundry/modal-stack';
import { ScannerOverlay } from './ScannerOverlay';

// A valid EAN-13 (check digit correct) so it parses as a GTIN rather than a raw code.
const EAN13 = '4006381333931';

const baseItem: Item = {
  id: 'item-1',
  name: 'NE555 timer',
  description: null,
  notes: null,
  locationId: 'loc-1',
  categoryId: null,
  trackingMode: 'DISCRETE',
  quantity: 10,
  isUnlimited: false,
  serialNo: null,
  mpn: 'NE555P',
  manufacturer: null,
  unitCost: null,
  expiryDate: null,
  batchNumber: null,
  lotNumber: null,
  condition: null,
  parentId: null,
  reorderPoint: null,
  reorderGaugePercent: null,
  reorderQty: null,
  acquiredAt: null,
  warrantyExpiresAt: null,
  purchasePrice: null,
  depreciationMonths: null,
  isActive: true,
  createdAt: 0,
  updatedAt: 0,
  gauge: null,
  operationalMetadata: null,
};

/** Render the overlay, scan one item via the manual-entry seam, and await its result card. */
async function scan(item: Item, props: Partial<React.ComponentProps<typeof ScannerOverlay>> = {}) {
  scanResult = item;
  render(<ScannerOverlay open onClose={vi.fn()} {...props} />);
  fireEvent.change(screen.getByTestId('scanner-manual-input'), { target: { value: UUID } });
  fireEvent.click(screen.getByTestId('scanner-manual-submit'));
  await screen.findByTestId('scanner-discrete-result');
}

beforeEach(() => {
  scanResult = null;
  shortCodeMatches = [];
  barcodeMatches = [];
  barcodeQueries.length = 0;
  idQueries.length = 0;
  feedbackCalls.confirm = 0;
  feedbackCalls.repeat = 0;
  adjustMutate.mockReset();
  moveMutateAsync.mockReset().mockResolvedValue(undefined);
  checkoutMutateAsync.mockReset().mockResolvedValue(undefined);
});
afterEach(cleanup);

describe('ScannerOverlay — what the decoding engine tells the user', () => {
  /** Report an engine the way the decode loop does, from outside React's own event handling. */
  const reportEngine = async (engine: string) => {
    await act(async () => scannerProps.current?.onEngine?.(engine));
  };

  it('says nothing about the engine while a real one is decoding', async () => {
    render(<ScannerOverlay open onClose={vi.fn()} />);
    await reportEngine('native');
    expect(screen.queryByTestId('scanner-engine-none')).toBeNull();
    expect(screen.queryByTestId('scanner-engine-failed')).toBeNull();
  });

  it('steers to manual entry — and says the engine stopped — when it dies mid-scan (issue #678)', async () => {
    render(<ScannerOverlay open onClose={vi.fn()} />);
    await reportEngine('wasm');
    expect(screen.getByTestId('scanner-engine-wasm')).toBeInTheDocument();

    await reportEngine('failed');

    // Distinct from the `none` copy on purpose: this browser *does* support live scanning, so
    // "isn't supported here" would send the user away from the reload that fixes it.
    const message = screen.getByTestId('scanner-engine-failed');
    expect(message).toHaveTextContent(/stopped working/i);
    expect(message).toHaveTextContent(/reload/i);
    expect(screen.queryByTestId('scanner-engine-wasm')).toBeNull();
    // …and it is announced, not just drawn: it appears long after the surface mounted, so it sits
    // inside the always-mounted live region rather than being inserted as one.
    expect(screen.getByTestId('scanner-notice')).toContainElement(message);
  });
});

describe('ScannerOverlay — "What can I scan?" explainer', () => {
  it('opens the explainer from the header help button and describes both code kinds', async () => {
    render(<ScannerOverlay open onClose={vi.fn()} />);
    // Closed by default — no explainer copy on screen.
    expect(screen.queryByRole('dialog', { name: 'What can I scan?' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'What can I scan?' }));

    const dialog = await screen.findByRole('dialog', { name: 'What can I scan?' });
    // Every accepted code kind and the on-device boundary are spelled out.
    expect(dialog).toHaveTextContent('itemGubbins labels');
    expect(dialog).toHaveTextContent('Short codes');
    expect(dialog).toHaveTextContent('Product barcodes');
    // …including the codes that are only a barcode because an item records them (issue #506).
    expect(dialog).toHaveTextContent('Other barcodes');
    expect(dialog).toHaveTextContent(/Looking a product up online is optional/i);

    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'What can I scan?' })).toBeNull());
  });
});

describe('ScannerOverlay — leaving it (issue #590)', () => {
  const escape = () => fireEvent.keyDown(document, { key: 'Escape' });

  it('closes on Escape, the affordance a full-screen overlay had no way to offer', () => {
    const onClose = vi.fn();
    render(<ScannerOverlay open onClose={onClose} />);

    escape();

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('leaves Escape to a dialog opened over it, and takes it back afterwards', async () => {
    const onClose = vi.fn();
    render(<ScannerOverlay open onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'What can I scan?' }));
    await screen.findByRole('dialog', { name: 'What can I scan?' });

    escape();

    // The explainer went, the scanner stayed: one Escape is one dismissal, topmost first.
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'What can I scan?' })).toBeNull());
    expect(onClose).not.toHaveBeenCalled();

    escape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('gives the page its scroll back once the overlay and its dialogs have gone', async () => {
    const { unmount } = render(<ScannerOverlay open onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'What can I scan?' }));
    await screen.findByRole('dialog', { name: 'What can I scan?' });
    expect(document.body.style.overflow).toBe('hidden');

    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'What can I scan?' })).toBeNull());
    expect(document.body.style.overflow).toBe('hidden');

    unmount();

    // The lock is shared and released only when the last surface on the modal stack goes, so the
    // explainer closing must not free it while the scanner is still up — and the scanner closing
    // must not strand `overflow: hidden` on the whole app.
    expect(document.body.style.overflow).toBe('');
  });
});

describe('ScannerOverlay — it is a dialog, not an anonymous div (issue #540)', () => {
  /** The tab stops the overlay offers, in DOM order: the mode toggle first, "Enter" last. */
  const firstStop = () => screen.getByRole('button', { name: /Discrete/ });
  const lastStop = () => screen.getByTestId('scanner-manual-submit');
  const tab = (shiftKey = false) => fireEvent.keyDown(document, { key: 'Tab', shiftKey });

  /**
   * Stand in for the screen the overlay covers: a control that is still in the page's tab
   * order behind it. Nothing the overlay does may ever put focus here — it is invisible under
   * an opaque takeover, so activating it would have consequences the user cannot see.
   */
  const strays: Element[] = [];
  function behindTheOverlay() {
    const button = document.createElement('button');
    button.textContent = 'Inventory control behind the scanner';
    document.body.append(button);
    strays.push(button);
    return button;
  }
  // Torn down here rather than at the end of each test: a failing `expect` throws past a trailing
  // `remove()`, and a stray button or menu left on the body would then break every `getByRole`
  // after it — one red test reading as a dozen.
  afterEach(() => {
    strays.forEach((node) => node.remove());
    strays.length = 0;
  });

  it('announces itself as a modal dialog named by its own visible title', () => {
    render(<ScannerOverlay open onClose={vi.fn()} />);

    const dialog = screen.getByRole('dialog', { name: 'Scanner' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toBe(screen.getByTestId('scanner-overlay'));
  });

  it('parks focus on the overlay, not on the trigger it now covers', () => {
    const trigger = behindTheOverlay();
    trigger.focus();

    render(<ScannerOverlay open onClose={vi.fn()} />);

    // The dialog container itself, so a screen reader reads the dialog rather than whichever
    // control happened to come first — and so the first Tab steps *into* the scanner.
    expect(document.activeElement).toBe(screen.getByTestId('scanner-overlay'));
  });

  it('gives focus back to whatever opened it when it closes', () => {
    const trigger = behindTheOverlay();
    trigger.focus();
    const { unmount } = render(<ScannerOverlay open onClose={vi.fn()} />);
    // Somewhere inside the overlay, as a keyboard user would be by the time they leave it —
    // the control they were on is about to be torn down with the rest of the takeover.
    lastStop().focus();

    unmount();

    expect(document.activeElement).toBe(trigger);
  });

  it('wraps Tab back to the top instead of walking into the page behind it', () => {
    const behind = behindTheOverlay();
    render(<ScannerOverlay open onClose={vi.fn()} />);
    lastStop().focus();

    tab();

    expect(document.activeElement).toBe(firstStop());
    expect(document.activeElement).not.toBe(behind);
  });

  it('wraps Shift+Tab the other way, so backwards is no way out either', () => {
    const behind = behindTheOverlay();
    render(<ScannerOverlay open onClose={vi.fn()} />);
    firstStop().focus();

    tab(true);

    expect(document.activeElement).toBe(lastStop());
    expect(document.activeElement).not.toBe(behind);
  });

  it('holds the keyboard the way an open dialog does, so the global hotkeys stand aside', () => {
    expect(openModalCount()).toBe(0);
    const { unmount } = render(<ScannerOverlay open onClose={vi.fn()} />);

    // `useGlobalHotkeys` returns early while any surface is on the stack, so joining it is what
    // stops `G`-prefixed navigation and the theme toggle acting on the screen the camera covers.
    // The count is the contract between the two; nothing else connects them.
    expect(openModalCount()).toBeGreaterThan(0);

    unmount();
    expect(openModalCount()).toBe(0);
  });

  it('leaves Tab to a menu it opened outside itself (issue #135)', () => {
    render(<ScannerOverlay open onClose={vi.fn()} />);
    // A stand-in for the viewfinder's camera picker, which portals its panel to the body and so
    // sits outside the dialog while still belonging to it. Driving the real `Menu` would not
    // exercise this: it claims Tab itself (`menu.tsx` closes and hands focus back to its
    // trigger), so the trap would see focus already back inside. This pins the branch that keeps
    // the two handlers from fighting if that ordering ever changes.
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.innerHTML = '<button role="menuitem">Front camera</button>';
    document.body.append(menu);
    strays.push(menu);
    const menuItem = menu.querySelector('button')!;
    menuItem.focus();

    tab();

    expect(document.activeElement).toBe(menuItem);
  });

  it('hands the keyboard to a dialog opened over it, then takes it back', async () => {
    behindTheOverlay();
    render(<ScannerOverlay open onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'What can I scan?' }));
    await screen.findByRole('dialog', { name: 'What can I scan?' });

    // The explainer is topmost, so its own trap owns Tab — the overlay must not also act on the
    // press and drag focus out of the dialog the user is actually in.
    lastStop().focus();
    tab();
    // The explainer's own trap took the press: focus is inside it, not dragged back to the
    // scanner behind it.
    expect(screen.getByRole('dialog', { name: 'What can I scan?' })).toContainElement(
      document.activeElement as HTMLElement,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'What can I scan?' })).toBeNull());
    lastStop().focus();
    tab();
    expect(document.activeElement).toBe(firstStop());
  });
});

describe('ScannerOverlay — header layout on a phone (issue #657)', () => {
  /** The header row: the icon, the title, the mode toggle and the two icon buttons. */
  const header = () => screen.getByRole('button', { name: 'Close scanner' }).parentElement!;

  it('wraps the header instead of pushing Close scanner past the right edge', () => {
    render(<ScannerOverlay open onClose={vi.fn()} />);

    // The overlay is `fixed`, so an overflowing header cannot be scrolled back into view — the
    // row has to wrap. happy-dom does no layout, so the contract is pinned on the classes that
    // decide it rather than on measured geometry.
    expect(header()).toHaveClass('flex-wrap');
    // The toggle is the item that drops to a second line below `sm`, so the two icon buttons
    // keep the first line to themselves.
    expect(screen.getByTestId('scanner-mode-toggle')).toHaveClass(
      'order-last',
      'basis-full',
      'sm:order-none',
      'sm:basis-auto',
    );
    // …and the title is what gives, rather than either button being squeezed off the row.
    expect(screen.getByText('Scanner')).toHaveClass('min-w-0', 'flex-1', 'truncate');
  });

  it('keeps both header buttons at full size when the row is under pressure', () => {
    render(<ScannerOverlay open onClose={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Close scanner' })).toHaveClass('shrink-0');
    // Help sits inside a Tooltip, whose wrapper span is the actual flex item.
    expect(screen.getByRole('button', { name: 'What can I scan?' }).parentElement).toHaveClass('shrink-0');
  });
});

/**
 * The printed short code (issue #338) — the fallback identifier a label carries for when its QR
 * or barcode is too damaged to scan. Typing it must reach the item, or the printed line is
 * decoration.
 */
describe('ScannerOverlay — printed short code', () => {
  /** Type a value into the manual-entry seam and submit it. */
  const enter = (value: string) => {
    fireEvent.change(screen.getByTestId('scanner-manual-input'), { target: { value } });
    fireEvent.click(screen.getByTestId('scanner-manual-submit'));
  };

  it('resolves a typed short code to its item', async () => {
    shortCodeMatches = [baseItem];
    render(<ScannerOverlay open onClose={vi.fn()} />);

    enter('A1B2C3D4');

    const card = await screen.findByTestId('scanner-discrete-result');
    expect(card).toHaveTextContent('NE555 timer');
  });

  it('says a short code is ambiguous rather than opening whichever came back first', async () => {
    shortCodeMatches = [baseItem, { ...baseItem, id: 'item-2', name: 'Other' }];
    render(<ScannerOverlay open onClose={vi.fn()} />);

    enter('A1B2C3D4');

    await waitFor(() =>
      expect(screen.getByTestId('scanner-notice')).toHaveTextContent(/More than one item/i),
    );
    expect(screen.queryByTestId('scanner-discrete-result')).toBeNull();
  });

  it('jumps to a location whose label carries that short code', async () => {
    const onLocationScanned = vi.fn();
    render(<ScannerOverlay open onClose={vi.fn()} onLocationScanned={onLocationScanned} />);

    enter('0000000C');

    await waitFor(() =>
      expect(onLocationScanned).toHaveBeenCalledWith('0000000c-0000-4000-8000-00000000000c'),
    );
  });

  it('says nothing carries that code when no record does', async () => {
    render(<ScannerOverlay open onClose={vi.fn()} />);

    enter('DEADBEEF');

    await waitFor(() =>
      expect(screen.getByTestId('scanner-notice')).toHaveTextContent(/Nothing in your inventory/i),
    );
  });
});

/**
 * Any code an item records in its Barcode field resolves — not only a valid GTIN (issue #506).
 * The Add/Edit-item "Scan" button captures every symbology the decoder reads (Code 128, Code 39,
 * ITF, …) verbatim into that field, so a scan of the same physical label has to find the item
 * again; otherwise the app cannot read back what it just wrote.
 */
describe('ScannerOverlay — a stored barcode of any symbology (issue #506)', () => {
  const enter = (value: string) => {
    fireEvent.change(screen.getByTestId('scanner-manual-input'), { target: { value } });
    fireEvent.click(screen.getByTestId('scanner-manual-submit'));
  };

  it('resolves a Code 128 part label to the item that carries it', async () => {
    barcodeMatches = [{ ...baseItem, barcode: 'RS-482-9021' }];
    render(<ScannerOverlay open onClose={vi.fn()} />);

    enter('RS-482-9021');

    expect(await screen.findByTestId('scanner-discrete-result')).toHaveTextContent('NE555 timer');
    // Looked up exactly as scanned — the stored value is verbatim, so the match must be too.
    expect(barcodeQueries).toContain('RS-482-9021');
  });

  it('looks a retail barcode up by its canonical GTIN, as before', async () => {
    barcodeMatches = [{ ...baseItem, barcode: EAN13 }];
    render(<ScannerOverlay open onClose={vi.fn()} />);

    enter(`  ${EAN13}  `);

    expect(await screen.findByTestId('scanner-discrete-result')).toHaveTextContent('NE555 timer');
    expect(barcodeQueries).toContain(EAN13);
  });

  it('prefers a stored barcode over a printed short code when both could match', async () => {
    // Eight hex characters is both a label's short code and a value an item may record.
    barcodeMatches = [baseItem];
    shortCodeMatches = [{ ...baseItem, id: 'item-2', name: 'Short-code item' }];
    render(<ScannerOverlay open onClose={vi.fn()} />);

    enter('A1B2C3D4');

    expect(await screen.findByTestId('scanner-discrete-result')).toHaveTextContent('NE555 timer');
  });

  it('still names a website link rather than calling it an unknown code', async () => {
    render(<ScannerOverlay open onClose={vi.fn()} />);

    enter('https://example.com/promo');

    await waitFor(() => expect(screen.getByTestId('scanner-notice')).toHaveTextContent(/website link/i));
    expect(screen.queryByTestId('scanner-discrete-result')).toBeNull();
  });
});

/**
 * A barcode two items share names a set, not a record (issue #513). Nothing in the app stops the
 * duplicate arising — two variants of one product, a duplicated item that kept its code — and the
 * scanner used to open whichever was created last without a word, so a ± adjustment landed on the
 * wrong record. It now asks, the way an ambiguous short code already did.
 */
describe('ScannerOverlay — a barcode shared by two items (issue #513)', () => {
  const other: Item = { ...baseItem, id: 'item-2', name: 'NE555 timer (sealed)', locationId: 'loc-2' };
  const enter = (value: string) => {
    fireEvent.change(screen.getByTestId('scanner-manual-input'), { target: { value } });
    fireEvent.click(screen.getByTestId('scanner-manual-submit'));
  };

  it('asks which item was meant instead of opening the most recent one', async () => {
    barcodeMatches = [baseItem, other];
    render(<ScannerOverlay open onClose={vi.fn()} />);

    enter(EAN13);

    const picker = await screen.findByTestId('scanner-barcode-choice');
    // Both candidates are offered — neither is presented as *the* match…
    expect(picker).toHaveTextContent('NE555 timer');
    expect(picker).toHaveTextContent('NE555 timer (sealed)');
    // …the scanned code is named, so the user can see what is shared…
    expect(picker).toHaveTextContent(EAN13);
    // …and nothing has been opened for action yet, so no ± lands on a guess.
    expect(screen.queryByTestId('scanner-discrete-result')).toBeNull();
    // The ambiguity is announced, not only drawn — the notice region is this screen's SR channel.
    expect(screen.getByTestId('scanner-notice')).toHaveTextContent(/More than one item/i);
  });

  it('tells two same-named items apart by location and short code', async () => {
    barcodeMatches = [baseItem, other];
    render(<ScannerOverlay open onClose={vi.fn()} />);

    enter(EAN13);

    // `loc-2` is a loaded location ("Shelf B"); `loc-1` is not, so that row says so rather than
    // rendering a bare id. Without this line the two rows would read identically.
    const row = await screen.findByTestId('scanner-barcode-choice-item-2');
    expect(row).toHaveTextContent('Shelf B');
    expect(screen.getByTestId('scanner-barcode-choice-item-1')).toHaveTextContent('No location');
  });

  it('opens the item the user picks, with the actions an unambiguous scan would have given', async () => {
    barcodeMatches = [baseItem, other];
    render(<ScannerOverlay open onClose={vi.fn()} />);

    enter(EAN13);
    fireEvent.click(await screen.findByTestId('scanner-barcode-choice-item-2'));

    const card = await screen.findByTestId('scanner-discrete-result');
    expect(card).toHaveTextContent('NE555 timer (sealed)');
    // The picker is done, not stacked underneath the result.
    expect(screen.queryByTestId('scanner-barcode-choice')).toBeNull();
    // …and the chosen item is the one the ± stepper will move.
    expect(screen.getByTestId('scanner-adjust-quantity')).toBeInTheDocument();
  });

  it('queues the picked item and resumes scanning in Continuous mode', async () => {
    barcodeMatches = [baseItem, other];
    render(<ScannerOverlay open onClose={vi.fn()} />);
    const toggle = screen.getByRole('button', { name: /Continuous/ });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');

    enter(EAN13);
    fireEvent.click(await screen.findByTestId('scanner-barcode-choice-item-2'));

    // Back at the live view — a batch scan must not strand the user on a paused card after every
    // shared code — and no Discrete result card, which is the other thing the pick must not do.
    await waitFor(() => expect(screen.queryByTestId('scanner-barcode-choice')).toBeNull());
    expect(screen.queryByTestId('scanner-discrete-result')).toBeNull();

    // The pick really went into the queue: a second, unambiguous code naming the same item is
    // refused by the queue's id-keyed guard, which only has something to refuse if it is there.
    barcodeMatches = [other];
    enter('RS-482-9021');

    await waitFor(() => expect(screen.getByTestId('scanner-notice')).toHaveTextContent(/already scanned/i));
  });

  it('says how many carry the code, and admits when it is showing only the first few', async () => {
    barcodeMatches = Array.from({ length: BARCODE_MATCH_LIMIT }, (_, n) => ({
      ...baseItem,
      id: `item-${n}`,
      name: `Copy ${n}`,
    }));
    render(<ScannerOverlay open onClose={vi.fn()} />);

    enter(EAN13);

    // At the repository's cap the list may be a prefix of the real set, so the copy says "at
    // least" rather than stating a total it cannot know.
    const picker = await screen.findByTestId('scanner-barcode-choice');
    expect(picker).toHaveTextContent(new RegExp(`At least ${BARCODE_MATCH_LIMIT} items`, 'i'));
  });

  it('goes back to scanning when the user picks none of them', async () => {
    barcodeMatches = [baseItem, other];
    render(<ScannerOverlay open onClose={vi.fn()} />);

    enter(EAN13);
    fireEvent.click(await screen.findByRole('button', { name: 'Scan again' }));

    await waitFor(() => expect(screen.queryByTestId('scanner-barcode-choice')).toBeNull());
    expect(screen.queryByTestId('scanner-discrete-result')).toBeNull();
  });
});

describe('ScannerOverlay — unknown barcode product lookup (issue #59)', () => {
  it('offers a lookup for an unknown barcode and carries the found product into Add item', async () => {
    const onCreateFromBarcode = vi.fn();
    render(<ScannerOverlay open onClose={vi.fn()} onCreateFromBarcode={onCreateFromBarcode} />);

    // Scan a valid retail barcode no item carries (findByBarcode → []) via the manual seam.
    fireEvent.change(screen.getByTestId('scanner-manual-input'), { target: { value: EAN13 } });
    fireEvent.click(screen.getByTestId('scanner-manual-submit'));
    await screen.findByTestId('scanner-gtin-result');

    // The lookup affordance is offered; resolving it shows the found product…
    fireEvent.click(screen.getByTestId('stub-product-lookup'));
    const found = await screen.findByTestId('scanner-gtin-product');
    expect(found).toHaveTextContent('Vitamin C tablets');

    // …and creating from the barcode hands the resolved product to the parent to pre-fill the form.
    fireEvent.click(screen.getByTestId('scanner-create-from-barcode'));
    expect(onCreateFromBarcode).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ name: 'Vitamin C tablets', brand: 'Acme' }),
    );
  });
});

describe('ScannerOverlay — Discrete card ± quantity', () => {
  it('shows the ± stepper for an active DISCRETE item and adjusts by the right delta', async () => {
    await scan(baseItem);
    expect(screen.queryByTestId('scanner-adjust-quantity')).not.toBeNull();

    fireEvent.click(screen.getByLabelText('Increase quantity'));
    expect(adjustMutate).toHaveBeenCalledWith({ id: 'item-1', delta: 1 });

    fireEvent.click(screen.getByLabelText('Decrease quantity'));
    expect(adjustMutate).toHaveBeenCalledWith({ id: 'item-1', delta: -1 });
  });

  it.each([
    ['a gauge item', { ...baseItem, trackingMode: 'CONSUMABLE_GAUGE' as const }],
    ['a serialised item', { ...baseItem, trackingMode: 'SERIALISED' as const, serialNo: 1 }],
    ['an untracked item', { ...baseItem, trackingMode: 'UNTRACKED' as const }],
    ['an unlimited source', { ...baseItem, isUnlimited: true }],
  ])('does not show ± for %s', async (_label, item) => {
    await scan(item);
    expect(screen.queryByTestId('scanner-adjust-quantity')).toBeNull();
  });
});

describe('ScannerOverlay — Discrete card Check out', () => {
  it('offers Check out for an active item', async () => {
    await scan(baseItem);
    expect(screen.queryByRole('button', { name: 'Check out' })).not.toBeNull();
  });

  it('withholds Check out for an item removed from active inventory (#661)', async () => {
    // The loan itself is refused for such an item, so the scanner must not offer a dialog that
    // can only fail — the same gate the item card's action already applies.
    await scan({ ...baseItem, isActive: false });
    expect(screen.queryByRole('button', { name: 'Check out' })).toBeNull();
    // The rest of the card is untouched — only the loan action goes.
    expect(screen.queryByRole('button', { name: 'Scan again' })).not.toBeNull();
  });
});

describe('ScannerOverlay — Discrete card Move', () => {
  it('moves the scanned item to the chosen location via useMoveItem', async () => {
    await scan(baseItem);
    fireEvent.click(screen.getByRole('combobox', { name: 'Move to location' }));
    fireEvent.click(screen.getByRole('option', { name: 'Shelf B' }));
    fireEvent.click(screen.getByTestId('scanner-move-single'));

    await waitFor(() => expect(moveMutateAsync).toHaveBeenCalledWith({ id: 'item-1', locationId: 'loc-2' }));
  });
});

describe('ScannerOverlay — Discrete card View details', () => {
  it('hands the scanned item back to onViewItem when wired', async () => {
    const onViewItem = vi.fn();
    await scan(baseItem, { onViewItem });
    fireEvent.click(screen.getByTestId('scanner-view-item'));
    expect(onViewItem).toHaveBeenCalledWith(expect.objectContaining({ id: 'item-1' }));
  });

  it('hides View details when the parent does not wire the handoff', async () => {
    await scan(baseItem);
    expect(screen.queryByTestId('scanner-view-item')).toBeNull();
  });
});

/**
 * The double-scan guard (§6.4) as a user experiences it in Continuous mode (issue #512).
 *
 * Two things are being pinned, and they are the same defect from either end. A code the guard
 * rejects must not have cost a database read to reject — the decode loop runs every animation
 * frame, so a label left in the viewfinder used to issue one round-trip per frame. And the
 * rejection must be *audible*: batch scanning runs on trusting the confirmation tone, and a
 * repeat that produced no beep, no haptic and no message was indistinguishable from a code
 * that failed to read.
 */
describe('ScannerOverlay — a re-scan in Continuous mode (issue #512)', () => {
  /** Switch to Continuous mode and scan `value` through the always-available manual seam. */
  const enterContinuous = () => {
    render(<ScannerOverlay open onClose={vi.fn()} />);
    const toggle = screen.getByRole('button', { name: /Continuous/ });
    fireEvent.click(toggle);
    // The queue only exists in Continuous mode, so a toggle that silently did nothing would
    // leave these tests quietly exercising the Discrete path instead.
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
  };
  const enter = (value: string) => {
    fireEvent.change(screen.getByTestId('scanner-manual-input'), { target: { value } });
    fireEvent.click(screen.getByTestId('scanner-manual-submit'));
  };

  it('reads the database once and acknowledges the repeat, rather than re-reading in silence', async () => {
    scanResult = baseItem;
    enterContinuous();

    enter(UUID);
    // The confirmation tone is what a user sweeping a shelf is going on; Continuous mode shows
    // no result card, so this is the scan landing.
    await waitFor(() => expect(feedbackCalls.confirm).toBe(1));
    expect(idQueries).toEqual([UUID]);
    expect(screen.queryByTestId('scanner-discrete-result')).toBeNull();

    // The same code again, inside the 2000 ms window — the frame after, as far as the guard is
    // concerned.
    enter(UUID);

    await waitFor(() => expect(screen.getByTestId('scanner-notice')).toHaveTextContent(/already scanned/i));
    // Rejected in front of the read, not behind it.
    expect(idQueries).toEqual([UUID]);
    // …and heard, with the acknowledgement tone rather than a second confirmation.
    expect(feedbackCalls).toEqual({ confirm: 1, repeat: 1 });
  });

  it('acknowledges a second code that names an item already queued', async () => {
    // The label QR resolves the item; its stored barcode resolves the *same* item. Two distinct
    // raw strings, so only the queue's id-keyed guard can catch this one.
    scanResult = baseItem;
    barcodeMatches = [baseItem];
    enterContinuous();

    enter(UUID);
    await waitFor(() => expect(feedbackCalls.confirm).toBe(1));

    enter(EAN13);

    await waitFor(() => expect(screen.getByTestId('scanner-notice')).toHaveTextContent(/already scanned/i));
    // The read happened — the raw gate cannot know two strings name one item — but the queue
    // refused it, and that refusal is reported rather than confirmed.
    expect(barcodeQueries).toEqual([EAN13]);
    expect(feedbackCalls).toEqual({ confirm: 1, repeat: 1 });
  });

  it('stays silent for a repeat of a code that resolved to nothing', async () => {
    // Nothing carries it, so the first read already told the user so. A tone on the repeat would
    // claim a scan that never registered.
    scanResult = null;
    enterContinuous();

    enter(UUID);
    await waitFor(() => expect(idQueries).toEqual([UUID]));
    expect(screen.getByTestId('scanner-notice')).toHaveTextContent(/No matching item found/i);

    enter(UUID);

    // Suppressed in front of the read, and heard by nobody.
    await waitFor(() => expect(idQueries).toEqual([UUID]));
    expect(feedbackCalls).toEqual({ confirm: 0, repeat: 0 });
    expect(screen.getByTestId('scanner-notice')).toHaveTextContent(/No matching item found/i);
  });
});

/**
 * Discrete mode had no double-scan guard at all before the gate reached it, so going back to
 * the viewfinder has to re-arm every code — the label is still in the user's hand, and asking
 * to scan again is a deliberate act, not a stutter to be swallowed (issue #512).
 */
describe('ScannerOverlay — returning to the viewfinder re-arms the guard (issue #512)', () => {
  it('reads the same label again straight after "Scan again"', async () => {
    await scan(baseItem);
    expect(idQueries).toEqual([UUID]);
    expect(feedbackCalls).toEqual({ confirm: 1, repeat: 0 });

    fireEvent.click(screen.getByRole('button', { name: 'Scan again' }));
    fireEvent.change(screen.getByTestId('scanner-manual-input'), { target: { value: UUID } });
    fireEvent.click(screen.getByTestId('scanner-manual-submit'));

    // Well inside the 2000 ms window, and it still resolves and confirms.
    await screen.findByTestId('scanner-discrete-result');
    expect(idQueries).toEqual([UUID, UUID]);
    expect(feedbackCalls).toEqual({ confirm: 2, repeat: 0 });
  });
});
