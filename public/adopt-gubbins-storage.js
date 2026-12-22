/*
 * Adoption of the settings saved under the app's former name, Gubbins.
 *
 * The app was renamed to itemGubbins, and its `localStorage` keys moved from `gubbins:` to
 * `itemgubbins:` with it. Both names are served from the same origin, so the old entries are
 * still here: this copies them across, so an existing user keeps their theme, layout and saved
 * searches. The database is adopted separately, when it is opened (see src/db/legacy-database.ts).
 *
 * It copies on every visit until `completeStorageAdoption` (src/lib/former-name.ts) sets DONE_KEY,
 * which happens once the database has opened. A tab may still be running the old build before then,
 * and whatever it saves last is what the user wants to keep.
 *
 * It is a plain classic script in <head> because the stores read `localStorage` while the module
 * bundle is still being evaluated. An import inside that bundle has no guaranteed place ahead of
 * them once the build has split it into chunks. A classic script always runs first. It is a file
 * rather than inline because the Content-Security-Policy forbids inline script.
 */
(function () {
  var OLD_PREFIX = 'gubbins:';
  var NEW_PREFIX = 'itemgubbins:';
  var DONE_KEY = 'itemgubbins:former-name-adopted';
  var HELD_SWEEP = '9007199254740991';
  try {
    if (localStorage.getItem(DONE_KEY) !== null) return;
    var oldKeys = [];
    for (var i = 0; i < localStorage.length; i += 1) {
      var key = localStorage.key(i);
      if (key && key.indexOf(OLD_PREFIX) === 0) oldKeys.push(key);
    }
    oldKeys.forEach(function (oldKey) {
      var newKey = NEW_PREFIX + oldKey.slice(OLD_PREFIX.length);
      var value = localStorage.getItem(oldKey);
      /* This build wrote it, to protect photos that did not move yet. It must stay where it is. */
      if (value === HELD_SWEEP) return;
      try {
        localStorage.setItem(newKey, value);
      } catch {
        /* No room for two copies, so move this one instead, or put it back if even that fails. */
        localStorage.removeItem(oldKey);
        try {
          localStorage.setItem(newKey, value);
        } catch {
          localStorage.setItem(oldKey, value);
        }
      }
    });
  } catch {
    /* Site data is blocked, so there is nothing to adopt. The boot screen explains that state. */
  }
})();
