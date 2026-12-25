/**
 * Opening the database, with everything that a build from before the rename from Gubbins left here.
 *
 * The photos, the settings and the database each move by themselves, and any step can fail or be cut off.
 * This is the one place that gives them their order, and the one place that undoes it, so that the photos
 * and the database can never be left with different builds.
 */
import { bootDatabase, checkLegacyAdoption, findDatabaseBuild, type DbBootResult } from '@/db/client';
import type { StartPlan } from '@/db/db-storage';
import { releaseFormerDbPresence } from '@/db/db-presence';
import { DbError } from '@/db/errors';
import {
  adoptLegacyImages,
  holdBackFormerSweep,
  returnLegacyImages,
  settleFormerPhotos,
} from '@/features/images/adopt-legacy-images';
import { isNoPhoto, type FormerPhotos } from '@/features/images/image-directories';
import { completeStorageAdoption, hadOwnDatabase, recordOwnDatabase } from '@/lib/former-name';

export interface AdoptedDatabase {
  readonly result: DbBootResult;
  /** The photos that are still in the directory of the former build, because they could not be moved. */
  readonly unmovedPhotos: FormerPhotos;
}

/** Open the database and migrate it. The app must hold the tab lock. */
export async function openAdoptedDatabase(): Promise<AdoptedDatabase> {
  let restoreFormerPresence = () => {};
  let restoreFormerSweep = () => {};
  let result: DbBootResult;
  const hadDatabase = hadOwnDatabase();
  // Then the photos here belong to this build, whatever an old copy of the app has made for itself since.
  let isPhotoOwner = hadDatabase;
  let build: StartPlan;
  try {
    // Only a database that is about to move takes these with it. Whatever is found under the old name
    // later belongs to an old copy of the app.
    build = await checkLegacyAdoption(hadDatabase);
    if (build === 'former') {
      isPhotoOwner = false;
      // The photos come first: once the database is this build's, an old copy of the app would see every
      // photo that it could still reach as an orphan.
      const unmoved = await adoptLegacyImages();
      if (!isNoPhoto(unmoved)) restoreFormerSweep = holdBackFormerSweep();
      restoreFormerPresence = releaseFormerDbPresence();
    }
    result = await bootDatabase(build);
  } catch (error) {
    // The database stays with the old build, so all the rest goes back to it. That includes what an
    // earlier start moved, if that one was cut off and this one failed before it moved anything.
    // But a tab that is at work on the database now can be the one that takes all of it.
    if (!isPhotoOwner && !isOtherTabAtWork(error) && (await isStillFormer())) {
      restoreFormerPresence();
      restoreFormerSweep();
      await returnLegacyImages();
    }
    throw error;
  }
  completeStorageAdoption();
  if (build === 'current') recordOwnDatabase();
  return { result, unmovedPhotos: await settleFormerPhotos() };
}

const isOtherTabAtWork = (error: unknown) => error instanceof DbError && error.code === 'MULTI_TAB_LOCKED';

/** When it cannot be said whose the database is, everything stays where this build can use it. */
const isStillFormer = () =>
  findDatabaseBuild().then(
    (build) => build === 'former',
    () => false,
  );
