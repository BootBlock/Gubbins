/**
 * What a restore that landed did not do, in one form for the raw `.sqlite`, archive and backup restores.
 *
 * None of it is a failure. The restored database is this device's database by then, so the user must not be
 * told to look for the old one (issue #639).
 */
import type { TypedTranslator } from '@/features/i18n';

export interface RestoreShortfall {
  /** The database is stored, but only the next start can finish the work: this page must reload. */
  readonly unfinished: boolean;
  /** How many full-resolution images the file has. */
  readonly images: number;
  /** How many of them could not be written to this device. */
  readonly imagesMissed: number;
  /** The browser refused at least one of the settings. */
  readonly settingsMissed: boolean;
}

export const NOTHING_MISSED: RestoreShortfall = {
  unfinished: false,
  images: 0,
  imagesMissed: 0,
  settingsMissed: false,
};

/** True when a part of the file is not on this device. */
export const isPartial = ({ imagesMissed, settingsMissed }: RestoreShortfall): boolean =>
  imagesMissed > 0 || settingsMissed;

/** True when the user has something to read, so the page must not reload by itself. */
export const mustBeRead = (shortfall: RestoreShortfall): boolean =>
  shortfall.unfinished || isPartial(shortfall);

/** One sentence group for each part that is missing, and then what to do about them. */
export function describeMissedParts(t: TypedTranslator, shortfall: RestoreShortfall): readonly string[] {
  if (!isPartial(shortfall)) return [];
  const { images: count, imagesMissed: missed, settingsMissed } = shortfall;
  return [
    ...(missed > 0 ? [t('restore.result.imagesMissed', { vars: { count, missed } })] : []),
    ...(settingsMissed ? [t('restore.result.settingsMissed')] : []),
    t('restore.result.keepFile'),
  ];
}
