/*
 * One-time adoption of the settings saved under the app's former name, Gubbins.
 *
 * The app was renamed to itemGubbins, and its `localStorage` keys moved from `gubbins:` to
 * `itemgubbins:` with it. Both names are served from the same origin, so the old entries are
 * still here: this renames them, once, so an existing user keeps their theme, layout and saved
 * searches. The database file is adopted separately, by src/db/legacy-database.ts.
 *
 * It is a plain classic script in <head> because the stores read `localStorage` while the module
 * bundle is still being evaluated. An import inside that bundle has no guaranteed place ahead of
 * them once the build has split it into chunks. A classic script always runs first.
 *
 * It lives in a separate `'self'` file for the same reason as coi-bootstrap.js: the
 * Content-Security-Policy forbids inline script.
 */
(function () {
  var OLD_PREFIX = 'gubbins:';
  var NEW_PREFIX = 'itemgubbins:';
  try {
    var oldKeys = [];
    for (var i = 0; i < localStorage.length; i += 1) {
      var key = localStorage.key(i);
      if (key && key.indexOf(OLD_PREFIX) === 0) oldKeys.push(key);
    }
    oldKeys.forEach(function (oldKey) {
      var newKey = NEW_PREFIX + oldKey.slice(OLD_PREFIX.length);
      var value = localStorage.getItem(oldKey);
      /* Removed before the new entry is written, so the move never needs room for both copies. If
         the write is refused all the same, the old entry goes back and the next visit retries. */
      localStorage.removeItem(oldKey);
      if (value === null || localStorage.getItem(newKey) !== null) return;
      try {
        localStorage.setItem(newKey, value);
      } catch {
        localStorage.setItem(oldKey, value);
      }
    });
  } catch {
    /* Site data is blocked, so there is nothing to adopt. The boot screen explains that state. */
  }
})();
