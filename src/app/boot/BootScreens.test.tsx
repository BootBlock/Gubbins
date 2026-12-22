import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BootErrorScreen, DataLossScreen, MultiTabScreen, UnsupportedScreen } from './BootScreens';
import { DbError } from '@/db/errors';
import { restoreRawSqlite } from '@/app/error/safe-mode-actions';
import { NOTHING_MISSED } from '@/app/error/restore-shortfall';
import { ISOLATION_WAIVER_KEY, TAB_LOCK_OVERRIDE_KEY } from '@/lib/storage-keys';
import type { SupportCause, SupportDiagnosis } from '@/lib/env/support-diagnosis';

vi.mock('@/app/error/safe-mode-actions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/error/safe-mode-actions')>()),
  restoreRawSqlite: vi.fn(),
}));

/**
 * The boot gate's support screen must present each diagnosed cause as what it *is* (issue #105):
 * an environment problem the user can fix, a first-visit wait, or — only as a last resort — an
 * unsupported browser. `support-diagnosis.test.ts` covers which cause is chosen; this covers what
 * the user is then told, which the types cannot check.
 */

const diagnosis = (cause: SupportCause): SupportDiagnosis => ({
  cause,
  missing: ['Cross-Origin Isolation (COOP/COEP)', 'SharedArrayBuffer'],
  signals: {
    crossOriginIsolated: false,
    sharedArrayBuffer: false,
    opfs: true,
    secureContext: true,
    coiBootstrapRan: true,
    localStorageUsable: true,
    cookiesEnabled: true,
    serviceWorkerApi: true,
    serviceWorkerActive: true,
    serviceWorkerControlling: false,
  },
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe('UnsupportedScreen', () => {
  it.each([
    ['insecure-context', 'itemGubbins needs a secure connection'],
    ['scripts-blocked', 'Something is blocking part of itemGubbins'],
    ['site-data-blocked', 'itemGubbins isn’t allowed to store anything here'],
    ['isolation-pending', 'Preparing secure storage…'],
    ['isolation-blocked', 'itemGubbins can’t finish setting up storage'],
    ['browser-unsupported', 'Browser not supported'],
  ] as const)('leads with the cause, not a catch-all: %s', (cause, heading) => {
    render(<UnsupportedScreen diagnosis={diagnosis(cause)} />);
    expect(screen.getByRole('heading', { level: 1, name: heading })).toBeInTheDocument();
  });

  it('only blames the browser for the one cause that is the browser', () => {
    // The regression this screen exists to prevent: an environment problem reported as
    // "Browser not supported" on a browser that supports itemGubbins perfectly well.
    for (const cause of [
      'insecure-context',
      'scripts-blocked',
      'site-data-blocked',
      'isolation-pending',
      'isolation-blocked',
    ] as const) {
      render(<UnsupportedScreen diagnosis={diagnosis(cause)} />);
      expect(screen.queryByText('Browser not supported'), cause).not.toBeInTheDocument();
      cleanup();
    }
  });

  it('offers something to actually do about an environmental cause', () => {
    render(<UnsupportedScreen diagnosis={diagnosis('scripts-blocked')} />);
    const steps = within(screen.getByTestId('boot-unsupported')).getByRole('list');
    expect(within(steps).getAllByRole('listitem').length).toBeGreaterThan(0);
    expect(screen.getByText('What to try')).toBeInTheDocument();
  });

  it('presents a first visit as progress, with nothing to fix', () => {
    render(<UnsupportedScreen diagnosis={diagnosis('isolation-pending')} />);
    // No "What to try" list: the page reloads itself once the worker takes control, so a list of
    // remedies would send the user chasing a problem that is about to disappear.
    expect(screen.queryByText('What to try')).not.toBeInTheDocument();
    expect(screen.getByText(/Reloading usually finishes the job/)).toBeInTheDocument();
  });

  it('reports every signal behind the verdict for a bug report', () => {
    render(<UnsupportedScreen diagnosis={diagnosis('isolation-blocked')} />);
    const report = screen.getByText(/^cause:/);
    expect(report).toHaveTextContent('cause: isolation-blocked');
    expect(report).toHaveTextContent('coiBootstrapRan: true');
    expect(report).toHaveTextContent('serviceWorkerControlling: false');
    expect(report).toHaveTextContent('missing: Cross-Origin Isolation (COOP/COEP), SharedArrayBuffer');
  });

  it.each([undefined, false] as const)(
    'keeps the fallback offer off the screen while the wait may still resolve (%s)',
    (waivable) => {
      // Offered too early it is a trap: the fallback database it would create is the one this
      // origin has to keep opening, so it must not be dangled in front of a boot that is simply
      // taking its time — nor in front of a cause the fallback would not fix. Both the explicit
      // `false` and the default are pinned, since the gate passes the flag on every render and
      // the default is what every other caller gets.
      render(<UnsupportedScreen diagnosis={diagnosis('isolation-pending')} isolationWaivable={waivable} />);
      expect(screen.queryByTestId('boot-waive-isolation')).not.toBeInTheDocument();
      expect(screen.queryByText(/slightly slower store/)).not.toBeInTheDocument();
    },
  );

  it('offers a way out once waiting can achieve nothing more, and records it before reloading', async () => {
    // Issue #260: `isolation-pending` used to be a screen with no exit but closing the tab.
    const reload = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({
      ...window.location,
      reload,
    } as unknown as Location);

    render(<UnsupportedScreen diagnosis={diagnosis('isolation-pending')} isolationWaivable />);
    await userEvent.click(screen.getByRole('button', { name: 'Start without it' }));

    // Persisted first, for the same reason as the tab-lock override: the fresh boot is what
    // reads it, so it must not depend on anything else in this one.
    expect(sessionStorage.getItem(ISOLATION_WAIVER_KEY)).toBe('1');
    expect(reload).toHaveBeenCalled();
  });

  it('links the shared boot-screen footer to the public project home', () => {
    render(<UnsupportedScreen diagnosis={diagnosis('isolation-blocked')} />);
    const footer = screen.getByRole('link', { name: 'itemGubbins · local-first inventory' });
    expect(footer).toHaveAttribute('href', 'https://github.com/BootBlock/itemGubbins');
    expect(footer).toHaveAttribute('target', '_blank');
    expect(footer).toHaveAttribute('rel', 'noreferrer');
    // Issue #704: the footer used to be pinned to the viewport bottom, which drew it over the
    // card's border on any screen taller than the viewport. It now sits in normal flow below
    // the card, so the two can never overlap however tall the card grows.
    expect(footer.className).not.toMatch(/\babsolute\b/);
  });
});

/**
 * The single-tab guard fails closed (issue #207), so this screen now has two jobs: the familiar
 * "another tab owns it" overlay, and an honest "we could not check" state. Only the second may
 * offer the override that opens the database without arbitration — showing it in the first case
 * would invite the user to open a database another tab demonstrably has.
 */
describe('MultiTabScreen', () => {
  it('tells the user another tab owns the database, with no override on offer', () => {
    render(<MultiTabScreen reason="held" whenReleased={new Promise<void>(() => {})} />);

    expect(screen.getByRole('heading', { level: 1, name: 'Already open elsewhere' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use this tab' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /open anyway/i })).not.toBeInTheDocument();
  });

  it('says it could not check — rather than claiming another tab is open — when arbitration failed', () => {
    render(<MultiTabScreen reason="unavailable" whenReleased={null} />);

    expect(
      screen.getByRole('heading', { level: 1, name: 'itemGubbins can’t check for other tabs' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload and try again' })).toBeInTheDocument();
  });

  it('offers the per-tab override only when ownership is unknown, and records it before reloading', async () => {
    const reload = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({
      ...window.location,
      reload,
    } as unknown as Location);

    render(<MultiTabScreen reason="unavailable" whenReleased={null} />);
    await userEvent.click(screen.getByRole('button', { name: 'This is my only tab — open anyway' }));

    // The choice must be persisted *before* the reload, or the fresh boot denies again.
    expect(sessionStorage.getItem(TAB_LOCK_OVERRIDE_KEY)).toBe('1');
    expect(reload).toHaveBeenCalled();
  });
});

/**
 * The notice a vanished database gets (issue #505). Its whole job is to stop an empty inventory
 * reading as a fresh install: it must say what actually happened, quote only what was really
 * recorded, and put a restore in front of the user *before* they start re-typing their data.
 */
describe('DataLossScreen', () => {
  const loss = { detectedAt: 1_760_000_000_000, lastSeenAt: 1_759_900_000_000, lastKnownItems: 248 };

  it('says the data is gone, and that itemGubbins did not delete it', () => {
    render(<DataLossScreen loss={loss} onContinue={() => {}} />);

    expect(
      screen.getByRole('heading', { level: 1, name: 'Your itemGubbins data is gone' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/itemGubbins did not delete it/)).toBeInTheDocument();
    // The line that stops a restore turning into a merge.
    expect(screen.getByText(/before adding anything/)).toBeInTheDocument();
  });

  it('quotes what the device last held, so the user can judge whether a backup is current', () => {
    render(<DataLossScreen loss={loss} onContinue={() => {}} />);
    expect(screen.getByText(/holding 248 items/)).toBeInTheDocument();
  });

  it('invents no figure it never recorded', () => {
    render(<DataLossScreen loss={{ ...loss, lastKnownItems: null }} onContinue={() => {}} />);
    expect(screen.getByText(/This device last opened itemGubbins on/)).toBeInTheDocument();
    expect(screen.queryByText(/holding/)).not.toBeInTheDocument();
  });

  it('does not quote a zero it took at the last boot', () => {
    // The count is taken when itemGubbins starts, so a session that added two hundred items and never
    // restarted still records zero — "holding 0 items" would read as "nothing was lost".
    render(<DataLossScreen loss={{ ...loss, lastKnownItems: 0 }} onContinue={() => {}} />);
    expect(screen.queryByText(/holding/)).not.toBeInTheDocument();
  });

  it('admits when it cannot even date the loss', () => {
    render(
      <DataLossScreen loss={{ ...loss, lastSeenAt: null, lastKnownItems: null }} onContinue={() => {}} />,
    );
    expect(screen.getByText(/no record of when this device last opened itemGubbins/)).toBeInTheDocument();
  });

  it('offers the restores and nothing that would make the situation worse', () => {
    render(<DataLossScreen loss={loss} onContinue={() => {}} />);

    expect(screen.getByRole('button', { name: /Restore full archive/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Restore raw \.sqlite/i })).toBeInTheDocument();
    // A backup here would capture the empty database that replaced the user's data, and the purge
    // is the very thing that has already happened.
    expect(screen.queryByRole('button', { name: /Back up everything/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /hard reset|purge/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reinstall app files/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Export data/i })).not.toBeInTheDocument();
  });

  it('lets the user carry on once they have read it', async () => {
    const onContinue = vi.fn();
    render(<DataLossScreen loss={loss} onContinue={onContinue} />);

    await userEvent.click(screen.getByRole('button', { name: 'Continue with an empty inventory' }));

    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('offers only the reload once a restore is stored, and no longer says that the data is gone', async () => {
    vi.mocked(restoreRawSqlite).mockResolvedValue({ ...NOTHING_MISSED, unfinished: true });
    render(<DataLossScreen loss={loss} onContinue={() => {}} />);

    await userEvent.upload(screen.getByTestId('restore-sqlite-input'), new File(['x'], 'copy.sqlite'));
    await userEvent.click(screen.getByTestId('confirm-archive-restore'));

    // The way on would open the app on the settings from before the restore.
    const reload = await screen.findByTestId('reload-after-partial-restore');
    expect(screen.getAllByRole('button')).toEqual([reload]);
    expect(screen.getAllByText('Your data was restored')).toEqual([
      screen.getByRole('heading', { level: 1 }),
    ]);
    expect(screen.queryByText(/is gone|can bring it back/)).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Then reload this page to finish the restore.');
  });
});

describe('BootErrorScreen for a database that is there and does not open', () => {
  it('says that there is a database, beside the button that would erase it', () => {
    render(<BootErrorScreen error={new DbError('DATABASE_UNREACHABLE', 'busy')} />);
    expect(screen.getByText(/A database was found on this device/)).toBeInTheDocument();
    expect(screen.queryByText(/is unavailable here/)).not.toBeInTheDocument();
  });

  it('says to close the other tab when that one is at work on the database', () => {
    render(<BootErrorScreen error={new DbError('MULTI_TAB_LOCKED', 'busy')} />);
    expect(screen.getByText(/open in another tab or window. Close it/)).toBeInTheDocument();
  });
});
