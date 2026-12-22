# Releases, rollback and recovery

How an itemGubbins deploy is recorded, how to roll one back, and what a user can do if a bad build
reaches them. This exists because none of it used to be answerable: with zero git tags, "what
is currently deployed?" required guessing at `git log`, and the only in-app escape from a
broken service worker also destroyed the user's inventory (issue #276).

## Every deploy is tagged

Publishing is manual: **Actions → Deploy to GitHub Pages → Run workflow**. The workflow now
brackets that with a release marker:

1. **Before building**, it reads `version` from `package.json` and checks whether `v<version>`
   already exists on the remote. If it does and it points at a *different* commit, the run
   fails immediately with "bump `version` in package.json before deploying new code". A
   re-deploy of the *same* commit is idempotent and allowed.
2. **After the deploy succeeds**, it pushes an annotated tag `v<version>` at the deployed
   commit.
3. **Then it publishes that tag as a GitHub release**, titled `itemGubbins <version>` with
   auto-generated notes. This step is separate from the tagging above so that re-running the
   workflow back-fills a release for a tag that somehow has none.

So a tag means "this commit reached production", never "someone tried". `git tag` is the
release history, and the newest tag names the build currently being served.

Step 3 is not decoration. HACS reads a repository's version from GitHub's **releases** API and
nowhere else; a repository it finds no releases for is tracked by the head of its default branch
instead, so every commit to `main` reports an update to every Home Assistant user who installed
the integration (issue #718). Do not drop or reorder that step — releases are what keeps the
Home Assistant side pinned to versions somebody chose to publish.

### Nothing untested reaches production

Before it builds anything, the deploy runs the **full Tests suite** — secret-scan,
lint/format/type-check, the app and bridge unit tests, and the bridge boot-smoke — against
*exactly the ref being deployed*, and blocks the build on a green result (issue #275). It does
this by calling `tests.yml` as a reusable workflow, so the deploy gate and the ordinary
push/PR checks are one definition that cannot drift.

This matters because `workflow_dispatch` lets the operator publish **any** ref, including an
unmerged branch that CI has never seen. Without the gate, the only thing between a red commit
and every user's device was remembering to check the Actions tab; now a failing check fails the
deploy. A rollback to a known-good tag re-runs the suite against that tag and passes, so it stays
a straight republish.

### Cutting a release

1. Bump `version` (and `releaseDate`) in `package.json`. Bump `schemaVersion` too if the change
   is a breaking pre-1.0 schema change — that is the compatibility generation the bridge speaks.

   The **update banner** needs nothing bumped: it decides whether it can promise the user's data
   survives from the `baselineRevision` the build derives from the schema itself and publishes in
   `version.json`, which moves on its own whenever the `v1-initial` baseline changes (issue #274).
2. Land it on `main`.
3. Run the deploy workflow.

Forgetting step 1 is not a silent mistake any more: the workflow refuses the run.

### Rolling back

There is no server-side kill switch — itemGubbins is a static Pages site with no backend, so a bad
build cannot be withdrawn from users who already have it. Rollback means republishing an older
one:

1. `git tag` — pick the last known-good `v<version>`.
2. Run **Deploy to GitHub Pages** against that tag.

Because the tag already points at that commit, the pre-build check passes and the deploy is a
straight republish. The release for that tag already exists too, so the release step finds it and
does nothing. Users pick it up on their next update check; users who are actively broken can force
it with the recovery routes below.

A rollback moves the Pages site only. GitHub still marks the *newest* release as latest, which is
what HACS offers for the Home Assistant integration — so a rollback prompted by a broken
`custom_components/itemgubbins/` needs the bad release marking as a pre-release (or deleting) by hand
as well.

> **Data-corrupting deploys are not mitigated beyond "don't ship one."** A build that writes bad
> rows into the local database has already done so by the time it is rolled back. The migration
> baseline and the update banner's schema check are the guards; nothing downstream of them can
> undo a bad write. Treat schema-touching changes accordingly.

## Recovery routes for a user on a bad build

Three, in increasing order of what they cost the user. The first two touch **no data at all**.

| Route | Where | What it does |
| --- | --- | --- |
| **Reinstall app files** | Settings → Danger zone | `resetServiceWorkerOnly()` — unregisters the worker, empties Cache Storage, reloads. Data untouched. |
| **`?recover=1`** | Any itemGubbins URL | `public/recovery.js`, a classic script in `<head>`. Same effect, but works when the bundle is too broken for React to mount. Data untouched. |
| **Hard reset & purge** | Safe Mode | `hardResetLocalData()` — the above **plus** deleting the OPFS database, images and all `itemgubbins:` keys. Last resort. |

The shared mechanism is [`src/lib/app-shell-reset.ts`](../../src/lib/app-shell-reset.ts) —
deliberately import-free, since it runs in situations where any module it pulled in could be the
broken one. `hardResetLocalData` calls it too, so the code half of a purge cannot drift from the
gentle version.

`?recover=1` is the one that matters for the worst case: a broken entry chunk or a failed
`coi-bootstrap` interaction kills the app before the error boundary mounts, and the cache-first
`respond()` in `src/sw.ts` then serves that same broken shell forever. `recovery.js` is
precached alongside the shell (it matches the `**/*.js` precache glob), so it is available even
when the build it shipped with is unusable.

## Related

- [`.github/workflows/deploy.yml`](../../.github/workflows/deploy.yml) — the workflow described above.
- [`src/app/error/safe-mode-actions.ts`](../../src/app/error/safe-mode-actions.ts) — the rescue actions.
- [`docs/wiki/Danger-Zone-Erasing-Data.md`](../wiki/Danger-Zone-Erasing-Data.md) — the user-facing copy.
- [`docs/wiki/FAQ-and-Troubleshooting.md`](../wiki/FAQ-and-Troubleshooting.md) — where `?recover=1` is documented for users.
