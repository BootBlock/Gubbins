/**
 * Opening the database, with everything that a build from before the rename from Gubbins left here.
 *
 * The photos, the settings and the database each move by themselves, and any step can fail or be cut off.
 * This is the one place that gives them their order, and the one place that undoes it, so that the photos
 * and the database can never be left with different builds.
 */
import { bootDatabase, checkLegacyAdoption, type DbBootResult } from '@/db/client';
import { releaseFormerDbPresence } from '@/db/db-presence';
import { hasUnadoptedDatabase } from '@/db/db-storage';
import {
  adoptLegacyImages,
  completeImageAdoption,
  returnLegacyImages,
} from '@/features/images/adopt-legacy-images';
import type { FormerPhotos } from '@/features/images/image-directories';
import { completeStorageAdoption } from '@/lib/former-name';

export interface AdoptedDatabase {
  readonly result: DbBootResult;
  /** The photos that are still in the directory of the former build, because they could not be moved. */
  readonly unmovedPhotos: FormerPhotos;
}

/** Open the database and migrate it. The app must hold the tab lock. */
export async function openAdoptedDatabase(): Promise<AdoptedDatabase> {
  let restoreFormerPresence = () => {};
  let result: DbBootResult;
  let unmovedPhotos: FormerPhotos;
  try {
    await checkLegacyAdoption();
    // The photos come first: once the database is this build's, an old copy of the app would see every
    // photo that it could still reach as an orphan.
    unmovedPhotos = await adoptLegacyImages();
    // Only for a database that is about to move: a marker found later describes one of the old app's own.
    if (await isStillFormer()) restoreFormerPresence = releaseFormerDbPresence();
    result = await bootDatabase();
  } catch (error) {
    // The database stays with the old build, so all the rest goes back to it. That includes what an
    // earlier start moved, if that one was cut off and this one failed before it moved anything.
    if (await isStillFormer()) {
      restoreFormerPresence();
      await returnLegacyImages();
    }
    throw error;
  }
  completeStorageAdoption();
  completeImageAdoption(unmovedPhotos);
  return { result, unmovedPhotos };
}

/** When it cannot be said whose the database is, everything stays where this build can use it. */
const isStillFormer = () => hasUnadoptedDatabase().catch(() => false);
