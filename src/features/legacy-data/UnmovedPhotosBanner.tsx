import { useEffect, useState } from 'react';
import { Banner, Button, useToast } from '@/components/foundry';
import { CheckIcon, ImageIcon } from '@/components/icons';
import { getImageRepository } from '@/db/repositories';
import { useT } from '@/features/i18n';
import { imagePathOf, isNoPhoto } from '@/features/images/image-directories';
import { movePhotosNow, useUnmovedPhotosStore } from '@/features/images/unmoved-photos';

/** How many names are listed. The rest are counted, so that the notice does not fill the screen. */
const NAMES_SHOWN = 10;

/**
 * Tells the user that some photos are still in the directory of the former build, and whose they are.
 *
 * They work as normal here, but an old copy of the app can delete them there. The app tries to move them
 * by itself (`features/images/unmoved-photos.ts`), and the button tries at once.
 */
export function UnmovedPhotosBanner() {
  const t = useT();
  const { show } = useToast();
  const photos = useUnmovedPhotosStore((state) => state.photos);
  const [names, setNames] = useState<readonly string[]>([]);
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // When the directory cannot be read, nobody can say which photos are in it.
    const paths = photos === 'all' ? [] : [...photos].map(imagePathOf);
    void getImageRepository()
      .listOwnerNames(paths)
      .catch((error: unknown) => {
        console.warn('[itemgubbins] could not name the photos that did not move', error);
        return [];
      })
      .then((found) => {
        if (!cancelled) setNames(found);
      });
    return () => {
      cancelled = true;
    };
  }, [photos]);

  if (dismissed || isNoPhoto(photos)) return null;

  async function retry() {
    setBusy(true);
    setFailed(false);
    await movePhotosNow().catch((error: unknown) => {
      console.warn('[itemgubbins] could not try to move the photos again', error);
    });
    setBusy(false);
    if (isNoPhoto(useUnmovedPhotosStore.getState().photos)) {
      show({
        tone: 'success',
        icon: <CheckIcon />,
        heading: t('legacyPhotos.moved'),
        message: t('legacyPhotos.movedBody'),
      });
    } else setFailed(true);
  }

  const more = names.length - NAMES_SHOWN;
  return (
    <Banner
      tone="warning"
      className="mb-2"
      data-testid="unmoved-photos-banner"
      icon={<ImageIcon />}
      heading={
        photos === 'all'
          ? t('legacyPhotos.headingUnknown')
          : t('legacyPhotos.heading', { vars: { count: photos.size } })
      }
      onDismiss={() => setDismissed(true)}
      dismissLabel={t('legacyPhotos.dismiss')}
      dismissTestId="unmoved-photos-dismiss"
      dismissTooltip={t('legacyPhotos.dismissTooltip')}
      action={
        <Button
          size="sm"
          variant="outline"
          data-testid="unmoved-photos-retry"
          disabled={busy}
          onClick={() => void retry()}
        >
          {busy ? t('legacyPhotos.moving') : t('legacyPhotos.move')}
        </Button>
      }
    >
      <p>{t('legacyPhotos.body')}</p>
      {names.length > 0 && (
        <>
          <p className="mt-2">{t('legacyPhotos.owners')}</p>
          <ul className="list-disc pl-5" data-testid="unmoved-photos-owners">
            {names.slice(0, NAMES_SHOWN).map((name) => (
              <li key={name}>{name}</li>
            ))}
            {more > 0 && <li>{t('legacyPhotos.more', { vars: { count: more } })}</li>}
          </ul>
        </>
      )}
      {failed && (
        <p role="alert" className="mt-2 text-destructive">
          {t('legacyPhotos.moveFailed')}
        </p>
      )}
    </Banner>
  );
}
