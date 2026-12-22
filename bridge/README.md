# itemGubbins Bridge

An **optional, local-first companion service** that lets external applications — first of
all a Home Assistant voice assistant — ask **read-only** questions about your itemGubbins
inventory ("Where are my M3 screws?").

itemGubbins itself is a serverless, in-browser PWA; it cannot host a LAN endpoint. The bridge
closes that gap **without** breaking the local-first promise: it watches the
`itemgubbins-sync.json` snapshot the PWA already writes to a shared folder (the FS-Access
sync), hydrates it into a headless SQLite database **on your own hardware**, and runs the
app's *own* search code over it. Nothing is sent to any cloud.

This package is **not** part of the PWA or the GitHub-Pages build — it has no React, no
Vite, and ships nothing to the browser bundle. It has **no runtime dependencies** and runs
TypeScript directly (no build step), which needs Node **≥ 24** or the **22.18+ LTS** line —
and **not** any v23.x build, which never got FTS5 support. See
[Requirements](#requirements) for both halves of that floor; the bridge checks it on startup
and says so plainly rather than failing on a type annotation.

> **Status:** Complete and stable. The bridge serves **read-only-by-default** surfaces, gated by
> a **per-user API token minted in the app**, and re-hydrates automatically when the snapshot
> changes, rate-limited per client. Every request is resolved to the user who owns the presented
> token and answered only within that user's permissions — see
> [Identities & permissions](#identities--permissions). What it exposes, at a glance:
>
> - **Read (always on):** the original `GET /health`, `/search`, `/where`; an additive,
>   OpenAPI-described [`/api/v1`](#versioned-rest-api-apiv1) surface (items, locations,
>   categories, capabilities and [inventory status counts](#inventory-status-counts), with
>   field-selection + an OData-style query subset); an
>   [OData v4 service](#odata-v4-service-apiv1odata) for Excel / Power BI; a
>   [CSV export](#csv-export); an [iCalendar subscription feed](#calendar-subscription); and
>   [syndication feeds + a Prometheus `/metrics`](#feeds--metrics) endpoint. The same read-only
>   core is also offered over an [MCP stdio server](#mcp-server-for-llmagent-tools) for LLM/agent
>   tools (read-only unless writes are opted in).
> - **Opt-in, off by default (each its own `ITEMGUBBINS_BRIDGE_*` flag):**
>   [limited stock and loan writes](#limited-writes-opt-in), [snapshot push](#snapshot-push-opt-in),
>   [outbound webhooks + an SSE event stream](#events-webhooks--sse-opt-in),
>   [outbound MQTT publishing + Home Assistant MQTT discovery](#mqtt-publishing-opt-in), and
>   [mDNS/zeroconf advertising](#mdns--zeroconf-discovery). Every one is a deliberate,
>   startup-logged choice — see the [Permission & security matrix](#permission--security-matrix)
>   for the single, authoritative list of what each flag turns on.
>
> The Home Assistant custom integration that consumes the read surface lives in
> [`../homeassistant/`](../homeassistant/README.md). The original HA build plan is
> [`docs/todo/done/home-assistant_2026-06-29.md`](../docs/todo/done/home-assistant_2026-06-29.md); the
> ecosystem build-out (events, calendar, importers, share target, MQTT, feeds/metrics) is
> [`docs/todo/done/ecosystem-integrations-plan_2026-07-03.md`](../docs/todo/done/ecosystem-integrations-plan_2026-07-03.md).

---

## Quick start

You need **Node ≥ 24** (or **22.18+ LTS** — see [Requirements](#requirements)) and a
checkout of this repository. From the **repository root**:

```bash
npm install                       # once — the bridge borrows the root toolchain, no deps of its own

cp bridge/.env.example bridge/.env   # then edit bridge/.env (it is git-ignored)
#  - point ITEMGUBBINS_SNAPSHOT_PATH at your synced itemgubbins-sync.json
#  (there is NO token setting — tokens are minted in the app, see below)

node bridge/serve.mjs             # starts the read-only HTTP server (loopback by default)
```

**Mint a token in the app.** There is no shared token in the environment any more. In itemGubbins,
go to **Users → the account the integration should act as → API tokens → New token**. The
plaintext token is shown **once**; copy it then, because only a hash is stored and it cannot be
shown again. It reaches the bridge through the snapshot the bridge already watches, so no restart
and no `.env` edit is needed — and revoking it in the app withdraws access the same way.

> **⚠️ A brand-new bridge answers `401` to everything until a token exists and the snapshot
> carrying it has loaded.** That is the safe default, not a fault. See
> [Identities & permissions](#identities--permissions).

Then query it (replace `<YOUR_TOKEN>` with the token you minted):

```bash
curl -H "Authorization: Bearer <YOUR_TOKEN>" "http://127.0.0.1:8787/health"
curl -H "Authorization: Bearer <YOUR_TOKEN>" "http://127.0.0.1:8787/where?q=M3%20screws"
curl -H "Authorization: Bearer <YOUR_TOKEN>" "http://127.0.0.1:8787/search?q=ESP32&limit=3"
```

The server **binds `127.0.0.1` (loopback only) by default** — it is not reachable from the
LAN. To wire it into Home Assistant, follow [`../homeassistant/README.md`](../homeassistant/README.md).
To run it as a long-lived service, see [Docker](#run-with-docker) or
[systemd](#run-with-systemd) below.

---

## Identities & permissions

The bridge does not have a password of its own. **A caller is a user**: the token it presents was
minted in the app against one account, and the bridge resolves it to that account, resolves that
account's role through the app's **own** permission engine, and answers only what that role
permits. A write is then attributed to that user in the Activity Ledger — the log says *who*,
not just *the bridge*.

Three consequences worth internalising before you configure anything:

- **A token carries its owner's permissions, and nothing more.** Give a narrow integration its
  own account with a narrow role and it can only ever do that much, however the token leaks. The
  operator grants remote access at all with `bridge:read` / `bridge:write`, so a role can be
  allowed to work in the app while being withheld from the bridge entirely.
- **Authentication requires a loaded snapshot.** The bridge owns no database — the tokens reach
  it in the same synced snapshot as everything else. Until the first snapshot loads there is
  nothing to resolve a token *against*, so **every** route (including the `/api/v1/scale/*`
  reads, which previously answered before a snapshot existed) returns `503` with a `Retry-After`.
  Failing closed is the only safe direction when the question is *who is this*.
- **The env capability flags remain the outer bound.** Permissions only ever *narrow* what the
  operator enabled. A route disabled by `ITEMGUBBINS_BRIDGE_ALLOW_WRITES` (or `_ALLOW_PUSH`,
  `_EVENTS`, `_WEBHOOKS`, `_HA`, …) is still a `404` for everyone, however permissive their role.
  There is no role that can switch a capability on.

### Status codes

| Code | Meaning |
| --- | --- |
| `401` `unauthorized` | No token, or a token that matches nothing live — unknown, mistyped, or **revoked**. Revocation is a hard delete, so a revoked token is simply a token that no longer exists. |
| `403` `forbidden` | The token is valid and its owner is known, but their role does not permit **this** route. Nothing is wrong with the credential; the answer will not change until the role does. |
| `503` `snapshot_unavailable` | No snapshot loaded yet, so no identity can be resolved. Retry per `Retry-After`. |
| `404` | The route is disabled by an env flag (or genuinely does not exist). Deliberately indistinguishable — a disabled capability is invisible rather than advertised. |

Both `401` and `403` are described in the [OpenAPI spec](#openapi-spec).

### What each route requires

Every route requires `bridge:read` or `bridge:write` — the capability of using the bridge at all
— **plus** the permission for the subject it actually exposes. All of them, not any of them:

| Route | Requires |
| --- | --- |
| `GET /health`, `/api/v1`, `/api/v1/openapi.json`, `/api/v1/$metadata`, `/api/v1/health`, `/api/v1/events`, `/api/v1/scale/*`, `/api/v1/odata`, `/api/v1/odata/$metadata` | `bridge:read` |
| `GET /search`, `/where`, `/metrics`, `/api/v1/{search,where,items,items.csv,capabilities,status}`, `/api/v1/odata/items…` | `bridge:read` + `items:read` |
| `GET /api/v1/locations…`, `/api/v1/odata/locations…` | `bridge:read` + `locations:read` |
| `GET /api/v1/categories…`, `/api/v1/odata/categories…` | `bridge:read` + `categories:read` |
| `GET /api/v1/calendar.ics` | `bridge:read` + `bookings:read` |
| `GET /api/v1/activity.{rss,atom,json}` | `bridge:read` + `audit:view` |
| `GET /api/v1/webhooks/deliveries` | `bridge:read` + `settings:read` |
| `POST /api/v1/webhooks/test` | `bridge:write` + `settings:write` |
| `POST /api/v1/items/{id}/adjust-quantity` \| `/adjust-gauge` \| `/transfer-stock` | `bridge:write` + `stock:write` |
| `POST /api/v1/items/{id}/check-out` \| `/check-in` | `bridge:write` + `checkouts:write` |
| `POST /api/v1/snapshot` | `bridge:write` + `sync:write` |

A [`HEAD`](#head-requests) requires exactly what the `GET` of the same route requires.

A few of these are deliberate rather than obvious. The **calendar** feed publishes asset
bookings, so it is gated on `bookings:read`, not `items:read`. The **syndication feeds** publish
the Activity Ledger — the audit trail — so they need `audit:view`, which is what makes "only
some people may read the history" expressible at all. The **stock** endpoints need
`stock:write` rather than `items:write`, because changing how much there is of something — or
where it is — is not editing the item record. **Lending** is a subject of its own: the app asks a
user for `checkouts:write` to check something out, so the bridge asks the same rather than letting
a stock-only token open loans. (Checking out to a *name* creates the contact if there is no match,
exactly as the app does for a `checkouts:write` holder, so no extra `contacts:write` is demanded —
that would lock the built-in Stocker role out of lending entirely.) The **OData service** is the
same reads under a different envelope, so each of its entity sets needs exactly what its REST
twin needs — `/api/v1/odata` is never the cheaper door.

> **ℹ️ The MCP stdio server carries no credential at all.** Its trust boundary is the OS process
> (see [MCP server](#mcp-server-for-llmagent-tools)), so there is no token to resolve and no
> identity to enforce; its writes are attributed to the **System** user. Anything able to launch
> it with the write flag set can adjust stock and lend items out — configure it accordingly.

---

## Data sources: JSON snapshot or raw `.sqlite`

The bridge can hydrate its headless database from **either** of the two paths the PWA already
exports the data through — point `ITEMGUBBINS_SNAPSHOT_PATH` at whichever you have, and the bridge
auto-detects which it is (by file extension, with a SQLite magic-byte sniff for an ambiguous
name):

| Source | What it is | When to use it |
| --- | --- | --- |
| **JSON snapshot** (`itemgubbins-sync.json`) | The versioned-JSON the Phase 7 FS-Access **sync** writes to a shared folder — cross-device by design. | The default and recommended source: it is the sync channel the PWA reads back, so it also supports the opt-in [limited writes](#limited-writes-opt-in) and [snapshot push](#snapshot-push-opt-in). |
| **Raw `.sqlite` export** (`*.sqlite` / `*.db`) | The whole database file, written by the app's raw DB export (Safe-Mode rescue / "export database"). | For a user who exports the raw DB rather than enabling FS-Access sync. **Read-only** — see below. |

> **Browser note.** The "Local folder" sync that writes `itemgubbins-sync.json` relies on the
> File System Access API, which is **Chromium-only** (Chrome / Edge / Opera). On **Firefox** or
> **Safari** folder sync is unavailable — use the [snapshot push](#snapshot-push-opt-in) flow,
> or point the bridge at a raw `.sqlite` export instead.

Everything downstream — the [query core](#http-api-read-only), the [`/api/v1`](#versioned-rest-api-apiv1)
surface, the [MCP server](#mcp-server-for-llmagent-tools), and the auto-re-hydrating watcher —
is **identical** regardless of source; only this front-end differs. The app's *own* repositories
and the single `parseASTtoSQL` run over the hydrated DB either way, so answers match the app.

How the raw `.sqlite` path works (and why it is safe):

- **A private copy is opened, never your file.** The bridge copies the export to a temp
  directory and opens *that*, so it never locks or mutates your export, and any SQLite
  `-journal`/`-wal` sidecars stay in temp. The copy is deleted when the source is re-hydrated or
  the bridge stops.
- **Migrations run, idempotently.** The bridge runs the app's migration engine on the copy to bring
  an older export up to the current schema (materialising FTS5 / triggers / derived tables if the
  export predates them) — exactly as the PWA does when it opens the database.
- **An export the bridge cannot read is refused, not served.** Two cases: one from a **newer** build
  than the bridge understands (mirroring the JSON path's version guard), and one built from a
  **different revision of the pre-release baseline**. While itemGubbins is pre-release, every schema
  change is folded into the baseline rather than added as a new schema version, so the version
  number alone cannot tell two revisions apart — the bridge compares the baseline fingerprint the
  database itself records, exactly as the app does when it opens yours. Either way it stops with a
  message telling you to re-export from the matching version of itemGubbins, or update the bridge,
  rather than starting up and then failing request by request.
- **The watcher re-hydrates a `.sqlite` source by re-copying** when the file changes, with the
  same atomic swap (build the new driver to completion, swap, then discard the old copy).
- **Writes are refused for a raw `.sqlite` source.** The opt-in [limited writes](#limited-writes-opt-in)
  round-trip a change back through the PWA's sync channel by rewriting `itemgubbins-sync.json`. A raw
  `.sqlite` export has no such channel (the PWA never reads the exported `.sqlite` back), so a
  write there would silently drift or be lost. With a `.sqlite` source the write endpoints stay
  `404` **even if `ITEMGUBBINS_BRIDGE_ALLOW_WRITES=on`** (logged at startup); use a JSON sync snapshot
  to enable writes.
- **Images are irrelevant to the read path.** Full-resolution image bytes are OPFS *files* pointed
  to by `item_images.full_res_opfs_path`; they are in neither the JSON snapshot nor the raw
  `.sqlite` (the DB holds only a tiny thumbnail blob and the path). Nothing in the read path
  dereferences an image, so textual answers are unaffected.

---

## HTTP API (read-only)

All endpoints are **reads** and require an [API token](#identities--permissions). The contract is stable —
the Home Assistant integration depends on it.

These three unversioned paths are **permanent, stable aliases** of their `/api/v1`
equivalents (see [the versioned API](#versioned-rest-api-apiv1) below) — they return
byte-for-byte identical success bodies, so existing consumers keep working unchanged:

| Endpoint (alias of) | Returns |
| --- | --- |
| `GET /health` (`/api/v1/health`) | `{ ok, bridgeId, itemCount, snapshotGeneratedAt, … }` — liveness, [which bridge answered](#the-bridges-stable-identity), a cheap snapshot summary and [snapshot freshness](#snapshot-freshness-and-health). |
| `GET /search?q=<query>&limit=<n>` (`/api/v1/search`) | `{ query, matches: ItemMatch[] }` — compact item DTOs (`id`, `name`, `quantity`, `locationName`, `mpn`, `manufacturer`). `limit` is clamped to `[1, 25]`. |
| `GET /where?q=<query>` (`/api/v1/where`) | `{ query, matches: WhereIsMatch[], spoken }` — per-location breakdown plus one spoken British-English sentence for a voice assistant. |

Status codes: `401` (missing/unknown/revoked token), `403` (valid token, but the owner's role
does not permit that route — see [Identities & permissions](#identities--permissions)), `400`
(missing or over-long `q`, max 200 chars),
`404` (unknown path), `405` (a method other than `GET`, `HEAD` or `OPTIONS` — see
[HEAD requests](#head-requests)), `429` (rate-limited — see [below](#rate-limiting)),
`503` (no snapshot loaded yet — so no identity can be resolved either — with a `Retry-After`),
`500` (generic — never leaks
internals). A `POST` that declares a `Content-Type` other than `application/json` is
refused with `415` rather than having its body read as JSON. `q` accepts the
app's full search grammar (`field:value`, `cap:key>n`, `AND`/`OR`/parentheses) as well as a
casual phrase like `M3 screws`. The unversioned paths keep a flat `{ "error": "<message>" }`
body; the versioned API uses the structured envelope described next.

### HEAD requests

Every read answers `HEAD` as well as `GET` (RFC 9110 §9.1). The response is the one the `GET`
would have produced — same status, same headers, including the `Content-Length` of the content
that was withheld — with no body. Nothing else differs: the same token, permissions and rate
limit apply, so a `HEAD` of a route your role cannot reach is still a `403`.

That matters for **subscription clients**: Outlook and several CalDAV/webcal apps `HEAD` a
[calendar subscription](#calendar-subscription) URL to test it before they will accept a
subscription, and feed readers probe the [syndication feeds](#feeds--metrics) the same way — the
`Content-Length` tells them whether anything changed before they spend a download on it. A probe
may also carry the validators from a previous response and get a `304` back; see
[Conditional requests](#conditional-requests-etag--304).

The exceptions are the two streaming endpoints — the [SSE event stream](#sse-event-stream) and
[`/api/v1/scale/stream`](#watching-a-scale-live). A `HEAD` of either reports the media type the
stream serves and returns immediately rather than opening a stream. It carries no `Content-Length`
(the content is unbounded), and never the `429` a `GET` gives when the concurrent-stream cap is
reached — a probe takes no slot, so it reports the endpoint, not the queue. A `HEAD` of the scale
stream needs no `entity_id` either: a probe asks whether the endpoint exists, not whether one
particular sensor can be watched.

### The bridge's stable identity

`GET /health` also reports **`bridgeId`** — a short identifier for *this bridge*, which does **not**
change when its address does. A consumer that keys on `host:port` cannot tell "the bridge I already
know, on a new DHCP lease" from "a second bridge", and gets that wrong in the worst way: it keeps
retrying the dead address while offering the live one as something new. The id is what lets it
follow the bridge instead.

Where it comes from, in order:

1. **`ITEMGUBBINS_BRIDGE_ID`**, if you set one. Pin it when the identity has to survive a move to
   different hardware.
2. The **`bridge-id` file** in the bridge's working directory (`ITEMGUBBINS_BRIDGE_ID_FILE` to relocate
   it) — written on first start and read on every start after that. This is the ordinary case and
   needs no configuration.
3. If that file cannot be written (a read-only filesystem), a value **derived from the machine's
   name and port**, with a warning saying so. It is stable across restarts — which is the property
   that matters — but it moves with the machine, so pin `ITEMGUBBINS_BRIDGE_ID` if that matters to you.

The same value is advertised as the `id=` [TXT entry](#mdns--zeroconf-discovery), because a
discovering consumer has no token yet and so cannot ask `/health` anything.

> **It is not a credential.** The id says *which* bridge you are talking to; it grants nothing, is
> advertised unauthenticated over mDNS by design, and reveals nothing about the inventory. A bridge
> with no identity to report answers `bridgeId: null`, and a consumer falls back to its address.

The two **shipped deployment recipes already point it somewhere writable and persistent**, because
neither could otherwise save it: [`itemgubbins-bridge.service`](itemgubbins-bridge.service) uses
`StateDirectory=` (`/var/lib/itemgubbins-bridge/bridge-id`) since `ProtectSystem=strict` makes the
checkout read-only, and the [`Dockerfile`](Dockerfile) uses `/state/bridge-id` since the image's
source is root-owned and the bridge runs unprivileged. **Mount a volume at `/state`** (as
`docker-compose.yml` does) so a *recreated* container keeps its identity — without one it mints a
fresh id and looks like a new bridge.

### Snapshot freshness and health

The bridge re-reads the snapshot whenever the app writes a new one. If that re-read fails —
the file is briefly absent, half-written, corrupt, or unreadable — the **last good snapshot
stays live** so reads keep working. That is the right trade-off for availability, but it means
the bridge can be answering from data that is out of date, so `/health` says so:

| Field | Meaning |
| --- | --- |
| `ok` | `false` once the snapshot is stale. **This is a data verdict, not liveness** — treat `false` as "don't trust these numbers". |
| `snapshotStale` | Reloads have failed enough times in a row to call the served data stale. |
| `reloadFailures` | Consecutive failed reloads since the last successful one. |
| `lastReloadError` | Why the most recent reload failed (paths removed), or `null`. |
| `lastReloadErrorAt` | When it failed, or `null`. |
| `lastReloadAt` | When the served snapshot was last loaded successfully, or `null`. |

The status stays `200` — the bridge is up and this is a successful health *report*. (A bridge
that has never loaded a snapshot at all still answers `503`.) A single failure is normal — a
snapshot is not written atomically, so catching one mid-write happens and self-heals — which is
why the verdict needs a few in a row. The threshold is `ITEMGUBBINS_BRIDGE_STALE_AFTER_FAILURES`
(default `3`); set it to `0` to keep the counters but never flip `ok`.

Consumers that poll `/health` — a Home Assistant availability template, a dashboard, a monitor
— should key off `ok` so they degrade to *unavailable* rather than displaying confidently stale
stock levels.

The same verdict rides every **authenticated** response as an `X-ItemGubbins-Snapshot-Stale: true|false`
header, so a consumer of `/search`, `/where`, `/metrics` or any `/api/v1` read learns the data is
stale at the point it reads it — no separate `/health` poll needed. The header carries the boolean
only; the counters above stay on `/health`. It is stamped only *after* the auth/permission gates (so
it is never disclosed to an unauthenticated caller) and is named in `Access-Control-Expose-Headers`,
so a cross-origin browser (the PWA is almost always a different origin) is allowed to read it back.

The same staleness is also surfaced over [MQTT](#mqtt-publishing) (a dedicated
`snapshot/state` topic and a Home Assistant *Snapshot stale* binary sensor) and to the
[MCP tools](#mcp-model-context-protocol), so an assistant caveats a stale count rather than
presenting it as current.

---

## Versioned REST API (`/api/v1`)

For **any** application (not just Home Assistant), the bridge exposes a versioned, documented,
read-only REST API under `/api/v1`. It is **purely additive** — it does not change or replace
the three paths above — and is described by a committed [OpenAPI 3 spec](#openapi-spec).
Same auth ([per-user API token](#identities--permissions)) and same per-IP
[rate limit](#rate-limiting) as everything else;
every endpoint is a **`GET`** (or [`HEAD`](#head-requests)) and strictly read-only.

### Conventions

- **List** endpoints return `{ "data": [ … ], "pagination": { limit, offset, count, hasMore } }`.
- **Single-resource** endpoints return the resource object directly.
- **Pagination** is offset/limit: `?limit=` is clamped to `[1, 100]` (default `50`); `?offset=`
  is `≥ 0` (default `0`). `hasMore` is true whenever a *full* page came back (so it may be a
  benign `true` on an exact-boundary last page — fetch the next page to confirm).
- **Errors** use a structured, machine-readable envelope:
  `{ "error": { "code": "not_found", "message": "…" } }`. Codes: `bad_request`,
  `unauthorized`, `forbidden`, `not_found`, `method_not_allowed`, `unsupported_media_type`,
  `too_many_requests`, `conflict`, `snapshot_unavailable`, `unprocessable`, `payload_too_large`,
  `internal_error`, plus — on the opt-in Home Assistant reads only — `scale_unavailable`,
  `scale_not_a_number`, `home_assistant_unreachable`, `home_assistant_unauthorised` and
  `home_assistant_error`. The [spec](#openapi-spec) publishes the same list, generated from
  the codes the bridge can actually send.
- **Field selection** — the item endpoints accept `fields` (return only the named fields) and
  `include` (add extended fields on top of the default payload). See
  [Field selection & extended fields](#field-selection--extended-fields) below.
- **OData-style options** — the item endpoints also accept a convenience subset of the OData
  query options (`$select`, `$expand`, `$top`, `$skip`, `$orderby`, `$filter`, `$count`,
  `$search`), plus an `/items/$count` path. See
  [OData-style query options](#odata-style-query-options) below. For an OData *client*, use the
  [OData v4 service](#odata-v4-service-apiv1odata) at `/api/v1/odata`.
- All ids are the app's stable record ids; timestamps are UNIX-ms integers (as stored).

### Endpoints

| Endpoint | Returns |
| --- | --- |
| `GET /api/v1` | A small discovery index (API version, the `bridge` build block, and the endpoint list). See [Updating the bridge](#updating-the-bridge). |
| `GET /api/v1/openapi.json` | This API's OpenAPI 3 document. |
| `GET /api/v1/odata` | The [OData v4 service](#odata-v4-service-apiv1odata) root — service document, `$metadata`, and the entity sets in the OData JSON envelope, for Excel / Power BI / OData clients. |
| `GET /api/v1/$metadata` | `301` to `/api/v1/odata/$metadata` (the CSDL moved with the service). |
| `GET /api/v1/items/$count` | The count of matching items as a bare `text/plain` integer (honours `$filter`/`$search`). |
| `GET /api/v1/items.csv` | A spreadsheet-friendly CSV of the matching items (refreshable pull for Excel/Power BI). See [CSV export](#csv-export). |
| `GET /api/v1/calendar.ics` | A read-only iCalendar feed of itemGubbins' time-bearing facts (loan due-backs, bookings, maintenance, warranty) that any calendar app can **subscribe** to. See [Calendar subscription](#calendar-subscription). |
| `GET /api/v1/activity.rss` (`.atom`, `.json`) | A read-only syndication feed of the recent activity log (RSS 2.0 / Atom 1.0 / JSON Feed 1.1) any feed reader can **subscribe** to. See [Feeds & metrics](#feeds--metrics). |
| `GET /metrics` | A Prometheus/OpenMetrics text exposition of the aggregate inventory counts (root path, not under `/api/v1`). See [Feeds & metrics](#feeds--metrics). |
| `GET /api/v1/health` | `{ ok, itemCount, snapshotGeneratedAt, … }` (alias of `/health`; see [snapshot freshness](#snapshot-freshness-and-health)). |
| `GET /api/v1/status` | `{ statuses: { "low-stock": n, … }, snapshotGeneratedAt }` — how many active items match each attention status. See [Inventory status counts](#inventory-status-counts). |
| `GET /api/v1/search?q=&limit=&fields=&include=` | Relevance search, top-N (limit `[1, 25]`, default 5) — not paginated. Alias of `/search`. Supports [field selection](#field-selection--extended-fields). |
| `GET /api/v1/where?q=` | "Where is X?" with per-location breakdown + spoken sentence. Alias of `/where`. |
| `GET /api/v1/items?limit=&offset=&location=&category=&includeInactive=&fields=&include=&$orderby=&$filter=` | Paginated item summaries (`ItemSummary`). Supports [field selection](#field-selection--extended-fields) and [OData-style options](#odata-style-query-options) (`$orderby`, `$filter`, …). |
| `GET /api/v1/items/{id}?fields=&include=` | One item with `placements`, `capabilities` and `tags` (`ItemDetail`); `404` if unknown. Supports [field selection](#field-selection--extended-fields), including `include=fields` for [custom-field values](#custom-field-values-includefields). |
| `GET /api/v1/locations?limit=&offset=&fields=&include=` | Paginated locations with live item counts (`Location`). `include=fields` adds each location's [custom-field values](#custom-field-values-includefields). |
| `GET /api/v1/locations/{id}?fields=&include=` | One location; `404` if unknown. `include=fields` adds its [custom-field values](#custom-field-values-includefields). |
| `GET /api/v1/categories?limit=&offset=` | Paginated categories with field counts (`CategorySummary`). |
| `GET /api/v1/categories/{id}` | One category with its custom-field schema (`CategoryDetail`); `404` if unknown. |
| `GET /api/v1/capabilities?limit=&offset=` | The distinct, queryable capability vocabulary (`CapabilityKey`) — the keys you can filter on with `cap:<key>`. |
| `GET /api/v1/events` | **Opt-in** read-only SSE stream of change events (`ITEMGUBBINS_BRIDGE_EVENTS=on`); `404` when off. See [Events, webhooks & SSE](#events-webhooks--sse-opt-in). |
| `GET /api/v1/webhooks/deliveries?since=&limit=` | **Opt-in** read-only log of recent webhook delivery outcomes (`ITEMGUBBINS_BRIDGE_WEBHOOKS=on`); `404` when off. See [the delivery log](#get-apiv1webhooksdeliveries--the-delivery-log). |

Search is the **relevance** endpoint (top-N, capped at 25 for voice safety); to **browse all
items** with pagination use `GET /api/v1/items`. Every read flows through the app's own
repositories and the single parameterised `parseASTtoSQL` — no bespoke SQL, no write path.

### Inventory status counts

`GET /api/v1/status` answers "does anything need attention, and how much of it?" in one small
response — the counts behind a dashboard tile or a Home Assistant binary sensor:

```json
{
  "statuses": {
    "low-stock": 3,
    "out-of-stock": 1,
    "on-order": 0,
    "expiring": 2,
    "warranty": 0,
    "on-loan": 4,
    "overdue": 1,
    "maintenance-due": 0
  },
  "snapshotGeneratedAt": "2025-06-27T06:13:20.000Z"
}
```

These are the **same** counts the app's own inventory filter chips show: each status is counted
through the app's own predicate, in a single pass over `items`, so a scraped figure can never
drift from what the app displays. "Low" and "out of stock" mean here exactly what they mean to
`/metrics` and the `item.low_stock` events — same thresholds, the same whole-inventory count, and
a drift test holds the SQL and in-memory definitions to the same answer. Every status is **always**
present — a status matching nothing is a `0`, never a missing key — so a client never has to
distinguish "none" from "not reported".

Aggregates only: how many items match each status, and nothing about *which* items, so no loan,
order or schedule detail is disclosed. It is deliberately separate from `/health`, which stays a
cheap liveness probe; these counts come from a scan of the inventory, and only change when the
served snapshot does — so poll them on a slow interval.

### Examples

```bash
TOKEN=<YOUR_TOKEN>          # minted in the app: Users -> an account -> API tokens
BASE=http://127.0.0.1:8787/api/v1

curl -H "Authorization: Bearer $TOKEN" "$BASE"                       # discovery index
curl -H "Authorization: Bearer $TOKEN" "$BASE/items?limit=2"         # first page of items
curl -H "Authorization: Bearer $TOKEN" "$BASE/items/item-esp32"      # one item + detail
curl -H "Authorization: Bearer $TOKEN" "$BASE/locations"             # browse locations
curl -H "Authorization: Bearer $TOKEN" "$BASE/categories/cat-electronics"
curl -H "Authorization: Bearer $TOKEN" "$BASE/capabilities"          # the cap: vocabulary
curl -H "Authorization: Bearer $TOKEN" "$BASE/openapi.json"          # the spec
```

(Ids such as `item-esp32` / `cat-electronics` above are from the synthetic test fixture.) Each of
these needs `items:read` / `locations:read` / `categories:read` as appropriate — a token whose
owner lacks one gets a `403` for that route and keeps working for the rest.

### Field selection & extended fields

The item endpoints (`/search`, `/items`, `/items/{id}`) let a caller **shape the response** with
two optional, composable query parameters — so an integration fetches *exactly* the data it needs
and nothing more. Both are also available on the MCP `itemgubbins_search` and `itemgubbins_get_item`
[tools](#tools).

| Parameter | Meaning | Example |
| --- | --- | --- |
| `fields` | **Sparse fieldset (projection).** A comma-separated list; the response contains **only** these fields. Naming an extended field opts it in — so you can ask for just the price. One level of nesting is supported for the array fields via a dotted path. | `?fields=name,unitCost` → `{ name, unitCost }` |
| `include` | **Field expansion.** A comma-separated list of extended fields (or named groups) **added on top** of the default payload. | `?include=capabilities,notes` |

- **"Just the price of M3 screws"** — `GET /api/v1/search?q=M3%20screw&fields=name,unitCost`
  returns each match as `{ "name": …, "unitCost": … }` and nothing else.
- **"More information, if available"** — `GET /api/v1/items/item-esp32?include=all` returns the
  full detail payload plus every extended field the app stores (owner's notes, lifecycle, reorder
  policy, operational metadata, the gauge, …).
- **Nested projection** — `GET /api/v1/items/item-esp32?fields=name,placements.quantity` returns
  `{ "name": …, "placements": [ { "quantity": … }, … ] }`.

**Default field set** (returned when neither parameter is given — unchanged from before):

| Endpoint | Default fields |
| --- | --- |
| `/search` | `id, name, quantity, locationId, locationName, mpn, manufacturer` (`ItemMatch`) |
| `/items` | the above + `isUnlimited, categoryId, trackingMode, isActive` (`ItemSummary`) |
| `/items/{id}` | the `ItemSummary` fields + `description, categoryName, unitCost, condition, serialNumber, serialNo, parentId, expiryDate, batchNumber, lotNumber, createdAt, updatedAt, placements, capabilities, tags` (`ItemDetail`) |

> **Unlimited supply.** An item marked _unlimited_ (an effectively infinite source — tap water,
> mains air) reports `isUnlimited: true` and its `quantity` as **`null`** (JSON has no `Infinity`);
> in the CSV export its quantity cell is left blank.

**Full field vocabulary** (nameable in `fields`, or in `include` when extended): `id`, `name`,
`quantity`, `isUnlimited`, `locationId`, `locationName`, `categoryId`, `categoryName`, `mpn`, `manufacturer`,
`trackingMode`, `isActive`, `description`, `notes`, `condition`, `barcode`, `isFavourite`,
`serialNumber`, `serialNo`, `parentId`,
`unitCost`, `purchasePrice`, `currentValue`, `weight`, `width`, `height`, `depth`,
`expiryDate`, `batchNumber`, `lotNumber`, `acquiredAt`,
`warrantyExpiresAt`, `depreciationMonths`, `deadStockMode`, `reorderPoint`, `reorderGaugePercent`, `reorderQty`,
`operationalMetadata`, `gauge`, `createdAt`, `updatedAt`, `placements` (nestable:
`locationId, locationName, quantity`), `capabilities` (nestable: `key, valueNum, valueText, weight`),
`tags` (a flat array of tag **names**, so not nestable), `fieldValues` (nestable:
`name, fieldType, value, source, inheritedFrom` — see
[Custom-field values](#custom-field-values-includefields)).

**Include groups** (aliases usable in `include`): `relations` (placements + capabilities +
categoryName + tags), `pricing` (unitCost + purchasePrice + currentValue), `lifecycle` (acquiredAt +
warrantyExpiresAt + purchasePrice + depreciationMonths), `reorder` (the three reorder fields),
`timestamps` (createdAt + updatedAt), `fields` (fieldValues), and `all` (every extended field).

An unknown field or include name is a `400 bad_request` whose message lists the valid vocabulary;
an over-long selection is likewise rejected. Relational fields are resolved **lazily** — a
projection that doesn't select `placements`/`capabilities`/`tags`/`categoryName` never incurs their
extra read. The unversioned `/search` and `/where` aliases are deliberately **frozen** (no field
selection) so their long-standing contract never changes; use the `/api/v1` twins for shaping.

```bash
curl -H "Authorization: Bearer $TOKEN" "$BASE/search?q=M3%20screw&fields=name,unitCost"
curl -H "Authorization: Bearer $TOKEN" "$BASE/items/item-esp32?include=all"
curl -H "Authorization: Bearer $TOKEN" "$BASE/items?fields=id,name,quantity"
```

### Tags (`include=tags`)

itemGubbins lets you tag items freely (`fragile`, `workshop`, `expo-2026`). Those tags come back as a
flat array of **names** on the item endpoints, ordered by name:

```bash
curl -H "Authorization: Bearer $TOKEN" "$BASE/items/item-esp32"           # tags are in the detail payload
curl -H "Authorization: Bearer $TOKEN" "$BASE/items?include=tags"         # add them to a list
curl -H "Authorization: Bearer $TOKEN" "$BASE/items?\$filter=tag eq 'fragile'&\$select=id,name,tags"
```

```json
{ "id": "item-esp32", "name": "ESP32 Dev Board", "tags": ["fragile", "workshop"] }
```

A tag **is** its name — the dictionary is keyed by it, case-insensitively — so a value here can be
fed straight back into a `$filter` as `tag eq '<name>'`. They are the item's *own* tags: a tag on
its location is a property of that location, exactly as the app's own search reads it. An untagged
item reports `[]`, never a missing field.

> **ℹ️ Note** `tags` is part of the `/items/{id}` **default** payload (beside `placements` and
> `capabilities`) but opt-in on the list endpoints, where reading the join for every row would be a
> cost you didn't ask for. Use `include=tags` (or `include=relations`) there.

### Custom-field values (`include=fields`)

itemGubbins lets you define your own **custom fields** in the app and record values for them against
items *and* locations — a supplier reference, a datasheet URL, a shelf's label code, the entity id
of the light above a bin. `include=fields` exposes those values over the API, **read-only**, so an
integration can act on metadata you maintain in the app rather than in a parallel table of its own.

It works on the item endpoints (`/search`, `/items`, `/items/{id}`) and the location endpoints
(`/locations`, `/locations/{id}`), and adds a `fieldValues` array:

```bash
curl -H "Authorization: Bearer $TOKEN" "$BASE/items/item-esp32?include=fields"
curl -H "Authorization: Bearer $TOKEN" "$BASE/locations?include=fields"
curl -H "Authorization: Bearer $TOKEN" "$BASE/locations/loc-shelf-2?fields=id,name,fieldValues"
```

On an **item**, each entry is `{ name, fieldType, value, source, inheritedFrom }`:

```json
{
  "name": "Indicator Entity",
  "fieldType": "TEXT",
  "value": "light.shelf_two",
  "source": "inherited",
  "inheritedFrom": { "locationId": "loc-shelf-2", "locationName": "Shelf 2" }
}
```

`source` is `stored` (set on the item itself), `inherited` (taken from the nearest ancestor
location offering the field) or `default` (the field's default value), and `inheritedFrom` names
the location an inherited value came from. Inheritance is resolved by the app's own rules, so an
item reads exactly what you see on its detail screen.

On a **location**, each entry is `{ name, fieldType, value, isInheritable }` — the values the
location holds, with `isInheritable` showing whether it offers that value to the items stored
beneath it.

> **ℹ️ Note** Fields with no value are omitted, values are always returned as text (as the app
> stores them), and `fieldValues` never appears unless you ask for it — the default payloads are
> unchanged.

### OData-style query options

For callers already fluent in **OData**, the item endpoints accept a small, familiar subset of
the OData v4 query options. This is a **convenience alias layer** on the plain REST endpoints:
they keep the `{ data, pagination }` envelope, so `$top` and `$filter` are just friendlier
spellings of `limit` and a search. It adds **no dependency** and ships **nothing** to the PWA.

> **If you want to point an OData *client* at the bridge — Excel, Power Query, Power BI,
> `Simple.OData.Client` — use the [OData v4 service](#odata-v4-service-apiv1odata) at
> `/api/v1/odata` instead.** It speaks the protocol, not just the dialect: a service document, the
> `{ "@odata.context", "value" }` JSON envelope and the `OData-Version` header those tools require.
> The options below are for hand-written HTTP calls against the plain endpoints.

| Option | Maps to | Notes |
| --- | --- | --- |
| `$select` | `fields` | Sparse fieldset (projection). |
| `$expand` | `include` | Field expansion. |
| `$top` | `limit` | Page size / result cap. |
| `$skip` | `offset` | Row offset (list endpoints). |
| `$orderby` | *(new)* | Sort — see below. |
| `$filter` | *(new)* | Constrained boolean filter — see below. |
| `$count` | *(new)* | `$count=true` adds the grand total as `pagination.total`. |
| `$search` | *(new)* | Free-text (FTS) match across `name`, `description`, `notes`, `mpn`, `manufacturer`, `barcode`, `serialNumber`. |

Each `$`-prefixed option is an **alias** of its plain REST name and **wins** when both are given
(`?$top=5&limit=9` ⇒ 5). `$select`/`$expand`/`$top` work on `/search`, `/items` and `/items/{id}`;
`$skip`, `$orderby`, `$filter`, `$count` and `$search` apply to the `/items` list.

There is also one dedicated path:

- **`GET /api/v1/items/$count`** — the OData inline-count path: the total number of matching items
  as a bare `text/plain` integer (honouring `$filter`/`$search`/`location`/`category`).

(`GET /api/v1/$metadata` used to serve the CSDL from here. It now **redirects (`301`)** to
[`/api/v1/odata/$metadata`](#odata-v4-service-apiv1odata) — a CSDL is only actionable from the
service root whose entity sets it declares, so the document moved with the service.)

**`$orderby`** — a comma-separated list of `<field> [asc|desc]` terms (direction defaults to
`asc`). Sortable fields: `name`, `quantity`, `unitCost`, `mpn`, `manufacturer`, `createdAt`,
`updatedAt`, `serialNo`. NULLs sort last regardless of direction, and ties break on `id` so
pagination is stable. An unknown field is a `400`.

**`$filter`** — a **constrained** boolean filter that is compiled to the app's own search AST and
run through the single parameterised `parseASTtoSQL` (so it can never drift from the app's search
semantics and has no injection surface — it is **never** bespoke SQL). Supported subset:

- comparisons: `eq`, `ne`, `gt`, `lt` (e.g. `quantity gt 10`, `name eq 'M3 Bolt'`)
- the `contains(field, 'text')` function — a **substring** match, exactly as
  [OData URL Conventions §5.1.1.8](https://docs.oasis-open.org/odata/odata/v4.01/odata-v4.01-part2-url-conventions.html#_Toc31361024)
  defines it: true when the text appears anywhere in the field, mid-word included.
  `contains(name,'olt')` finds "M3 Bolt", and `contains(name,'M3 Bo')` matches that exact run of
  characters rather than two separate words. Case is ignored for ASCII, the same fold `eq` uses
  on these fields
- boolean composition with `and`, `or`, `not`, and parentheses
- literals: single-quoted strings (`''` escapes a quote), numbers, `true`/`false`
- filterable fields: **every scalar field the app's own search can filter on**, plus tags — so no
  *column* you can search on in itemGubbins is unreachable here. (The app's `cap:<key>` and
  `field:<name>` predicates, over parametric capabilities and custom fields, have no `$filter`
  spelling; read those with `include=capabilities` / `include=fields` instead.) Field names are
  case-insensitive, and each is accepted by the app's short name *and* the camel-cased property
  name the read model publishes:

  | Kind | Fields |
  | --- | --- |
  | Text (substring `contains`) | `name`, `description`, `notes`, `mpn`, `manufacturer`, `barcode`, `serialNumber` (`serial`) |
  | Ids (exact match) | `categoryId` (`category`), `locationId` (`location`) |
  | Numbers | `quantity`, `weight` (grams), `width`/`height`/`depth` (mm), `reorderPoint` (`reorder`) |
  | Flags | `isFavourite` (`favourite`), `isActive` (`active`) |
  | Enums | `condition`, `trackingMode` (`tracking`), `deadStockMode` (`deadstock`) |
  | Dates (quoted `'YYYY-MM-DD'`) | `expiryDate` (`expiry`), `warrantyExpiresAt` (`warranty`) |
  | Money (major units) | `unitCost` (`cost`), `purchasePrice` (`price`), `currentValue` (`value`) |
  | Tags | `tags` (`tag`) |

  Weight and the dimensions are compared in their canonical units (grams, millimetres), not your
  display units, and money in the base currency's **major** units — `unitCost gt 10` is ten
  pounds/dollars, not ten of the micro-units the column stores. A date must be a *quoted*
  `'YYYY-MM-DD'`: this subset has no unquoted `Edm.Date` literal.

  Every filterable field is also **readable**, so a query can always return what it filtered by —
  under the spelling that matches its JSON property name (the unparenthesised one above), which is
  what `fields`/`$select` takes. The parenthesised names are the app's own search aliases and are
  accepted by `$filter` only: it is `$filter=unitCost gt 10` *or* `$filter=cost gt 10`, but always
  `$select=unitCost`. A test enforces that pairing, so a filterable field can never be one you
  cannot read back.

  `tag` compares against a tag **name** and matches when **any** of the item's tags does, so
  `tag eq 'fragile'` finds that exact tag (case-insensitively) and `contains(tag,'expo')` any tag
  containing "expo". Combine it with `not` for the absence: `not (tag eq 'fragile')`. There are no
  lambdas here, so `tags/any(…)` is not the spelling.

Anything outside the subset (`ge`/`le`, `startswith`/`endswith`, arithmetic, lambdas, an unknown
field) is a `400` naming what *is* supported, as is an operator a field doesn't accept (ordering
comparisons on a text column, say). When `$filter` is present it is the sole row filter, so the
`location`/`category`/`$search` query params are ignored.

> **ℹ️ Note** `contains()` is a literal substring scan, so it is **not** served by the full-text
> index — on a very large catalogue it is slower than `$search`, which is. That is a deliberate
> trade: `contains()` means what OData says it means, and if you want the fast, whole-word match,
> `$search=bolt` is the parameter for it. The two differ in more than speed — `$search` matches
> whole-word prefixes across all the indexed columns at once and folds case for accented letters
> too, while `contains(name,'olt')` picks out that run of characters wherever it sits, in one
> named field, folding case for ASCII only. So `contains(name,'écran')` will not find "Écran",
> though `$search=écran` will.

`not` binds to the single term or bracket that follows it, and `ne` is simply `not … eq …`. Both
inherit the app's reading of absence on the nullable fields: `manufacturer ne 'Acme'` **includes**
rows with no manufacturer recorded, because "not made by Acme" is what the question means — strict
OData three-valued logic would drop them instead.

**`$count`** — `$count=true` computes the grand total of matching rows across *all* pages and
returns it as `pagination.total` alongside the page (it costs one extra `COUNT` query, so it is
opt-in). For just the number, hit the dedicated `/items/$count` path instead.

**`$search`** — a free-text match over the FTS5-indexed item columns (`name`, `description`,
`notes`, `mpn`, `manufacturer`, `barcode`, `serialNumber`), the same backend the app's own search
uses. It matches whole-word prefixes across all of them at once, which is what makes it the fast
counterpart to `contains()` above. It combines with `location` / `category`; it is ignored when
`$filter` is set (which is then the sole filter).

```bash
# Sort by quantity, biggest first, top 5:
curl -H "Authorization: Bearer $TOKEN" "$BASE/items?\$orderby=quantity desc&\$top=5"

# Everything with more than ten in stock whose name contains "bolt", names only, with the total:
curl -H "Authorization: Bearer $TOKEN" \
  "$BASE/items?\$filter=quantity gt 10 and contains(name,'bolt')&\$select=name&\$count=true"

# A barcode (GTIN) lookup, and everything tagged "fragile" that isn't a favourite:
curl -H "Authorization: Bearer $TOKEN" "$BASE/items?\$filter=barcode eq '5012345678900'"
curl -H "Authorization: Bearer $TOKEN" \
  "$BASE/items?\$filter=tag eq 'fragile' and isFavourite eq false"

# Just the number of ESP32-ish items:
curl -H "Authorization: Bearer $TOKEN" "$BASE/items/\$count?\$search=esp32"
```

(Escape the literal `$` for your shell, as above, or single-quote the whole URL.)

### OData v4 service (`/api/v1/odata`)

For tools that speak **OData natively** — Excel / Power Query, Power BI, `Simple.OData.Client`,
LINQPad — the bridge serves a small but genuinely conformant **OData v4 read service** at
`/api/v1/odata`. Point the connector at that URL, supply the [API token](#identities--permissions)
as a bearer header, and it will discover the entity sets and read them without any further help.

This is a **separate service root**, not a change to the endpoints above: `/api/v1/items` and
friends keep their `{ data, pagination }` envelope exactly as before, so nothing that already
consumes the API is affected. Both surfaces read through one shared engine, so the same query
always returns the same rows.

| Path | Returns |
| --- | --- |
| `GET /api/v1/odata` | The **service document** — the entity sets on offer (Protocol §11.1.1). |
| `GET /api/v1/odata/$metadata` | The **CSDL** describing the read model. |
| `GET /api/v1/odata/items` | The `items` entity set, in the OData JSON envelope. |
| `GET /api/v1/odata/items('<id>')` | One item (also `items(<id>)` and `items(id='<id>')`). |
| `GET /api/v1/odata/items/$count` | The matching-item total as a raw `text/plain` integer. |
| `GET /api/v1/odata/locations`, `…('<id>')` | The `locations` entity set. |
| `GET /api/v1/odata/categories`, `…('<id>')` | The `categories` entity set. |

A collection response is the protocol's envelope, and every response — including a `401` or
`503` — carries `OData-Version: 4.0`:

```json
{
  "@odata.context": "http://127.0.0.1:8787/api/v1/odata/$metadata#items",
  "@odata.count": 417,
  "value": [ { "id": "…", "name": "…", … } ],
  "@odata.nextLink": "http://127.0.0.1:8787/api/v1/odata/items?%24skip=50"
}
```

A single entity is the same object with a context URL ending in `/$entity`. `@odata.count` appears
only with `$count=true`. Because a page is capped at 100 rows, a `$top` larger than that becomes
**server-driven paging**: the link's `$top` is reduced by the rows already delivered, so following
the chain returns exactly the number you asked for. Errors use the same
`{ "error": { "code", "message" } }` body as the rest of the API — which is also OData's error
format.

> **`@odata.nextLink` means "there may be more", not "there is more."** It is emitted whenever a
> *full* page came back, so on an exact-boundary last page (a result count that is a multiple of
> the page size) the link is present and leads to an empty collection. Follow it until a page
> carries no link — don't assume every linked page is non-empty. This is the same honest
> `hasMore` caveat the [REST envelope](#conventions) carries, for the same reason: knowing for
> certain would cost a count query on every page.

**It implements what it says it implements.** The service supports the query subset described
[above](#odata-style-query-options), no more, and the CSDL declares exactly that in
`Org.OData.Capabilities.V1` terms — which properties are filterable and sortable, and whether each
set is countable, searchable, selectable and expandable. Only `items` is backed by the search
index, so only it can filter, sort, search or count. In full — and this is exhaustive:

| Resource | Accepts |
| --- | --- |
| `items` (collection) | `$select` `$expand` `$filter` `$orderby` `$search` `$top` `$skip` `$count` `$format` |
| `items('<id>')` | `$select` `$expand` `$format` |
| `items/$count` | `$filter` `$search` `$format` |
| `locations` (collection) | `$select` `$expand` `$top` `$skip` `$format` |
| `locations('<id>')` | `$select` `$expand` `$format` |
| `categories` (collection) | `$top` `$skip` `$format` |
| `categories('<id>')` | `$format` |

A client that reads those annotations pushes down only what works and evaluates the rest itself,
instead of failing mid-refresh. Asking anyway is an explicit `400` naming what *is* supported,
rather than the option being silently ignored (Protocol §11.2.5), and `locations/$count` is a
`404` because that set is declared non-countable. The bridge's own non-`$` parameters (`fields`,
`include`, `location`, `category`, `includeInactive`, `limit`) stay usable alongside — Protocol
§11.2.2 reserves only the `$` and `@` prefixes, so a custom query option is always allowed. There is no `$batch` and no `$apply`, and nothing is writable — the
`Insert`/`Update`/`DeleteRestrictions` say so, since the bridge serves a snapshot it cannot modify.

The CSDL's entity types describe the **whole projectable shape**, which is wider than a default
request returns — a collection read emits the summary field set, and the rest (`placements`,
`capabilities`, `fieldValues`, the gauge, dimensions, pricing, …) is opt-in via `$select`/`$expand`.
So that a reader isn't misled into materialising columns that are always empty, every property
outside its entity set's default payload carries an `Org.OData.Core.V1.Description` annotation
saying it is opt-in, and each entity set is annotated with the exact field list an unprojected
request returns. Note also that on the collection-valued properties `Nullable="false"` describes
the *elements* (CSDL v4.01 §7.1.1) — the collection itself can never be null — and says nothing
about whether the property is present.

Permissions are the same as for the REST twin of each read: `/api/v1/odata/items` needs
`items:read` just as `/api/v1/items` does, so the OData root is never the cheaper door. See
[what each route requires](#what-each-route-requires).

```bash
# The service document, then a filtered, sorted page with the grand total:
curl -H "Authorization: Bearer $TOKEN" "$BASE/odata"
curl -H "Authorization: Bearer $TOKEN" \
  "$BASE/odata/items?\$filter=quantity gt 10&\$orderby=name&\$count=true&\$top=25"
```

In Excel or Power BI the service root is `http://127.0.0.1:8787/api/v1/odata`. The **Get Data →
OData feed** dialog offers no "bearer token" credential, so pass the header from Power Query's
formula bar instead — `OData.Feed` takes one:

```powerquery
let
    Source = OData.Feed(
        "http://127.0.0.1:8787/api/v1/odata",
        null,
        [ Headers = [ #"Authorization" = "Bearer <YOUR_API_TOKEN>" ], Implementation = "2.0" ]
    )
in
    Source
```

> **A token in a workbook is a credential in a file.** Prefer a token minted for a read-only
> account (see [Identities & permissions](#identities--permissions)), and revoke it when the
> workbook is retired. If you only want a flat table, the [CSV export](#csv-export) is simpler.

### CSV export

`GET /api/v1/items.csv` returns a spreadsheet-friendly **CSV** of the matching items — the same
column shape and RFC-4180 quoting as the app's own catalogue export (`id, name, description,
notes, trackingMode, quantity, isUnlimited, mpn, manufacturer, unitCost`; an unlimited-supply
row's quantity cell is blank), reused verbatim so the two never
drift. Unlike the JSON list it returns **all** matching rows, not a single page, and it honours the
same `$filter`/`$search`/`$orderby`/`location`/`category`/`includeInactive` scope. There is no row
cap: the response is streamed a page at a time as the rows are read, so neither the row set nor the
document is ever held whole, however large the inventory.

Like the calendar and the syndication feeds, it is answered
[conditionally](#conditional-requests-etag--304) — the response carries an `ETag` and a
`Last-Modified`, and a refresh that sends either one back is answered `304 Not Modified` while the
snapshot is unchanged. That is what makes a workbook set to refresh on
open cheap to serve.

> The itemGubbins **app** already exports far richer CSVs (a round-trippable catalogue with custom-field
> columns, plus ten analytics reports) from its **Export Wizard** — use that for a one-off download.
> This endpoint exists for the one thing the app can't do: a **refreshable** pull over HTTP.

Point Excel/Power BI **From Web** at the URL for a refreshable table; `Web.Contents` lets you
attach the token as a bearer header. (For a *modelled* connection rather than a flat table, use the
[OData v4 service](#odata-v4-service-apiv1odata) instead.)

```bash
curl -H "Authorization: Bearer $TOKEN" "$BASE/items.csv?\$filter=quantity gt 0&\$orderby=name" -o items.csv
```

### Calendar subscription

`GET /api/v1/calendar.ics` is a read-only **iCalendar** (RFC 5545) feed of itemGubbins' time-bearing
facts. Point any calendar app — Google Calendar, Apple Calendar, Outlook, Thunderbird, Home
Assistant — at the URL as a **subscribed** calendar and its events appear alongside your own,
refreshing whenever the client refetches.

Four sources become calendar events (each a read-only projection through the app's own
repositories — no bespoke SQL):

| Source | Event | Where it comes from |
| --- | --- | --- |
| **Loan due-backs** | `Loan due: <item>` on the due date | open checkouts that carry a due date |
| **Asset bookings** | `Booking: <item>` spanning the booked days | upcoming (not-yet-passed) asset bookings |
| **Maintenance** | `Maintenance due: <schedule> — <item>` on the due date | time-based service schedules (usage-based ones have no calendar date, so they are omitted) |
| **Warranty** | `Warranty expires: <item>` on the expiry date | items with a warranty-expiry date |

Most events are **all-day**. Each carries a **stable, per-source `UID`** (`loan-…`, `booking-…`,
`maintenance-…`, `warranty-…`), so a subscriber updates an event in place on refetch rather than
duplicating it. A source with no data simply contributes nothing — an empty inventory yields a
valid, event-free calendar.

**Subscribing (the token-in-URL trade-off).** A calendar client subscribing by URL **cannot send
an `Authorization` header**, so — for this path *only* — the token may be supplied as a
`token` query parameter:

```
http://127.0.0.1:8787/api/v1/calendar.ics?token=<YOUR_TOKEN>
```

A token in a URL is a weaker posture than a header (URLs get logged by proxies and saved in
history), so this is deliberately scoped to the calendar path — every other endpoint still
requires the header. Keep the bridge's default **loopback** bind (or a trusted LAN) in mind, and
treat the subscribe URL as a secret. The `Authorization: Bearer` header still works too (e.g.
`curl`).

> **💡 Mint the subscribe URL's token against a narrow account.** Because the token in the URL
> is a *user's* token, it can do everything that user can — so a calendar subscription is a good
> reason to give the integration its own account whose role holds little beyond `bridge:read` and
> `bookings:read`. Revoke it in the app and the URL stops working immediately.

**Per-type feeds.** Add `?type=` to subscribe to just one (or a comma-separated subset) of the
sources — handy for a separate "maintenance" calendar:

```bash
curl -H "Authorization: Bearer $TOKEN" "$BASE/calendar.ics"                    # everything
curl -H "Authorization: Bearer $TOKEN" "$BASE/calendar.ics?type=warranty"      # warranties only
curl -H "Authorization: Bearer $TOKEN" "$BASE/calendar.ics?type=loans,bookings"
```

An unknown `type` is a `400`. A subscribed calendar is refetched on a fixed interval, so this path
answers [conditional requests](#conditional-requests-etag--304) — a poll that finds nothing new
costs a `304`, not a re-render. Each source is bounded (up to 5,000 events) so a very large vault
can't produce an unbounded feed. Dates from a stored calendar date (a warranty) are used verbatim;
dates derived from a timestamp (bookings, due-backs) use UTC calendar components, so a far-eastern
local day may appear shifted by one day — a documented limitation of a timezone-less feed.

**Home Assistant.** Add the **Remote Calendar** integration (Settings → Devices & Services → Add
Integration → *Remote Calendar*) and paste the subscribe URL above (including `?token=…`) as the
calendar URL. HA then exposes a `calendar.itemgubbins` entity you can use in automations and on
dashboards.

### Feeds & metrics

Two cheap, standards-based **read** surfaces for the same self-hosted audience: a human "what
changed" feed for any reader, and machine metrics for a Prometheus/Grafana home-lab. Both are
**read-only pulls** (like `calendar.ics` / `items.csv`), so — like those — they carry **no
`ITEMGUBBINS_BRIDGE_*` flag**; they are always available, gated by the caller's
[token and permissions](#identities--permissions) — `items:read` for `/metrics`, `audit:view`
for the activity feeds. Both are polled, so both answer
[conditional requests](#conditional-requests-etag--304).

**Syndication feeds.** `GET /api/v1/activity.rss` (plus `.atom` and `.json`) render the recent
cross-item **activity log** — the same `item_history` projection the app's Activity screen shows —
newest first, in RSS 2.0, Atom 1.0, or [JSON Feed 1.1](https://jsonfeed.org). Each entry carries a
stable, host-free URN id (`urn:itemgubbins:activity:<ledger-id>`) so a reader updates it in place rather
than duplicating on refetch, and the same stable dotted `type` the [event stream](#events-webhooks--sse-opt-in)
uses for that row. Like the calendar, a feed reader can't send an `Authorization` header, so these
paths **also** accept the token as a `?token=` query parameter (the same deliberately weaker
token-in-URL posture, scoped to the feed/calendar paths only).

```bash
BASE=http://127.0.0.1:8787/api/v1

curl -H "Authorization: Bearer $TOKEN" "$BASE/activity.rss"           # RSS 2.0
curl -H "Authorization: Bearer $TOKEN" "$BASE/activity.atom"          # Atom 1.0
curl -H "Authorization: Bearer $TOKEN" "$BASE/activity.json"          # JSON Feed 1.1
curl "$BASE/activity.rss?token=$TOKEN&limit=20"                       # subscribe-by-URL form
```

The feed is a **recent-activity window** (newest `?limit=` entries, clamped to `[1, 50]`, default
50) — for a full history use the REST API. Point any feed reader (or Home Assistant's *Feedreader*
integration) at the subscribe-by-URL form.

**Prometheus `/metrics`.** `GET /metrics` (at the **root**, the scrape convention — not under
`/api/v1`) returns a `text/plain; version=0.0.4` exposition a Prometheus scrape accepts directly:

| Metric | Type | Meaning |
| --- | --- | --- |
| `itemgubbins_items_total` | gauge | Total active items. |
| `itemgubbins_low_stock_items` | gauge | Active items at/below their low-stock threshold. |
| `itemgubbins_out_of_stock_items` | gauge | Active items fully depleted (counted independently of low-stock, **not** a subset of it — a depleted item with no reorder point is out of stock without ever being "low"). |
| `itemgubbins_locations_total` | gauge | User-defined locations (system buckets excluded). |
| `itemgubbins_location_items{location_id,location}` | gauge | Item count per location. |
| `itemgubbins_location_capacity{location_id,location}` | gauge | Configured capacity (only when set). |
| `itemgubbins_location_fullness_ratio{location_id,location}` | gauge | `items / capacity` (only when a capacity is set). |

The low/out-of-stock counts reuse the **same seams** as the event stream and MQTT publishing, so a
scraped count can never drift from an `item.low_stock` event or the `itemgubbins/summary` MQTT topic.
Every read flows through the app's own repositories — no bespoke SQL. Unlike the feeds, `/metrics`
is **header-only** (no `?token=`): a Prometheus scrape config sends the token via an `Authorization`
header or a `bearer_token_file`. On a trusted loopback you can also run the scrape job beside the
bridge and share the token through its own config.

```yaml
# prometheus.yml — scrape the bridge on loopback
scrape_configs:
  - job_name: itemgubbins
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials: "<YOUR_TOKEN>"   # or credentials_file: /etc/prometheus/itemgubbins.token
    static_configs:
      - targets: ["127.0.0.1:8787"]
```

### Conditional requests (ETag / 304)

The **polled** surfaces — `calendar.ics`, the `activity.*` feeds, `/metrics` and the
[CSV export](#csv-export) — are all projections of the loaded snapshot, and a subscriber (or a
workbook set to refresh on open) refetches them whether or not anything has changed. So each
response carries validators, and a poll that sends them back gets a bodyless
**`304 Not Modified`** without the projection ever running:

```bash
curl -sD- -o/dev/null -H "Authorization: Bearer $TOKEN" "$BASE/calendar.ics"
#   ETag: W/"…"
#   Last-Modified: Fri, 27 Jun 2025 04:53:20 GMT
#   Cache-Control: private, no-cache

curl -sD- -o/dev/null -H "Authorization: Bearer $TOKEN" \
     -H 'If-None-Match: W/"…"' "$BASE/calendar.ics"          # → HTTP/1.1 304 Not Modified
```

- The `ETag` is **weak** (`W/`): responses built from the same snapshot are semantically the same
  document, which is all a subscriber needs, even if the bytes are not identical.
- It changes when the **snapshot re-hydrates** — and, for the calendar only, when a day rolls over
  (bookings drop off at the end of their last day and the warranty window is a calendar date), so
  a subscription can never sit on a stale copy across midnight.
- `If-Modified-Since` works too, for a client that keeps only the date; `If-None-Match` wins when
  both are sent.
- `Cache-Control: private, no-cache` means *store it, but revalidate every time*. **Private**
  because a feed carries your inventory (item names, borrowers, locations) behind a bearer token —
  no shared or intermediary cache may keep a copy.
- Nothing is required of a client: one that sends no conditional header gets the full document
  exactly as before. A Prometheus scrape, for instance, simply ignores the validators.
- A [`HEAD`](#head-requests) revalidates identically — same `304`, same validators — so a client
  that probes rather than fetches gets the cheap answer too.

### OpenAPI spec

The full v1 surface is described by **[`openapi.yaml`](openapi.yaml)** (committed,
synthetic examples only). It is generated from a single typed source of truth
(`src/openapi.ts`) — a test asserts the committed YAML never drifts from it — and the
identical document is served live at `GET /api/v1/openapi.json`. Point Swagger UI, Redoc,
or a client-generator at either.

**Sparse fieldsets and `required`.** A read that accepts `fields`/`$select` can return *any*
subset of an item's or location's fields — `?fields=name,unitCost` is an object of two keys —
so those reads answer with a schema (`ItemProjection`, and `Location`) that marks **nothing**
required. Declaring the default payload's fields required there would hand a generated client
a non-nullable model that throws on the first projected response. The guaranteed shapes are
still published: `ItemSummary` (the default row, and an event's item payload) and `ItemDetail`
(what a write returns) keep their `required` lists, because nothing can project those.

Every operation also declares **`405`**, **`500`** and **`503`**. None belongs to a single
endpoint — all three come from code that wraps the whole request (the method guard, the
snapshot-loaded gate, and the catch-all that turns any unexpected failure into a detail-free
`internal_error`), each running before the request is routed anywhere — so they are reachable at
every path, and a contract-testing tool meeting an undeclared one would report the bridge as at
fault.

**Two error envelopes, two schemas.** `/metrics` is the one unversioned path the spec describes,
and an unversioned path answers with the flat `{ "error": "…" }` shape, not the structured
`{ "error": { "code", "message" } }` — so its errors are described by `LegacyError` rather than
`Error`. Pointing them at `Error` had made every error `/metrics` sends a documented contract
violation.

---

## MCP server (for LLM/agent tools)

For an **LLM/agent** (e.g. Claude) to query your inventory as a *tool*, the bridge ships a
**Model Context Protocol** server over **stdio** — separate from, and additive to, the HTTP
API. It wraps the *same* read-only core (the query core, the shared item-detail loader, and
the app's repositories), so an agent gets exactly the answers the HTTP API and the PWA give.

It is **read-only by default**: an agent can only read unless you opt in. Setting
**`ITEMGUBBINS_BRIDGE_ALLOW_WRITES=on`** — the *same* flag the HTTP endpoints use — additionally
exposes the five [stock and loan tools](#write-tools-opt-in), which round-trip through the
identical sync merge. With the flag off those tools are not built at all, so they are absent
from `tools/list` **and** uncallable.

Run it directly (it speaks JSON-RPC on stdin/stdout, so a human won't interact with it — an
MCP client launches it):

```bash
ITEMGUBBINS_SNAPSHOT_PATH=/path/to/your/synced/itemgubbins-sync.json node bridge/mcp.mjs
```

It reuses the same atomic snapshot watcher, so it answers from fresh data as the snapshot
changes. **Transport posture:** stdio is the launched process's own pipe — its trust boundary
is the OS process, so it carries **no credential at all** (only `ITEMGUBBINS_SNAPSHOT_PATH` is
required): there is no API token to present, no user to resolve, and therefore no permission
check. Anything it writes is attributed to the **System** user. All diagnostic logging goes to
**stderr**; stdout carries only the protocol.

### Wiring it into an MCP client

Most MCP clients take a launch command plus an `env` block. Point the command at `mcp.mjs`
and supply the snapshot path (the client stores it; nothing is committed). This is the shape
**Claude Desktop** uses in its `claude_desktop_config.json`; other clients accept an
equivalent object:

```json
{
  "mcpServers": {
    "itemgubbins": {
      "command": "node",
      "args": ["/path/to/itemgubbins/bridge/mcp.mjs"],
      "env": { "ITEMGUBBINS_SNAPSHOT_PATH": "/path/to/your/synced/itemgubbins-sync.json" }
    }
  }
}
```

Use absolute paths — the client launches `node` with no particular working directory. On
Windows the two paths look like `C:\\Users\\<you>\\itemGubbins\\bridge\\mcp.mjs` and
`C:\\Users\\<you>\\itemGubbins\\itemgubbins-sync.json` (JSON needs the backslashes doubled; forward
slashes also work).

> Needs **Node ≥ 24** (or **22.18+ LTS**) on `PATH` — for built-in TypeScript type-stripping
> plus `node:sqlite` **with FTS5** (the v23.x line never got FTS5; see the
> [Requirements](#requirements) caveat below). A v22.16/v22.17 build can fall back to
> `--experimental-strip-types`, but anything older lacks FTS5 too and cannot work at all. The
> server checks this on startup and refuses with an explanation, which is worth knowing here:
> an MCP client shows you only its stderr.

### Wiring it into Claude Code

Claude Code registers MCP servers from the command line rather than a hand-edited JSON file.
Add the bridge with `claude mcp add`, passing the snapshot path as an `-e` env entry and the
launch command after `--`:

```bash
claude mcp add itemgubbins -s local \
  -e ITEMGUBBINS_SNAPSHOT_PATH="/path/to/your/synced/itemgubbins-sync.json" \
  -- node "/path/to/itemgubbins/bridge/mcp.mjs"
```

On Windows the same command uses Windows paths (no backslash-doubling needed here — this is a
shell argument, not JSON):

```powershell
claude mcp add itemgubbins -s local `
  -e ITEMGUBBINS_SNAPSHOT_PATH="C:\Users\<you>\itemGubbins\itemgubbins-sync.json" `
  -- node "C:\Users\<you>\itemGubbins\bridge\mcp.mjs"
```

What the flags do:

- **`-s local`** keeps the entry in your **per-project** user config (`~/.claude.json`), which
  is outside this repository — so the machine-specific absolute paths never get committed to a
  public repo. (`-s project` would write a shared `.mcp.json` in the tree; don't use it here —
  an absolute path from one machine must not be committed.)
- **`-e KEY="value"`** sets an environment variable for the launched server — this is how the
  bridge receives `ITEMGUBBINS_SNAPSHOT_PATH`.
- **Everything after `--`** is the launch command and its arguments, run verbatim: `node`
  followed by the absolute path to `mcp.mjs`.

MCP servers are launched when the client starts, so after adding it **restart (or reload) the
Claude Code session**; the six `itemgubbins_*` tools then appear. `claude mcp list` shows each
configured server with a health status — you want `itemgubbins` to report `Connected`.

### Verify it works

Because the server just speaks JSON-RPC on stdin/stdout, you can smoke-test it with no MCP
client at all — pipe a couple of requests in and read the responses. Send `initialize`, then
`tools/list` (and, if you like, a `tools/call` of `itemgubbins_search`):

```bash
export ITEMGUBBINS_SNAPSHOT_PATH=/path/to/your/synced/itemgubbins-sync.json
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"itemgubbins_search","arguments":{"q":"cable"}}}' \
  | node bridge/mcp.mjs
```

On Windows/PowerShell set the env var first, then pipe the same requests in:

```powershell
$env:ITEMGUBBINS_SNAPSHOT_PATH = "C:\Users\<you>\itemGubbins\itemgubbins-sync.json"
'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
'{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' | node bridge/mcp.mjs
```

You should see JSON-RPC responses on stdout: the `initialize` reply advertises a `serverInfo`
of **`itemgubbins-bridge-mcp`**, and `tools/list` returns the **six `itemgubbins_*` tools** below. On
stderr you'll see `itemGubbins MCP server ready on stdio (read-only).` — or `(reads + limited
writes)` when the write opt-in is on. A missing snapshot file is
**non-fatal** — the server still starts and the tools return an "Inventory snapshot is not
loaded yet" message until the file appears, so you can wire everything up before the first
sync has written `itemgubbins-sync.json`.

### Protocol revisions

The server implements MCP **`2024-11-05`** and **`2025-06-18`**, and negotiates in the ordinary
way: it agrees to the revision your client asks for when it is one of those, and otherwise replies
with the newest it implements (`2025-06-18`) for the client to accept or disconnect on. It does not
echo an unrecognised revision back, so a mismatch surfaces at the handshake rather than as a tool
that half-works later.

`2025-03-26` is not on that list: it obliges a server to accept JSON-RPC batches, and this one
answers a batch with an `Invalid request` error rather than implementing it. (`2024-11-05` predates
batching and `2025-06-18` removed it, so neither is affected.) A client asking for `2025-03-26` is
therefore answered with `2025-06-18`; the tool surface it gets is the same either way.

### Tools

These six tools are **read-only** and always present. Each returns both human-readable `text`
content and a machine-usable `structuredContent`:

| Tool | Arguments | Returns |
| --- | --- | --- |
| `itemgubbins_search` | `q` (required), `limit?`, `fields?`, `include?` | Relevance-ranked compact matches (top-N, max 25). Accepts a casual phrase or the power-user grammar (`cap:key>n`, `AND`/`OR`, …). `fields`/`include` [shape the result](#field-selection--extended-fields). |
| `itemgubbins_where_is` | `q` (required), `limit?` | The top matches with their per-location breakdown plus one spoken British-English sentence. |
| `itemgubbins_get_item` | `id` (required), `fields?`, `include?` | One item with `placements`, `capabilities` and `tags`; `{ found: false }` if unknown. `fields`/`include` [shape the result](#field-selection--extended-fields); `include=fields` adds its [custom-field values](#custom-field-values-includefields). |
| `itemgubbins_list_locations` | `limit?`, `offset?`, `fields?`, `include?` | Paginated locations with live item counts. `include=fields` adds each location's [custom-field values](#custom-field-values-includefields). |
| `itemgubbins_list_categories` | `limit?`, `offset?` | Paginated categories with field counts. |
| `itemgubbins_list_capabilities` | `limit?`, `offset?` | The distinct `cap:` vocabulary you can filter on. |

The list tools clamp `limit` to `[1, 100]` (default 50); `itemgubbins_search`/`itemgubbins_where_is`
cap results at 25 (default 5) for safety. Tool ids/keys (e.g. `item-esp32`, `voltage`) in
examples are from the synthetic test fixture.

#### Stale-snapshot caveat

Like the HTTP surface, the MCP server keeps serving its **last good** snapshot when a reload
fails (the file is briefly absent, half-written or unreadable) rather than going dark. So that an
assistant doesn't present out-of-date figures as authoritative, a tool result run against a
[knowingly stale](#snapshot-freshness-and-health) snapshot is **prefixed with a short caveat**
(its own `text` content block, ahead of the data) noting the data may be out of date, how many
reloads have failed and when it was last read successfully. The `structuredContent` is left
untouched — the staleness is metadata about the answer, not part of it — and a healthy call is
never annotated. The threshold is the shared `ITEMGUBBINS_BRIDGE_STALE_AFTER_FAILURES` (default `3`;
`0` disables the caveat), so MCP trips at the same point `/health` flips `ok`.

### Write tools (opt-in)

Set **`ITEMGUBBINS_BRIDGE_ALLOW_WRITES=on`** and five more tools join the six above, letting an
agent change the inventory as well as read it ("I've used two of those" → the count drops;
"Sam's borrowed the multimeter" → it goes out on loan):

| Tool | Arguments | Effect |
| --- | --- | --- |
| `itemgubbins_adjust_quantity` | `id`, `delta` (required), `note?` | Adjust a **DISCRETE** item's home-location stock by a signed whole number (negative = take some out). |
| `itemgubbins_adjust_gauge` | `id`, `delta` (required), `note?` | Adjust a **CONSUMABLE_GAUGE** item's net value by a signed amount (clamped to `[0, capacity]`). |
| `itemgubbins_check_out` | `id` (required), one of `contactId` / `contactName` / `projectId` / `locationId`, `quantity?`, `dueDate?`, `fromLocationId?`, `note?` | Lend the item out. An unmatched `contactName` creates the contact; `dueDate` is a calendar day, `yyyy-MM-dd`. Returns the loan. |
| `itemgubbins_check_in` | `id` (required), `checkoutId?`, `note?` | Take the item back. `checkoutId` is only needed once the item has more than one open loan. |
| `itemgubbins_transfer_stock` | `id`, `fromLocationId`, `toLocationId`, `quantity` (all required) | Move units between two locations, leaving the item's total unchanged. |

Each maps 1:1 to the HTTP [write endpoints](#limited-writes-opt-in) and shares their machinery
exactly — the same single-flight executor, the same round-trip through the app's own mutation
code and the §7.3 sync merge, the same `note` bound (500 chars). There is no separate write
path here. A rejection (unknown id, wrong tracking mode, quantity below zero, an item with
several open loans and no `checkoutId` to say which is back) comes back as a tool result flagged
`isError` carrying the reason, so the model can correct itself rather than just failing. A
`delta` of `0` is refused — a no-op still writes a history entry, so it is far more likely a
mistake than an intent.

The same source restriction applies: writes need a **JSON snapshot** source and are refused for
a raw `.sqlite` one (no sync channel to round-trip through), in which case the server logs why
and stays read-only.

> **⚠️ Understand the trust boundary before enabling this.** Unlike the HTTP API — where a
> request is a *user* whose role is enforced and whose writes are attributed to them — stdio has
> **no credential at all**: the boundary is the OS process, so *anything able to launch this
> server with the flag set can adjust your stock and lend items out*, with no second credential and no permission
> check, and the adjustment is recorded against the System user. That is fine for an MCP
> client you configured yourself and reasonable for a local agent you trust; it is not a
> permission system. Leave the flag off in the client config unless you actively want an agent
> writing, and note that an agent can be steered by the content it reads. Writes are never
> destructive in the "lose data" sense — every adjustment is a delta recorded in the item's
> history, visible and reversible in the app — but they are still real changes to your
> inventory. On enabling, the server logs a loud `Writes ENABLED` line to stderr.

---

## Limited writes (opt-in)

By default the bridge is **strictly read-only** — everything above only ever reads. It can
optionally expose a **small, fixed set of mutations** — adjust a quantity or a gauge, lend an item
out and take it back, move stock between locations — so an automation or voice command can
*change* the inventory, not just query it. This is **off by default** and must be deliberately
enabled.

> **Why it's safe under sync.** The bridge does **not** own the database — the PWA does, and the
> two reconcile through the synced `itemgubbins-sync.json` using the app's §7.3 Last-Write-Wins /
> Delta-CRDT merge. A naive `UPDATE` on the bridge's copy would be silently overwritten on the
> next sync (or cause drift). So a write here is **not** a bespoke SQL statement. Instead the
> bridge acts as **just another sync device**: it reads the latest snapshot, applies the change
> through the app's **own** mutation code (firing the same triggers and writing the same activity
> ledger), and writes the merged snapshot back **atomically**. The PWA then picks it up on its
> next sync through the **identical** merge path it uses for any peer — a bumped timestamp wins
> LWW, a gauge change replays through the Delta-CRDT — so there is **no drift and no forked merge
> logic**.
>
> **And under a second writer.** Reading and re-hydrating the snapshot takes seconds on a real
> inventory, and the file has writers this process cannot lock — the MCP server runs separately,
> and under folder sync the app writes it directly. So the publish is **conditional**: the bridge
> records which file it read and refuses to replace anything else, re-reading and re-applying the
> change instead. A change made by someone else in that window is never quietly discarded
> ([#549](https://github.com/BootBlock/itemGubbins/issues/549)). A publish refused because another
> reader had the file open (Node opens without `FILE_SHARE_DELETE`, so a `rename` over a file being
> read fails `EPERM` on Windows) retries the same way. If the retries keep losing, the call returns
> `409` (`conflict`) having changed nothing, rather than overwriting.

### Enabling it

Set **`ITEMGUBBINS_BRIDGE_ALLOW_WRITES=on`**. When off, the write paths return `404` (the feature is
invisible). When on, writes use the **same tokens and rate limit** as reads, and the server
logs a clear "Writes ENABLED" line at startup. Keeping the bridge on the `127.0.0.1` default is
the safest posture; enabling writes **and** binding `0.0.0.0` is a deliberate double opt-in.

The flag is the **outer** bound, not the whole gate: with it on, a caller still needs
`bridge:write` + `stock:write` to move or adjust stock (or `bridge:write` + `checkouts:write` to
lend), and the change is attributed to that token's owner in the Activity Ledger. A read-only role
holding a token gets a `403` here and carries on reading. See
[Identities & permissions](#identities--permissions).

Writes require a **JSON snapshot** source — they are **refused for a raw `.sqlite` source** (which
has no sync channel to round-trip through), so the write paths stay `404` there even with this set.
See [Data sources](#data-sources-json-snapshot-or-raw-sqlite).

### Endpoints

All are **POST**, under `/api/v1`, GET-everything-else unchanged. Every body is a small, flat JSON
object.

| Endpoint | Body | Effect |
| --- | --- | --- |
| `POST /api/v1/items/{id}/adjust-quantity` | `{ delta, note? }` | Adjust a **DISCRETE** item's home-location stock by a signed whole number (negative = take some out). |
| `POST /api/v1/items/{id}/adjust-gauge` | `{ delta, note? }` | Adjust a **CONSUMABLE_GAUGE** item's net value by a signed amount (clamped to `[0, capacity]`). |
| `POST /api/v1/items/{id}/check-out` | `{ contactId \| contactName \| projectId \| locationId, quantity?, dueDate?, fromLocationId?, note? }` | Lend the item out. Exactly one borrower; an unmatched `contactName` creates the contact. `dueDate` is a calendar day, `yyyy-MM-dd`. |
| `POST /api/v1/items/{id}/check-in` | `{ checkoutId?, note? }` | Take the item back, restoring stock to the placement (and lot) it was lent from. `checkoutId` is optional while there is exactly one open loan. |
| `POST /api/v1/items/{id}/transfer-stock` | `{ fromLocationId, toLocationId, quantity }` | Move units between two locations, leaving the item's total unchanged. All of it moves or none does. |

Each of them also accepts an optional `Idempotency-Key` header — see
[Retrying safely](#retrying-safely--idempotency-key).

The **stock** endpoints answer with the updated item — the same `ItemDetail` shape as
`GET /api/v1/items/{id}`. The **loan** endpoints answer with
`{ "item": ItemDetail, "checkout": Checkout }`: a caller that has just lent something out needs the
loan's `id` to check it back in later. It is the same id the [calendar feed](#calendar-subscription)
embeds in a loan event's `UID` (`loan-<id>@itemgubbins.invalid` — strip the prefix and the suffix), so a
calendar-driven automation can close the very loan it was reminded about.

> **ℹ️ A check-out by name may create a contact.** `contactName` resolves an existing contact or
> creates one, exactly as the app's own checkout does for a `checkouts:write` holder. It is the only
> place a write creates a record the caller never named — everything else it adds (the loan itself,
> the history entry) is the operation you asked for. Pass `contactId` instead if you would rather a
> caller could never do that.

### Retrying safely — `Idempotency-Key`

Every write above is a **relative** change: a signed delta, a move of an amount, a loan opened.
Send one twice and the number moves twice — there is no state to converge on. That matters because
a write is not cheap: it re-reads the whole snapshot, rebuilds it in memory, applies the change and
writes the merged result back, so its cost is proportional to the size of the **inventory**, not of
the change. On a large one it can take longer than the caller is willing to wait, and the bridge
does not abandon a write when the caller goes away — the atomic publish is its last step, and
stopping midway is its own hazard. A timed-out write has therefore usually *succeeded*, which makes
a retry the most natural and the most damaging response.

Pass an **`Idempotency-Key`** header to make that retry safe:

```bash
KEY=$(uuidgen)      # one value per intended change; reuse it only when retrying that change
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -H "Idempotency-Key: $KEY" \
  -d '{"delta":-2,"note":"Taken to the workshop"}' \
  "$BASE/items/item-m3-bolt/adjust-quantity"
```

- A repeat under the same key is answered with the **first attempt's stored result**; nothing is
  applied a second time. The response carries `Idempotency-Replayed: true` so a caller can tell the
  two apart, and `false` on the attempt that actually applied.
- A repeat that arrives while the first is **still running** joins it, rather than queueing behind
  it on the write lock and applying afterwards.
- A **failed** attempt is not remembered: nothing reached the snapshot, so repeating the key
  genuinely re-runs.
- Reusing one key for a **different** body is a `422` — that is a caller mistake, not a retry, and
  answering it with the earlier result would be worse than refusing it.
- Keys are held **in memory**, scoped to the token's owner, and forgotten after about 15 minutes or
  at restart. They absorb a retry that follows a timeout; they are not a durable log. The store
  keeps 128 of them, dropping the oldest **settled** key first, so a write still in flight is never
  forgotten out from under its own retry — until an outright flood of concurrent keyed writes
  reaches four times that, at which point the oldest go regardless rather than the store growing
  without bound.
- A key must be 1–200 characters of `A–Z a–z 0–9 . _ : + = / -`. Anything else is a
  `400`, rather than being ignored and leaving the caller believing a retry is protected when
  it is not.

Omit the header and nothing changes: every call applies, exactly as before.

The MCP write tools take no key. stdio is a single in-process caller with no request timeout to
race, so there is no timed-out attempt for a repeat to collide with.

Status codes: `200`, `400` (malformed body, a field of the wrong JSON type, or a malformed
`Idempotency-Key`), `401`
(missing/unknown/revoked token), `403` (the owner's role lacks `bridge:write`, or `stock:write` /
`checkouts:write` for that endpoint), `404` (writes disabled, no such item, or a `checkoutId` that
is not this item's), `422` (`unprocessable` — the change was rejected: quantity below zero, the
wrong tracking mode, no borrower, not enough stock at the source, an item with several open
loans and no `checkoutId` naming which one is back, or an `Idempotency-Key` reused for a different
body), `409` (`conflict` — another writer kept replacing the snapshot mid-write, or holding it
open; nothing was changed, so retry), `429` (rate-limited), `503` (snapshot briefly unavailable).
The `/api/v1` index reports `"writable": true|false` and lists the enabled write
paths.

### Example

```bash
TOKEN=<YOUR_TOKEN>          # its owner needs bridge:write + stock:write (+ checkouts:write to lend)
BASE=http://127.0.0.1:8787/api/v1

# Use two of an item (synthetic fixture id):
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"delta":-2,"note":"Taken to the workshop"}' \
  "$BASE/items/item-m3-bolt/adjust-quantity"

# Lend one out, due back on a given day — the response carries the loan id:
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"contactName":"Sam Okafor","quantity":1,"dueDate":"2026-08-14"}' \
  "$BASE/items/item-m3-bolt/check-out"

# ...and take it back (the loan id is only needed if the item has more than one loan open):
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"note":"Back on the shelf"}' \
  "$BASE/items/item-m3-bolt/check-in"

# Move five between two locations:
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"fromLocationId":"loc-shelf-2","toLocationId":"loc-bin-4","quantity":5}' \
  "$BASE/items/item-esp32/transfer-stock"
```

The change lands in the synced `itemgubbins-sync.json`; the PWA applies it on its next sync. The same
flag also exposes the equivalent [MCP write tools](#write-tools-opt-in), which share this exact
machinery — so enabling writes enables them on **both** surfaces.

## Snapshot push (opt-in)

The bridge normally **reads** `itemgubbins-sync.json` from a shared folder (the FS-Access sync). For a
user who does **not** use folder sync — no NAS, no synced drive — the PWA can instead **push** its
whole dataset straight to the bridge over HTTP, so no shared folder is needed at all. This is
**off by default** and a **separate** opt-in from the [limited writes](#limited-writes-opt-in)
above — but **not a lesser one**.

> **⚠️ Push is a wider privilege than writes — not a milder one.** A write applies a single
> **bounded, reversible** stock delta to one item. A push merges caller-supplied content into the
> **whole** served dataset through the app's §7.3 reconcile, so a token holder who can push can
> reshape **any** row — items, locations, and even users and their permissions — and can delete via
> tombstones. Anything a write can do, a push can do too, and much more. The two are orthogonal
> *switches*, not orthogonal *risk levels*: enabling push trusts the caller **at least as much** as
> enabling writes. Gate it on the caller's account (`bridge:write` + `sync:write`) accordingly, and
> keep the bridge on the loopback default unless you mean to expose it.

> **Why it's still safe under sync.** The pushed body is the **same** versioned backup JSON the PWA
> already writes to a synced folder (`snapshotToBackupJson(buildLocalSnapshot(...))`), and the
> bridge validates it with the **same** format-version guard the watcher uses. It does **not** run
> any *caller-supplied* SQL — like the [limited writes](#limited-writes-opt-in), a push is treated
> as just another sync peer and **merged** into the served snapshot through the app's **own** §7.3
> reconcile (LWW / Delta-CRDT), so a change the bridge itself made in the meantime is not silently
> clobbered ([#154](https://github.com/BootBlock/itemGubbins/issues/154)). The merged result is written
> back **atomically** (temp file + rename) and the unchanged watcher re-hydrates it. Only when there
> is nothing to merge into — a first push, or an unreadable served snapshot — is the pushed body
> placed verbatim. As with a write, the publish is **conditional** on the served snapshot still
> being the one that was merged into, so a writer outside this process — the MCP server, or the
> app's own folder sync — cannot have its change replaced by the push
> ([#549](https://github.com/BootBlock/itemGubbins/issues/549)); a lost race re-merges, and a push that
> keeps losing returns `409` (`conflict`) having changed nothing.

### Enabling it

Set **`ITEMGUBBINS_BRIDGE_ALLOW_PUSH=on`**. When off, `POST /api/v1/snapshot` returns `404` (the
feature is invisible). When on, push uses the **same tokens and rate limit** as reads — and needs
`bridge:write` + `sync:write`, replacing the whole snapshot being a sync operation rather than a
stock edit — and the server logs a clear "Snapshot push ENABLED" line at startup. Like writes, push requires a
**JSON snapshot** source — it is **refused for a raw `.sqlite` source** (which is not the PWA sync
channel), so the path stays `404` there even with this set.

The body is capped at **`ITEMGUBBINS_BRIDGE_MAX_PUSH_BYTES`** (default **64 MiB**); it is streamed to a
temp file as it arrives, so an over-large upload is rejected (`413`) before it is all on disk. Lower
the cap on a constrained host (a Pi/NAS on an SD card).

### Endpoint

| Endpoint | Body | Effect |
| --- | --- | --- |
| `POST /api/v1/snapshot` | The versioned backup JSON (the bytes `snapshotToBackupJson` produces). | Validates and **merges** the push into the served snapshot (placed verbatim only when there is nothing to merge into), then writes the result **atomically**; the watcher re-hydrates it. Returns `{ ok, formatVersion, generatedAt }`. |

Status codes: `200` (accepted), `400` (malformed/non-JSON body), `401` (missing/unknown/revoked
token), `403` (the owner's role lacks `bridge:write` or `sync:write`),
`404` (push disabled, or a `.sqlite` source), `409` (`conflict` — another writer kept replacing the
snapshot mid-merge, or holding it open; nothing was changed, so retry), `413` (`payload_too_large`
— body over the cap),
`422` (`unprocessable` — a snapshot from a newer itemGubbins build), `429` (rate-limited). The
`/api/v1` index reports `"pushable": true|false`.

### From the PWA

Open **Cloud Sync & backups** in the app, fill in the bridge **URL** and **token** under "Push to
bridge", and press **Push now** — the token being one you minted under **Users → an account →
API tokens**, whose owner holds `bridge:write` + `sync:write`. The URL/token are stored on that
device only (never synced, never committed). The MCP server stays **read-only** — push is HTTP-only, by design.

## Events, webhooks & SSE (opt-in)

The bridge already re-hydrates the snapshot on every change; this turns that into an **event
source**. One transport-agnostic event model feeds two sinks — **outbound webhooks** (push) and a
**read-only SSE stream** (pull) — so one mechanism covers Slack/Discord/n8n/Node-RED/Home Assistant
without integrating any of them by name. Both are **off by default** and strictly **read-only**
w.r.t. inventory (an event never mutates data).

> **Where events come from.** New rows in a synced activity ledger *are* the events, already typed
> by the actions the app records. Two ledgers feed them: the immutable `item_history` — the same
> table the app's activity feed projects, typed by the §4 activity actions — and `location_history`,
> which carries the `location.*` slice. The bridge reuses the app's own `activityKindForAction` /
> `describeHistoryEntry` / `locationHistoryActionLabel` shapers (never a fork) and never runs
> bespoke SQL. Each ledger has its **own** window on the shared cursor, so the **first** generation
> after a (re)start establishes a baseline for both and emits **nothing** — it never replays history
> as a burst. The **one exception** is the opt-in
> [`lookup.resolved` event](#lookup-events--read-triggered-opt-in-separate-flag), which is triggered
> by a *read* (somebody asking "where is X?") rather than by a change — see its section for why it
> has its own flag.

### The event shape

Every event is `{ id, type, occurredAt, data }`:

- **`id`** — deterministic (ledger-row-derived) so a consumer can dedupe.
- **`type`** — a stable dotted name: `item.created`, `item.renamed`, `stock.adjusted`,
  `item.low_stock`, `item.out_of_stock`, `item.moved`, `item.checked_out`, `item.checked_in`,
  `item.reserved`, `item.reservation_cleared`, `item.removed`, `item.restored`,
  `item.condition_changed`, `item.maintenance_logged`, `item.supplier_data_applied`,
  `item.changed` (forward-compat fallback), and `events.truncated` (a burst exceeded the fan-out
  cap). A stock movement that leaves an item at/below its low-stock floor additionally raises an
  `item.low_stock` (or `item.out_of_stock` when empty) event.

  The `location.*` slice describes a change to a **place** rather than to an item:
  `location.created`, `location.renamed`, `location.moved`, `location.archived`,
  `location.restored`, `location.removed`, and `location.changed` (forward-compat fallback). It is
  derived from the `location_history` ledger, through its own window on the same cursor and under
  the same cold-start rule — the first generation after a (re)start baselines it and emits nothing.
  Only hierarchy-reshaping changes are recorded; a location's colour, capacity, dimensions, walk
  order and settings raise nothing.
- **`occurredAt`** — the ledger row's timestamp, ISO-8601.
- **`data`** — for an item event, the change plus the item's current summary (the same
  `ItemSummary` shape the REST API uses). For a `location.*` event, a flat
  `{ locationId, locationName, action, label, detail }`. `locationId` is **always** present,
  `location.removed` included — the activity record's subject column carries no foreign key, so it
  outlives the location it names and an automation keyed by location id is always told which one
  went. No live location state is resolved, because `location.removed` has none left to read.

> **Discriminate a location event on its payload, not its `type`.** `events.truncated` is the one
> type that arrives with either shape — the location pass emits its own summary when a generation's
> location changes exceed the fan-out cap. `isLocationEvent` tests for `data.locationName`, which
> is present on every location payload and on neither of the others.

A bulk import is coalesced per generation and **capped** (a `events.truncated` summary is appended
if the cap is exceeded), so a downstream sink can't be flooded.

### Outbound webhooks

Set **`ITEMGUBBINS_BRIDGE_WEBHOOKS=on`**. Targets then come from **two sources, merged** — they are not
alternatives, and a bridge configured with both honours both:

1. **Subscriptions configured in the app.** The Webhooks screen in the PWA writes them to a synced
   table, and the bridge reads them out of the database it already hydrates — no new config
   endpoint, no new token, no new auth surface. These carry the richer model: an HTTP method, an
   event-type list, a filter, a payload template and extra headers.
2. **The operator's file / env list**, which predates the app-configured source and **stays
   supported**. Copy [`webhooks.example.json`](webhooks.example.json) → a **git-ignored**
   `webhooks.json`, or set the whole list inline via `ITEMGUBBINS_BRIDGE_WEBHOOKS_TARGETS` (which wins
   over the file). Each target is `{ "url", "secret", "events"? }` — omit `events` (or use `"*"`)
   to receive everything. These are always `POST`, always enabled, and always send the default
   envelope, so an existing receiver keeps seeing byte-identical bodies.

> **ℹ️ App-configured subscriptions arrive on the next sync, not instantly.** The bridge re-reads
> them from the snapshot on every hydration, so a subscription you just created starts delivering
> once the next sync or "push to bridge" reaches the bridge — not the moment you save it.

**The signing secrets live only in the git-ignored `webhooks.json` / `.env`, never in a committed
file.**

Each event is POSTed as JSON with:

| Header | Value |
| --- | --- |
| `X-ItemGubbins-Signature` | `sha256=<hex>` — HMAC-SHA256 of the **raw body** under the target's `secret` (the GitHub/Stripe pattern). |
| `X-ItemGubbins-Delivery` | A unique delivery id (make your handler idempotent and dedupe on it). |
| `X-ItemGubbins-Event` | The event `type`. |

Delivery is **at-least-once** with bounded exponential backoff; each target has its **own FIFO
queue and failure circuit**, so one dead URL can neither stall the others nor retry forever.

**Verify a signature** (Node):

```js
import { createHmac, timingSafeEqual } from 'node:crypto';
// `rawBody` must be the exact bytes received (do not re-serialise the parsed JSON).
const expected = 'sha256=' + createHmac('sha256', SECRET).update(rawBody).digest('hex');
const got = req.headers['x-itemgubbins-signature'];
const ok = got && got.length === expected.length &&
  timingSafeEqual(Buffer.from(got), Buffer.from(expected));
```

A minimal **n8n / Node-RED / Discord** recipe: point a "Webhook" / "HTTP In" node (or a Discord
channel's incoming-webhook relay) at the URL, verify the signature above, then branch on
`type` — e.g. post to a channel when `type === 'item.low_stock'`.

> **⚠️ A `GET` subscription carries no signature.** An app-configured subscription may choose
> `GET`, in which case the payload is flattened into query parameters and there is no body to sign.
> Authenticate those another way (a secret path segment, a receiver-side allowlist) or use `POST`.

#### `secret_ref` — keep the signing secret off the sync artefact

An app-configured subscription signs with **either** a secret stored in its own row **or** a
`secret_ref`, which stores only a **name**. `secret_ref` is the recommended option, and the one the
app steers to: the value lives here on the bridge — in the `"secrets"` block of your git-ignored
`webhooks.json`, or inline via `ITEMGUBBINS_BRIDGE_WEBHOOKS_SECRETS` (merged over the file) — and
**never enters the database, the sync artefact or a backup**. An in-row secret, by contrast,
travels with synced data, which typically means a NAS or a cloud drive.

```jsonc
// webhooks.json (git-ignored) — resolves a subscription whose secret_ref is "home-assistant"
{
  "secrets": { "home-assistant": "<YOUR_SIGNING_SECRET>" },
  "targets": []
}
```

> **⚠️ A `secret_ref` the bridge cannot resolve drops the subscription — it is never delivered
> unsigned.** The user asked for a signed webhook and their receiver is verifying signatures;
> silently downgrading would either fail confusingly at the receiver or succeed against one that
> treats a missing signature as acceptable. The bridge logs the **missing name** (never a value) —
> once, not on every hydration — and records it as a `blocked` row in the delivery log below, so a
> subscription
> that appears to do nothing has a visible reason rather than being a mystery.

#### The SSRF guard, and reaching a receiver on your LAN

A webhook URL is user-supplied and arrives over sync, and the bridge is the one component sitting on
the LAN — able to reach a router's admin page, a printer or a cloud instance's metadata service that
a browser never could. So by default the bridge **refuses to deliver** to loopback, link-local,
private and cloud-metadata destinations. A hostname is **resolved** before the check (every address
it maps to must be public) so pointing a public name at a private address does not slip through, and
a resolution failure is a refusal rather than a pass.

The guard classifies the address you configured, so the delivery has to reach **that** address and no
other: **redirects are not followed**. A receiver answering `3xx` would otherwise move the request —
same method, same body, same headers — to an address the guard never saw. Such a delivery is
recorded as `failed`, once, and is not retried; point the subscription at the final URL instead.

**Most self-hosted receivers are on the LAN, so this flag is the expected setup rather than an
override to be nervous about.** A Home Assistant instance at `homeassistant.local:8123`, or a
Node-RED flow on `localhost`, needs:

```bash
ITEMGUBBINS_BRIDGE_WEBHOOKS_ALLOW_PRIVATE=on
```

Be clear about what that opens: with it on, **any** subscription that reaches this bridge may
deliver to **any** address it can route to, including hosts on your network that are not the one you
had in mind. It is off by default for the same reason every other reaching capability is — the
capability exists, but never without someone saying so. Leave it off if every receiver is a public
HTTPS endpoint.

#### Extra headers a subscription may set

A subscription can attach static extra headers. Two families are **refused** and dropped
(the operator is told which, in a secret-free warning):

- **Credentials** — `authorization`, `proxy-authorization`, `cookie`, `set-cookie`. A subscription
  that could set these would be a way to aim *your* bridge at a third-party host carrying a header
  someone else chose: request forgery dressed as configuration.
- **Headers the deliverer computes** — the whole `X-ItemGubbins-*` family (letting a subscription set
  `X-ItemGubbins-Signature` would let it forge its own signature), plus `host`, `content-type`,
  `content-length`, `transfer-encoding` and `connection`.

The rule lives in [`../src/features/webhooks/headers.ts`](../src/features/webhooks/headers.ts) and
the bridge **imports it**, so the app's editor checks a header name as it is typed against the very
list enforced at delivery — there is one list, and it cannot drift.

#### `GET /api/v1/webhooks/deliveries` — the delivery log

The app's only window onto what its subscriptions actually did. It uses the **same tokens and
rate limit** as every other endpoint (needing `bridge:read` + `settings:read`, since it reports on
configuration rather than inventory), and takes two optional query parameters:

| Parameter | Meaning |
| --- | --- |
| `since` | Return only records with a `seq` greater than this — pass the highest `seq` you have already seen so a poll returns just what is new. Must be a non-negative integer. |
| `limit` | Cap the page size (a positive integer, clamped to **200**, which is also the default). |

```bash
curl -H "Authorization: Bearer <YOUR_TOKEN>" \
  "http://127.0.0.1:8787/api/v1/webhooks/deliveries?since=0&limit=50"
```

The response carries the page plus `latestSeq`, so a poller can advance its cursor even when the
page comes back empty, and `logId`, which identifies the log instance that answered. Records are
**newest first** and deliberately carry **no secret, signature, request header or query string**;
the URL is reduced to its origin and path.

Watch `logId`: the log is in memory and its `seq` counter starts again at zero with the bridge, so a
cursor from a previous run addresses records that no longer exist. A `logId` you have not seen
before means a different log — discard the cursor and read from the start, or you will silently skip
everything the new log recorded before your next poll.

> **The log lives in bridge memory, and that is deliberate.** The bridge is read-only over a
> snapshot that is **swapped wholesale on every hydration**, so a delivery outcome written back into
> the database would simply be discarded by the next hydrate. Keeping the log here and letting the
> app read it is the only shape that works. It follows that the log is **bounded** (the most recent
> 200 deliveries) and does **not** survive a bridge restart. It is a debugging aid, not an audit
> trail — send deliveries somewhere durable if you need one.

> **⚠️ A `404` here means webhooks are off on this bridge** — deliberately distinct from a `200`
> with an empty list, which means webhooks are on and nothing has been delivered yet. The app says
> something different for each; conflating them would send someone hunting a delivery problem that
> is really a missing flag.

#### `POST /api/v1/webhooks/test` — fire a test event

Backs the app's "Send test event". It needs `bridge:write` + `settings:write` — firing no
inventory change, but making the bridge issue an outbound request on the operator's behalf. Post
the id of one app-configured subscription:

```bash
curl -X POST -H "Authorization: Bearer <YOUR_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"subscriptionId":"<SUBSCRIPTION_ID>"}' \
  http://127.0.0.1:8787/api/v1/webhooks/test
```

**Everything but the event itself is real** — the subscription is read from the hydrated snapshot,
the real matcher decides whether it would be delivered, and the real deliverer (and therefore the
real SSRF guard and `secret_ref` resolution) issues it, writing a real delivery-log row. A shortcut
around any of that would report success for a subscription that never delivers.

The `200` body reports `outcome`, `status`, `attempts`, `detail` and the log row's `seq` (`null`
when no row was written — the `unmatched` outcome, meaning the subscription's own event types or
filter excluded the synthetic event). Three failure codes mean genuinely different things:

| Status | Meaning |
| --- | --- |
| `404` | Webhooks are not enabled on this bridge at all. |
| `422` | The subscription exists in the app but has not reached the bridge yet — it arrives on the next sync. |
| `400` | The request body was malformed or carried no `subscriptionId`. |

### SSE event stream

`GET /api/v1/events` holds the connection open and writes each event as a `data: <json>\n\n` frame
(with an `id:` line for resumption and periodic `: heartbeat` comments), using the **same tokens
+ rate limit** as every endpoint (`bridge:read`). Enable it with **`ITEMGUBBINS_BRIDGE_EVENTS=on`** — and it is
also implied by `ITEMGUBBINS_BRIDGE_WEBHOOKS=on` (the two share one pipeline). When neither is on the
path is a `404`.

> **One caveat on revocation.** The caller is identified when the request arrives, which is the
> right granularity everywhere except here: this response stays open indefinitely, so a stream
> authorised *before* a token was revoked keeps delivering until the connection drops. Every new
> request — including the reconnect an `EventSource` makes on its own — is refused immediately.
> Tearing streams down on each re-hydration would close the gap and would also disconnect every
> consumer on each ordinary sync, which is a worse trade for a read-only feed of change events.

```bash
curl -N -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8787/api/v1/events
```

Resume after a disconnect with the standard `Last-Event-ID` header, or a `?lastEventId=<id>` query
param for clients that can't set it; events still buffered after that id are replayed on connect.
A browser `EventSource` receives every event via `onmessage` (the type is in the JSON payload). The
concurrent-stream count is capped (a `429` past the cap).

### Lookup events — read-triggered (opt-in, separate flag)

> **⚠️ This event class is triggered by a *read*, not by a change.** Every other bridge event
> comes from a new row in an activity ledger — `item_history` or `location_history`: something in
> your inventory, or in the shape of your storage, changed.
> `lookup.resolved` is the exception — it fires when somebody **asks where something is**, and
> nothing was written. That is the point: an automation can react to the *question* (light the
> shelf the answer names, wake a display, log the request). It also means the event **publishes
> the search text**, which is why it has its own flag and is never implied by
> `ITEMGUBBINS_BRIDGE_EVENTS`.

Set **`ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS=on`** (default `off`). It rides the sinks you already have —
SSE, webhooks, MQTT — so a lookup event reaches them exactly like any other; with no sink enabled
there is nowhere to publish and nothing is sent. Enabling the SSE stream, webhooks or MQTT does
**not** turn it on, and turning it on does **not** enable the SSE stream.

Every `GET /where` / `GET /api/v1/where` that **matched at least one item** emits one event:

```json
{
  "id": "lookup:4f2a91c0d7be1a35:1751004800000",
  "type": "lookup.resolved",
  "occurredAt": "2026-06-27T06:13:20.000Z",
  "data": {
    "query": "M3 screws",
    "itemIds": ["item-m3-bolt", "item-m3-washer"],
    "locationIds": ["loc-drawer-a", "loc-bin-4"],
    "matches": [
      {
        "itemId": "item-m3-bolt",
        "itemName": "M3 Bolt",
        "placements": [{ "locationId": "loc-drawer-a", "locationName": "Drawer A", "quantity": 42 }]
      }
    ]
  }
}
```

`itemIds` and `locationIds` are the **flattened, de-duplicated unions** across every match — trigger
an automation on those rather than walking `matches`. Placements carry a **location id** as well as
a name, so a consumer can act on the answer instead of string-matching a label.

**A lookup that matched nothing emits no event.** There would be no location for an automation to
act on, so the event could only ever no-op — and it keeps queries that found nothing, the most
revealing thing a lookup could publish, off the wire entirely. The Home Assistant integration
suppresses the same case, so the two paths always agree. A consumer can therefore assume
`matches`, `itemIds` and `locationIds` are **non-empty** on every event it receives.

**The `id` derivation.** The published contract is "the id is deterministic, so a sink can dedupe";
a ledger event satisfies it with the ledger row's id, and there is no ledger row here. So a lookup
id is derived from the **resolved answer plus the debounce window**:

```
lookup:<first 16 hex of sha256(normalisedQuery + "|" + itemIds + "|" + locationIds)>:<windowStartEpochMs>
```

where `normalisedQuery` is the query trimmed, whitespace-collapsed and lower-cased, and the id lists
are comma-joined in payload order. The same question resolving the same way inside one window always
produces the same id — so deduping on `id` behaves exactly as it does for change events.

**Debouncing.** Voice assistants retry and people rephrase, so repeated **equivalent** lookups — the
same normalised query resolving to the same items in the same locations — emit **once** per window
(default **3 s**, set by `ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS_DEBOUNCE_MS`; `0` disables it). The window is
anchored at the emission that opened it, so a stream of retries cannot keep pushing it back. A
different question, or the same wording now resolving somewhere else, emits immediately.

> **ℹ️ Privacy note.** This is the only bridge event that publishes what someone *searched for*
> rather than what the inventory *is*. Whatever you point it at — a broker, a webhook endpoint, a
> log — will see those queries. That is exactly why it is a separate, explicit opt-in.

## MQTT publishing (opt-in)

The bridge can **publish out** to your MQTT broker (Mosquitto, EMQX, the Home Assistant add-on, …),
so a home-automation stack (Node-RED, Zigbee2MQTT-style pipelines, and especially **Home
Assistant**) can react to itemGubbins state and change events. The bridge is an MQTT **client** dialling
*out* — it opens **no inbound port**, so this doesn't widen the bridge's attack surface. It is
**off by default** and best-effort: a broker that is down, unreachable or rejects the credentials
only logs a secret-free warning and retries with backoff — the HTTP API is unaffected.

Enable it with **`ITEMGUBBINS_BRIDGE_MQTT=on`** and point `ITEMGUBBINS_BRIDGE_MQTT_URL` at your broker:

```bash
# in the git-ignored bridge/.env
ITEMGUBBINS_BRIDGE_MQTT=on
ITEMGUBBINS_BRIDGE_MQTT_URL=mqtt://127.0.0.1:1883        # or mqtts:// for TLS
ITEMGUBBINS_BRIDGE_MQTT_USERNAME=<YOUR_MQTT_USERNAME>    # optional
ITEMGUBBINS_BRIDGE_MQTT_PASSWORD=<YOUR_MQTT_PASSWORD>    # optional; .env only, never logged
```

### Topics

Everything hangs under the prefix (default `itemgubbins`, override with `ITEMGUBBINS_BRIDGE_MQTT_PREFIX`):

| Topic | Retained? | Payload |
| --- | --- | --- |
| `itemgubbins/status` | yes | `online` / `offline` — the availability topic (also the MQTT Last-Will, so an ungraceful death flips it to `offline` automatically). Tracks **connection liveness** only: it stays `online` while the bridge keeps serving its last good data. |
| `itemgubbins/summary/state` | yes | `{ itemsTotal, lowStockItems, outOfStockItems, locationsTotal, generatedAt }` — refreshed on every snapshot change. |
| `itemgubbins/snapshot/state` | yes | `{ stale, reloadFailures, lastReloadAt, lastReloadError, lastReloadErrorAt }` — the [snapshot-freshness](#snapshot-freshness-and-health) verdict, the MQTT sibling of `/health`. Unlike the topics above it is **also published from the reload *failure* path**, so it still updates when the summary/location topics have frozen at their last good values. |
| `itemgubbins/location/<id>/state` | yes | `{ id, name, itemCount, attributes }` — one per **user** location (the built-in `Unassigned` / `In Transit` buckets are omitted). See [location attributes](#location-attributes-your-custom-fields) below. |
| `itemgubbins/event/<type>` | no | The EI-1 change event (the [same shape](#the-event-shape) the webhooks/SSE emit), e.g. `itemgubbins/event/item.low_stock`. Transient — a late subscriber doesn't replay history. |
| `itemgubbins/locate` | **no** | The resolved answer to a "where is X?" lookup. Needs `ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS=on` — see [the locate topic](#the-locate-topic-where-is-x-for-automations) below. Transient, deliberately. |

State is **retained** so a subscriber (or Home Assistant) that connects after the bridge sees the
last-known values immediately. The low-stock / out-of-stock counts use the exact same rule as the
`item.low_stock` / `item.out_of_stock` events, so they never drift. Every published payload is
synthetic-safe: it carries only inventory facts — your inventory's own data, including the custom
fields described next — and never the token or the broker credentials.

Staleness is deliberately kept **off the availability topic**. Availability tracks whether the
bridge process is *there*; a bridge that can no longer reload the snapshot is still there and still
serving its last good data, so overloading `status` with `offline` would make every entity vanish
from a dashboard (and leave history gaps) the moment a sync folder blips. Instead the freshness
verdict rides its own `snapshot/state` topic and, with discovery on, a *Snapshot stale* binary
sensor — so the data going stale is a signal you can alert or automate on, while the entities stay
present. If you *want* entities to disappear on staleness, template an HA `availability` off that
binary sensor yourself.

### Deleting a location clears its topic

When a location disappears from the inventory, the bridge blanks its retained `.../state` topic —
and, with discovery on, its Home Assistant entity — so nothing is left on the broker reporting an
item count for a shelf that no longer exists.

That has to work across a restart too: delete a location while the bridge is stopped and, on the
next start, it is the *broker* that still holds the retained topic. The bridge cannot ask (it only
publishes, it never subscribes), so it keeps a small file of what it last published —
`mqtt-retained.json` in the working directory, or wherever `ITEMGUBBINS_BRIDGE_MQTT_STATE_FILE` points —
and clears the difference on its first publish. Changing `ITEMGUBBINS_BRIDGE_MQTT_PREFIX` or the
discovery prefix abandons a tree under the old one, so what it left there is blanked at start too.

> **ℹ️ Note** The file holds location ids and topic prefixes: no secret, nothing that isn't already
> on the wire. If it cannot be written (a read-only working directory) the bridge says so once and
> carries on publishing — the only loss is that a deletion made while it was stopped goes
> unretracted, exactly as it did before the file existed.

### Location attributes (your custom fields)

Each location's state payload carries an `attributes` object holding the **custom-field values that
location holds** — the app's field dictionary. That is what lets an automation read "which lamp is
above this shelf" straight off the location, instead of you keeping a parallel mapping table in your
automation config:

```json
{
  "id": "loc-bin-42",
  "name": "Bin 42",
  "itemCount": 7,
  "attributes": { "ha_entity": "light.bin_42", "aisle": "B" }
}
```

Field names are lower-cased with anything non-alphanumeric collapsed to `_`, so a field called
`HA Entity` reads as `ha_entity`. A location with no custom fields publishes `"attributes": {}` — the
key is always there, so a template never has to guard for it. Empty values are omitted, and if two
field names normalise to the same key the first (by field name) wins.

> **⚠️ Upgrading an existing MQTT setup?** Location attributes ride on the state topic whenever
> MQTT publishing is on — there is **no separate flag** for them. So if you were already running
> with `ITEMGUBBINS_BRIDGE_MQTT=on` before this existed, your locations' custom-field values begin
> reaching your broker as soon as you upgrade, without you changing any configuration.
>
> That is the point of the feature, and a broker you run yourself is exactly where this data is
> meant to go. But it is worth a moment's thought if a location holds a field you would rather not
> publish — a door code, an insurance valuation, a supplier's pricing. **Every** custom-field value
> a location holds is published, not a chosen subset, and there is currently no way to exclude one
> field while keeping the others. Until there is, the options are: don't record that kind of detail
> on a *location* (an item field is not published this way), restrict the topic with a broker ACL,
> or leave MQTT publishing off.
>
> Nothing else changed: item custom fields are **not** pushed to MQTT, and no field of any kind is
> readable over HTTP unless a caller explicitly asks for it.

With [discovery](#home-assistant-mqtt-discovery-no-custom-component) on, these arrive as **entity
attributes** on `sensor.itemgubbins_location_<id>`, so an automation reads them directly:

```yaml
# turn on whichever light the location's "HA Entity" field names
service: light.turn_on
target:
  entity_id: "{{ state_attr('sensor.itemgubbins_location_bin_42', 'ha_entity') }}"
```

### The locate topic: "where is X?" for automations

With **`ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS=on`** (the same flag as
[lookup events](#lookup-events--read-triggered-opt-in-separate-flag) — there is no separate one), a
resolved "where is X?" lookup is also published to a single fixed topic, `itemgubbins/locate`, with the
answer flattened to the top level:

```json
{
  "id": "lookup:0123456789abcdef:1751000000000",
  "occurredAt": "2025-06-27T07:33:20.000Z",
  "query": "solder",
  "itemIds": ["item-solder"],
  "locationIds": ["loc-bin-42"],
  "matches": [
    {
      "itemId": "item-solder",
      "itemName": "Solder 0.7mm",
      "placements": [{ "locationId": "loc-bin-42", "locationName": "Bin 42", "quantity": 3 }]
    }
  ]
}
```

Combined with the location attributes above, that is a complete "ask where it is, light that bin"
path in **Node-RED or a plain MQTT trigger, with no `custom_components/itemgubbins` installed**: trigger
on `itemgubbins/locate`, read `locationIds[0]`, and look up that location's `ha_entity` attribute.
(The event also still appears on `itemgubbins/event/lookup.resolved` in its untouched event shape, for
anything consuming the event stream generically.)

> **⚠️ Transient, not retained — deliberately.** Unlike the state topics, `itemgubbins/locate` is
> published **without** the retain flag, and never will be. A retained locate message would be
> re-delivered to every client that connects later, so restarting Home Assistant at midnight would
> light a bin over a question somebody asked at lunchtime. It answers a question asked *now*, so it
> exists only for whoever is listening now.

With the flag off — its default — nothing is ever published to `itemgubbins/locate`.

### Home Assistant MQTT discovery (no custom component)

Set **`ITEMGUBBINS_BRIDGE_MQTT_DISCOVERY=on`** to *also* publish Home Assistant
[MQTT-discovery](https://www.home-assistant.io/integrations/mqtt/#mqtt-discovery) configs
(retained, under the `homeassistant/` prefix — override with `ITEMGUBBINS_BRIDGE_MQTT_DISCOVERY_PREFIX`).
Home Assistant then **auto-creates** the entities with **no `custom_components/itemgubbins` at all** —
this is an *alternative* to the [custom component](../homeassistant/README.md); pick one. It creates,
under a single "itemGubbins" device: `sensor.itemgubbins_items_total`, `sensor.itemgubbins_low_stock_items`,
`sensor.itemgubbins_out_of_stock_items`, `sensor.itemgubbins_locations_total`, a
`binary_sensor.itemgubbins_low_stock` (problem class, `on` when anything is low), a
`binary_sensor.itemgubbins_snapshot_stale` (problem class, `on` when the bridge is knowingly serving
[out-of-date data](#snapshot-freshness-and-health), with the reload counters as entity attributes),
and one `sensor.itemgubbins_location_<id>` per user location — each carrying that location's
[custom fields as entity attributes](#location-attributes-your-custom-fields). The discovery layout is re-published whenever a
location is added/removed/renamed and on every reconnect (so a broker that restarted without
persistence re-learns it). Entity names are **device-relative** — Home Assistant prefixes the
"itemGubbins" device name itself, so they display as *itemGubbins*, *itemGubbins Low stock items*, *itemGubbins
Location Store Room* and so on, never doubled up.

```bash
# verify the bridge is publishing (subscribe to everything under the prefix)
mosquitto_sub -h 127.0.0.1 -t 'itemgubbins/#' -v
```

## Home Assistant reads (opt-in)

Everything else here flows *outward* — itemGubbins publishes inventory state to Home Assistant. This
is the one capability that flows the other way: it lets the app's **"Count by weight"** screen read
a live weight off a Home Assistant **scale entity**, instead of you reading the scale and typing
the figure in.

**Off by default.** With `ITEMGUBBINS_BRIDGE_HA` unset, `/api/v1/scale/*` is a `404` and the app shows
no scale controls at all — manual entry is, and remains, the default path.

### Why the bridge, and not the app directly

The app is served over **HTTPS**, and a browser on an HTTPS page cannot fetch a plain-`http` Home
Assistant on your LAN — mixed content is hard-blocked. The bridge runs on the same network as Home
Assistant and has no such restriction. Routing it this way also keeps your Home Assistant
long-lived token in this git-ignored `.env`, alongside every other bridge secret, rather than in
browser storage — the app never sees it, only the resulting weight.

### Enabling it

```bash
ITEMGUBBINS_BRIDGE_HA=on
ITEMGUBBINS_BRIDGE_HA_URL=http://homeassistant.local:8123
ITEMGUBBINS_BRIDGE_HA_TOKEN=<YOUR_HOME_ASSISTANT_TOKEN>
```

Create the token in Home Assistant under **Profile → Security → Long-lived access tokens**.

> **Read-only, outbound-only.** The bridge is an HTTP *client* here — it opens no extra port. It
> calls exactly two Home Assistant endpoints (list states, read one state) and **cannot call a
> service**, so this path can never switch, unlock or actuate anything in your home.

### Finding Home Assistant instead of typing its URL (opt-in)

The bridge already advertises *itself* over mDNS (see [mDNS / zeroconf discovery](#mdns--zeroconf-discovery))
so Home Assistant can find it. This is the reverse: rather than typing `ITEMGUBBINS_BRIDGE_HA_URL` and
finding out at startup that you mistyped it, let the bridge ask the LAN where Home Assistant is.

```bash
ITEMGUBBINS_BRIDGE_HA=on
ITEMGUBBINS_BRIDGE_HA_DISCOVERY=on
ITEMGUBBINS_BRIDGE_HA_TOKEN=<YOUR_HOME_ASSISTANT_TOKEN>
# ITEMGUBBINS_BRIDGE_HA_URL left unset — the bridge fills it in
```

```text
Home Assistant discovery: looking for an instance on the LAN over mDNS…
Home Assistant discovered on the LAN: "Home" at http://homeassistant.local:8123.
```

**Off by default**, like everything else that touches the network. Three things to know:

- **An explicit URL always wins.** Set `ITEMGUBBINS_BRIDGE_HA_URL` and discovery is skipped entirely —
  it only ever supplies a *default* for a value you left unset.
- **It finds an address, not a credential.** A discovered instance is a suggestion, not a trust
  decision: your long-lived access token is still required, and the bridge still cannot call a Home
  Assistant service. Nothing about what the integration can do changes.
- **Nothing answering is not fatal.** The bridge waits about 2.5 seconds, logs that it found
  nothing, and starts anyway with the scale endpoints unavailable — exactly as it would with no URL
  configured. Set the URL directly and restart.

Home Assistant is asked over the same standard `_home-assistant._tcp` service it advertises to
every other device on your network, and the bridge prefers the *internal* URL Home Assistant
publishes for itself (falling back to the advertised host and port).

### Startup check

When this capability is enabled, the bridge checks Home Assistant once at startup — it lists states
and throws the result away — so a wrong URL or a revoked token is reported in the log immediately
rather than the first time someone opens **Count by weight**:

```text
Home Assistant reachable at http://homeassistant.local:8123 and the access token was accepted.
Home Assistant at http://homeassistant.local:8123 REJECTED the access token — check ITEMGUBBINS_BRIDGE_HA_TOKEN …
Home Assistant at http://homeassistant.local:8123 could not be reached — check ITEMGUBBINS_BRIDGE_HA_URL …
```

The check **never blocks or fails startup**: it runs after the bridge is already listening, so a
Home Assistant that is still booting (or down entirely) costs the bridge's other capabilities
nothing. A failure is a warning; fix the setting and restart, or just try a reading. Only the base
URL you configured is logged — the token never is.

### Timeouts and retries

One read is given a **5-second total budget**, split across **two attempts** (about 2.4s each) with
a 200 ms pause between them. A single busy moment in Home Assistant — an integration reloading, a
recorder flush — therefore recovers silently, while an instance that is genuinely down still reports
in about five seconds rather than ten.

A retry only happens where it could plausibly help: a timeout, a transport failure, or a `5xx` from
Home Assistant. A rejected token (`401`/`403`) or an unknown entity (`404`) is deterministic and
answered on the first attempt.

### Endpoints

| Endpoint | Returns |
| --- | --- |
| `GET /api/v1/scale/entities` | `{ entities: [{ entityId, name, unit }] }` — every entity reporting a convertible mass unit, for the app's scale picker. |
| `GET /api/v1/scale/state?entity_id=…` | `{ entityId, grams, value, unit, lastUpdated }` — the current reading, reconciled to canonical **grams**. |
| `GET /api/v1/scale/stream?entity_id=…` | A `text/event-stream` of those same readings, as they change — see below. |

All three use the same tokens and rate limit as every other endpoint, and all require `bridge:read`
(they read Home Assistant, not your inventory, so no subject permission applies).

> **⚠️ These no longer answer before a snapshot has loaded.** They used to — reading Home
> Assistant rather than your inventory, they needed no data of their own. But identifying the
> caller does: the tokens live in the snapshot, so until it loads there is nobody to
> authenticate and these paths answer `503` like everything else. See
> [Identities & permissions](#identities--permissions).

### Watching a scale live

`stream` holds the connection open and writes one `data:` line per sample, roughly four a second,
so the app can watch a reading settle as parts go on the pan instead of pulling one value at a
time. Each frame is either

```
data: {"ok":true,"reading":{"entityId":"sensor.workshop_scale","grams":1250,"value":1.25,"unit":"kg","lastUpdated":"…"}}
data: {"ok":false,"issue":"unavailable"}
```

`reading` is the exact shape `state` returns. An `issue` of `gone` means the entity has stopped
being a readable scale, and the stream ends after that frame.

Two things are deliberately **unlike** `/api/v1/events`:

- **No replay and no `Last-Event-ID`.** Frames carry no `id:` line, so a reconnecting client
  resumes from the next live sample. Replaying a stale weight is worse than sending nothing — a
  scale's value is only meaningful now.
- **It is not on the event bus.** The bus fans out to webhooks and MQTT as well as SSE, and a
  weight sensor at sensor frequency belongs on neither. This is a separate endpoint that borrows
  the transport, not a new event type.

The same entity gating applies as to `state`, and it is applied **before** any stream opens: a
non-scale (or unknown) entity gets the same `404`, so watching is no more of a read oracle over
your home than reading is. Home Assistant is polled once per *entity* — several clients watching
the same scale share one poll loop — and polling stops the moment the last of them disconnects, so
nothing keeps reading your scale when nobody is looking at it. A `429` is returned when the
concurrent-stream cap (10) is reached.

> **ℹ️ Polling is the phase-1 upstream.** Reading one entity is `GET /api/states/<entity_id>`,
> which is cheap — unlike the picker's list-states read. Home Assistant's WebSocket
> `subscribe_trigger` would be lower-latency and idle-free, and is the intended replacement; it
> changes nothing above this endpoint.

### Only scales can be read, and unknown units are refused

`state` will only read an entity that qualifies as a scale — one reporting a unit the bridge can
convert. **Any other entity, or one that doesn't exist, answers `404` exactly like a missing
entity.** That is deliberate: the token is scoped to your inventory and this one Home Assistant
capability, so the endpoint must not double as a way to probe the rest of your home. A light, a
thermostat or a presence sensor is indistinguishable from an entity that was never there — the
bridge never reports its state, its unit, or when it last changed.

itemGubbins stores mass canonically in grams; a scale reports whatever unit its integration chose. The
bridge converts `mg`, `g`, `kg`, `oz`, `lb` and `st` — and treats anything else as **not a scale**
(so, a `404`) rather than guessing. That strictness is deliberate: a mis-read unit would not
produce a slightly-wrong number, it would multiply the resulting stock count by a factor of a
thousand.

A **genuine** scale that can't be read right now is a `409`, never a `200` with a zero weight:

| Code | Meaning |
| --- | --- |
| `scale_unavailable` | The scale is off, asleep, or its integration has lost the connection. |
| `scale_not_a_number` | The sensor isn't reporting a numeric weight right now. |
| `home_assistant_unreachable` / `home_assistant_unauthorised` | The bridge couldn't reach Home Assistant, or the token was rejected. |

### Using it in the app

In itemGubbins, open an item → **Count by weight**. When a bridge with this capability is configured
(Settings → the same bridge URL and token used for "push to bridge"), the dialog gains a **scale
picker** and a **Read the scale** button; the reading lands in the "Weight on scale" field, in
your chosen weight unit, and everything after that — the tare, the count, the confidence band —
works exactly as it does for a typed figure.

## Permission & security matrix

This is the **single authoritative list** of what the bridge can do and how you turn each
capability on. There are **two independent gates**, and both must let a request through:

1. **What the operator enabled** — the `ITEMGUBBINS_BRIDGE_*` capability flags, set in the
   environment where the bridge runs. The design rule is **read-only by default,
   per-capability opt-in**: with **no capability flag set**, the bridge only ever *reads* your
   snapshot and *serves* read endpoints — it never writes your inventory and never connects out.
   Each capability below is a **separate, deliberate opt-in** that defaults **off** and is
   **logged as an explicit choice at startup**, so what you've enabled is always visible.
2. **Who is asking** — the [identity behind the presented API token](#identities--permissions)
   and the permissions their role holds. This gate can only ever **narrow** the first: a route
   the operator disabled is a `404` for everyone, however permissive the role.

So the flags describe the bridge's *maximum* reach, and the caller's role describes their share
of it. The two are set in different places by design: the operator's choices live where the
bridge runs and need a restart; the caller's live in the app and take effect as soon as the
change reaches the snapshot.

**Always on (no flag) — reads only.** These are pure read *pulls*; they cannot mutate inventory
and open no outbound connection, so they carry no opt-in flag. Each is still gated on its
caller's permissions (the calendar and feeds additionally accept the token as a `?token=` query
parameter — see their sections):

| Surface | Path | Requires | Notes |
| --- | --- | --- | --- |
| REST API + discovery/OpenAPI | `GET /health`, `/search`, `/where`, `/api/v1/*` | `bridge:read` + the route's subject | Read-only; field-selection + OData-style options. See [what each route requires](#what-each-route-requires). |
| OData v4 service | `GET /api/v1/odata/*` | `bridge:read` + the entity set's subject (`items:read`, …) | Read-only; the same reads as the REST twin, in the OData envelope. |
| Custom-field values | `GET /api/v1/{items,locations}…?include=fields` | as the underlying route | Read-only; **opt-in per request** — your custom fields are returned only when a caller asks with `include=fields`, never in a default payload. |
| Item tags | `GET /api/v1/items/{id}`, and `…/items?include=tags` | as the underlying route (`items:read`) | Read-only tag **names**, gated exactly as the item's `capabilities` and custom-field values are — an item's tags travel with the item, and the app likewise shows them to anyone who can read it. Unlike custom-field values they *are* in the item-detail default payload (a tag is part of what an item is), but they stay opt-in on the list endpoints. |
| CSV export | `GET /api/v1/items.csv` | `bridge:read` + `items:read` | Refreshable spreadsheet pull. |
| Calendar subscription | `GET /api/v1/calendar.ics` | `bridge:read` + `bookings:read` | `?token=` accepted (calendar clients can't send headers). |
| Syndication feeds | `GET /api/v1/activity.{rss,atom,json}` | `bridge:read` + `audit:view` | `?token=` accepted. The feeds publish the audit trail, hence `audit:view`. |
| Prometheus metrics | `GET /metrics` | `bridge:read` + `items:read` | Header-only token (no `?token=`). |
| MCP server | stdio (`mcp.mjs`) | — | **No credential and no permission check** — the trust boundary is the OS process; writes are attributed to the System user. |

**Opt-in capabilities — each its own flag, all default `off`.** "Writes inventory?" means the
capability can change your stock (always via the app's own §7.3 sync merge — never bespoke SQL);
"Direction" is whether the capability serves *in*, sends *out*, or advertises on the LAN:

| Flag (`ITEMGUBBINS_BRIDGE_…`) | Turns on | Direction | Writes inventory? | Caller must also hold / secrets |
| --- | --- | --- | --- | --- |
| `ALLOW_WRITES` | [Limited stock and loan writes](#limited-writes-opt-in) — `POST /api/v1/items/{id}/adjust-quantity` \| `/adjust-gauge` \| `/check-out` \| `/check-in` \| `/transfer-stock`, plus the matching [MCP write tools](#write-tools-opt-in) (JSON source only). | inbound (HTTP + MCP stdio) | **Yes** — quantity/gauge adjust, lend & return, and moving stock between locations, round-tripped through the sync merge, attributed over HTTP to the token's owner. A check-out naming an unknown contact also creates that contact. | `bridge:write` + `stock:write` over HTTP (`checkouts:write` instead, for `check-out` / `check-in`) — the flag opens the route, the role decides who may use it. The MCP tools have **no credential and no permission check** (stdio's boundary is the OS process), so enabling this trusts whoever can launch the server. No new operator secret. |
| `ALLOW_PUSH` | [Snapshot push](#snapshot-push-opt-in) — `POST /api/v1/snapshot` (the PWA "push to bridge"; JSON source only). | inbound (HTTP) | **Yes — wider than `ALLOW_WRITES`.** Merges a caller-supplied snapshot into the **whole** served dataset through the app's §7.3 reconcile (no *bespoke* SQL), so it can reshape **any** row — not just a bounded stock delta. | `bridge:write` + `sync:write`. No new operator secret. |
| `EVENTS` | [SSE event stream](#events-webhooks--sse-opt-in) — `GET /api/v1/events`. | outbound (pull) | No — read-only change events. | `bridge:read`. No new operator secret. |
| `LOOKUP_EVENTS` | [Read-triggered lookup events](#lookup-events--read-triggered-opt-in-separate-flag) — one `lookup.resolved` per resolved "where is X?" lookup, published to whichever sinks you enabled; with MQTT on, also to the transient [`itemgubbins/locate`](#the-locate-topic-where-is-x-for-automations) topic. | outbound (push) | No — it is a read; nothing is written. | Nothing beyond the lookup itself — but it publishes the **search text**, so it is deliberately **not** implied by `EVENTS`. |
| `WEBHOOKS` | [Outbound signed webhooks](#events-webhooks--sse-opt-in) (also implies `EVENTS`). Targets are the webhooks configured **in the app** (read from the snapshot the bridge already hydrates) merged with the operator's file/env list. Adds the read-only `GET /api/v1/webhooks/deliveries` log and `POST /api/v1/webhooks/test` (fires a synthetic event at one subscription through the real delivery path). | outbound (push) | No — an event never mutates inventory. | `bridge:read` + `settings:read` for the delivery log; `bridge:write` + `settings:write` to fire a test. Signing secrets in the **git-ignored** `webhooks.json` / `ITEMGUBBINS_BRIDGE_WEBHOOKS_TARGETS` / `ITEMGUBBINS_BRIDGE_WEBHOOKS_SECRETS` / `.env` only. An app-configured webhook may name a secret held here (`secret_ref`) so its value never enters the database; an **unresolvable** ref drops that subscription rather than delivering it unsigned. Delivery to loopback/private/metadata addresses is **refused** unless `ITEMGUBBINS_BRIDGE_WEBHOOKS_ALLOW_PRIVATE=on`. |
| `MQTT` | [Outbound MQTT publishing](#mqtt-publishing-opt-in) — state + events to your broker (a *client* dialling out; no inbound port). Location state includes that location's [custom-field values as attributes](#location-attributes-your-custom-fields) — **all of them, automatically, with no separate flag**, so enabling `MQTT` is what consents to publishing them. | outbound (push) | No — publishes read-only facts only. | Broker `…_MQTT_USERNAME` / `…_MQTT_PASSWORD` in `.env` only; **never logged**. |
| `MQTT_DISCOVERY` | [Home Assistant MQTT discovery](#home-assistant-mqtt-discovery-no-custom-component) configs (sub-flag of `MQTT`), including the location attributes above. | outbound (push) | No. | None new (uses the MQTT connection above). |
| `HA` | [Home Assistant reads](#home-assistant-reads-opt-in) — `GET /api/v1/scale/{entities,state,stream}`, so "count by weight" can read a scale entity, or watch one live. | outbound (pull) | No — reads a weight; the resulting stock change is the user's own action in the app. | `bridge:read`. Home Assistant `…_HA_TOKEN` in `.env` only; **never logged, never sent to the app**. |
| `MDNS` | [mDNS / zeroconf advertising](#mdns--zeroconf-discovery) so HA can auto-discover the bridge (auto-skipped on the loopback default). | LAN advertisement | No — announcement only. | **None** — no credential is **ever** advertised. |

Notes that apply across the table:

- **Writes/push require a JSON snapshot source.** With a raw `.sqlite` source the write and push
  paths stay `404` **even with the flag on** (there is no sync channel to round-trip through) —
  see [Data sources](#data-sources-json-snapshot-or-raw-sqlite).
- **No secret is ever advertised, logged, or committed.** Signing secrets and broker credentials
  live only in the git-ignored `.env` / `webhooks.json`; `.env.example` and `webhooks.example.json`
  hold placeholders only. API tokens and item data are never written to the logs, and the bridge
  stores only a **hash** of each token, never the token itself.
- **Enabling an outbound/write capability and binding the LAN (`ITEMGUBBINS_BRIDGE_HOST=0.0.0.0`) is a
  deliberate double opt-in.** The safest posture keeps the bridge on the `127.0.0.1` default.
- **Access is granted and withdrawn in the app, not here.** No flag in this table mints, widens or
  revokes a caller's access — that is a token and a role, both managed in itemGubbins, both taking
  effect as soon as the change reaches this bridge's snapshot.

The full environment-variable reference (including the non-capability tuning knobs — host, port,
rate limits, topic prefixes, byte caps) follows.

## Configuration reference

The server is configured **entirely from the environment**, so no secret or local path is
ever committed. `serve.mjs` loads a git-ignored `bridge/.env` if present, otherwise it reads
the ambient process environment (so systemd/Docker can supply the values instead).

> **ℹ️ There is no inbound token setting.** Callers authenticate with a
> [per-user API token minted in the app](#identities--permissions), which reaches the bridge in
> the snapshot it already watches — so granting or revoking access needs neither an `.env` edit
> nor a restart. The only credentials configured here are the *outbound* ones the bridge presents
> to your broker and to Home Assistant.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `ITEMGUBBINS_SNAPSHOT_PATH` | **yes** | — | Absolute path to the data source: either the synced `itemgubbins-sync.json` the PWA writes, **or** a raw exported `.sqlite` database. The kind is auto-detected (extension + magic bytes) — see [Data sources](#data-sources-json-snapshot-or-raw-sqlite). |
| `ITEMGUBBINS_BRIDGE_HOST` | no | `127.0.0.1` | Bind address. `127.0.0.1` = loopback only. Set `0.0.0.0` to **deliberately** expose on the LAN (logged as a warning). |
| `ITEMGUBBINS_BRIDGE_PORT` | no | `8787` | TCP port. |
| `ITEMGUBBINS_BRIDGE_RATE_CAPACITY` | no | `60` | Per-client burst (requests back-to-back). `0` disables the rate limiter entirely. |
| `ITEMGUBBINS_BRIDGE_RATE_REFILL` | no | `1` | Per-client sustained rate (requests/second) once the burst is spent. |
| `ITEMGUBBINS_BRIDGE_ALLOWED_ORIGINS` | no | *(hosted app)* | Comma-separated list of **browser origins** allowed to read a bridge response cross-origin (CORS). Defaults to the hosted app origin `https://bootblock.github.io`; **loopback origins (a dev server) are always allowed on top**. Add your own PWA origin here if you self-host the app on another domain and use "push to bridge" from the browser. Set to `*` to restore the old permissive wildcard. Only browsers are affected — a non-browser client (Home Assistant, `curl`, a scrape) sends no `Origin` and is unaffected. See [Cross-origin (CORS) policy](#cross-origin-cors-policy). |
| `ITEMGUBBINS_BRIDGE_MDNS` | no | `off` | Advertise over mDNS so Home Assistant can auto-discover the bridge. `on` to enable. Carries **no secret**; only meaningful when LAN-exposed (auto-skipped on the loopback default). See [mDNS / zeroconf discovery](#mdns--zeroconf-discovery). |
| `ITEMGUBBINS_BRIDGE_MDNS_NAME` | no | `itemGubbins Bridge` | Service instance name shown in a discovery browser. |
| `ITEMGUBBINS_BRIDGE_ID` | no | *(self-minted)* | Pin this bridge's [stable identity](#the-bridges-stable-identity) — how a consumer recognises the same bridge again after its address changes. Normally left unset: the bridge mints one on first start and remembers it. **Not a secret** (it authorises nothing, and is advertised over mDNS by design). Set it to carry the identity across a move to different hardware. |
| `ITEMGUBBINS_BRIDGE_ID_FILE` | no | `bridge-id` | Where that self-minted id is remembered, relative to the working directory. The shipped systemd unit and Docker image already set it to a writable path (`/var/lib/itemgubbins-bridge/bridge-id` and `/state/bridge-id`); mount a volume at `/state` so a **recreated** container keeps its identity. |
| `ITEMGUBBINS_BRIDGE_ALLOW_WRITES` | no | `off` | Enable the opt-in [limited write endpoints](#limited-writes-opt-in) (quantity/gauge adjust, check out & in, move stock between locations) **and the matching [MCP write tools](#write-tools-opt-in)**. **Off by default — the bridge is read-only unless this (or `ITEMGUBBINS_BRIDGE_ALLOW_PUSH`) is `on`.** HTTP writes additionally need the caller to hold `bridge:write` + `stock:write` (or `checkouts:write` for the two loan endpoints); the MCP tools are gated by process launch alone (stdio carries no credential). |
| `ITEMGUBBINS_BRIDGE_ALLOW_PUSH` | no | `off` | Enable the opt-in [snapshot-ingest endpoint](#snapshot-push-opt-in) (`POST /api/v1/snapshot`, the PWA "push to bridge"). **Off by default**; a **separate** opt-in from writes but a **strictly wider privilege** — a push merges caller-supplied content into the **whole** dataset, not a bounded stock delta, so treat it as at least as sensitive as writes. JSON source only. Same rate limit; the caller needs `bridge:write` + `sync:write`. |
| `ITEMGUBBINS_BRIDGE_MAX_PUSH_BYTES` | no | `67108864` | Hard cap (bytes) on a pushed snapshot; default 64 MiB. An over-large push is rejected with `413`. Lower it on a constrained host. |
| `ITEMGUBBINS_BRIDGE_STALE_AFTER_FAILURES` | no | `3` | Consecutive failed snapshot reloads before [`/health`](#snapshot-freshness-and-health) reports the served data as stale (`ok: false`). `0` keeps the counters but never flips `ok`. |
| `ITEMGUBBINS_BRIDGE_EVENTS` | no | `off` | Enable the opt-in read-only [SSE event stream](#events-webhooks--sse-opt-in) at `GET /api/v1/events`. **Off by default** (the path is `404` when off). Implied by `ITEMGUBBINS_BRIDGE_WEBHOOKS`. Same rate limit; the caller needs `bridge:read`. |
| `ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS` | no | `off` | Also emit the **read-triggered** [`lookup.resolved` event](#lookup-events--read-triggered-opt-in-separate-flag) when a "where is X?" lookup resolves. **Off by default and deliberately NOT implied by `ITEMGUBBINS_BRIDGE_EVENTS`** — it publishes the search text, so it is its own explicit choice. Needs a sink (SSE / webhooks / MQTT) to reach. |
| `ITEMGUBBINS_BRIDGE_LOOKUP_EVENTS_DEBOUNCE_MS` | no | `3000` | Window (ms) in which repeated **equivalent** lookups emit once. Clamped to `[0, 600000]`; `0` disables debouncing. |
| `ITEMGUBBINS_BRIDGE_WEBHOOKS` | no | `off` | Enable opt-in signed [outbound webhooks](#events-webhooks--sse-opt-in). **Off by default**; also lights up the event stream (shared pipeline). A webhook never mutates inventory. |
| `ITEMGUBBINS_BRIDGE_WEBHOOKS_FILE` | no | `webhooks.json` | Path to the **git-ignored** JSON webhook-target list. The target **secrets live only here** — never in a committed file. Point it outside the repo, or keep the name matching `webhooks*.json` — that is the shape the `.gitignore` / `.dockerignore` rules match, so a file called anything else is neither kept out of git nor out of a Docker image. |
| `ITEMGUBBINS_BRIDGE_WEBHOOKS_TARGETS` | no | — | The whole target list inline as JSON (wins over the file). Carries secrets, so keep it in the git-ignored `.env` only. |
| `ITEMGUBBINS_BRIDGE_WEBHOOKS_SECRETS` | no | — | Inline JSON `{ "name": "secret" }` map resolving the secret **name** an app-configured webhook may sign with, so the value never enters the database (and therefore never the sync artefact or a backup). Merged over any `"secrets"` block in the targets file. A webhook naming a secret that is not configured is **not delivered** — never delivered unsigned. Keep it in the git-ignored `.env` only. |
| `ITEMGUBBINS_BRIDGE_WEBHOOKS_ALLOW_PRIVATE` | no | `off` | Allow webhook delivery to loopback, link-local, private and cloud-metadata addresses. **Off by default** — a webhook URL is user-supplied and arrives over sync, and the bridge sits on the LAN, so this is the feature's primary SSRF control. Turn it on to reach your own Home Assistant / Node-RED on the LAN. |
| `ITEMGUBBINS_BRIDGE_MQTT` | no | `off` | Enable opt-in [outbound MQTT publishing](#mqtt-publishing-opt-in) (state + events to your broker). **Off by default**; outbound-only (no inbound port). Does **not** expose the SSE HTTP endpoint. |
| `ITEMGUBBINS_BRIDGE_MQTT_URL` | when MQTT on | — | Broker URL: `mqtt://host:port` (plaintext, default port 1883) or `mqtts://host:port` (TLS, default 8883). Any `user:pass@` in the URL is ignored — use the vars below. |
| `ITEMGUBBINS_BRIDGE_MQTT_USERNAME` | no | — | Broker username. Keep it in the git-ignored `.env`. |
| `ITEMGUBBINS_BRIDGE_MQTT_PASSWORD` | no | — | Broker password. `.env` only; **never logged**. |
| `ITEMGUBBINS_BRIDGE_MQTT_PREFIX` | no | `itemgubbins` | Topic prefix every published topic hangs under. |
| `ITEMGUBBINS_BRIDGE_MQTT_CLIENT_ID` | no | `itemgubbins-bridge` | The MQTT client identifier. |
| `ITEMGUBBINS_BRIDGE_MQTT_DISCOVERY` | no | `off` | Also publish [Home Assistant MQTT-discovery](#home-assistant-mqtt-discovery-no-custom-component) configs so HA auto-creates entities with no custom component. Only meaningful when MQTT is on. |
| `ITEMGUBBINS_BRIDGE_MQTT_DISCOVERY_PREFIX` | no | `homeassistant` | HA discovery prefix (match HA's `discovery_prefix` if you changed it). |
| `ITEMGUBBINS_BRIDGE_MQTT_STATE_FILE` | no | `mqtt-retained.json` | Where the bridge remembers which retained topics it has published, so a location deleted **while the bridge was stopped** is still cleared off the broker (and its HA entity removed). Relative to the working directory; the shipped systemd unit and Docker image point it at a writable path. Holds location ids and topic prefixes only — no secret. |
| `ITEMGUBBINS_BRIDGE_HA` | no | `off` | Enable opt-in [Home Assistant reads](#home-assistant-reads-opt-in) so "Count by weight" can read a scale entity. **Off by default** (`/api/v1/scale/*` is `404` when off). Outbound-only and read-only — the bridge cannot call a service. |
| `ITEMGUBBINS_BRIDGE_HA_URL` | when HA on¹ | — | Base URL of your Home Assistant instance, e.g. `http://homeassistant.local:8123`. |
| `ITEMGUBBINS_BRIDGE_HA_TOKEN` | when HA on | — | Home Assistant long-lived access token. `.env` only; **never logged** and never sent to the app. |
| `ITEMGUBBINS_BRIDGE_HA_DISCOVERY` | no | `off` | Find Home Assistant on the LAN over mDNS and use its advertised address when `ITEMGUBBINS_BRIDGE_HA_URL` is unset. **Off by default**; an explicit URL always wins. Supplies an **address only** — the token above is still required. See [Finding Home Assistant](#finding-home-assistant-instead-of-typing-its-url-opt-in). |

¹ Unless `ITEMGUBBINS_BRIDGE_HA_DISCOVERY=on`, in which case the bridge fills it in from the LAN.

A missing required value, an out-of-range port, or a non-numeric rate setting makes the
bridge **fail loudly at startup** (with a secret-free message) rather than serve
misconfigured.

---

## mDNS / zeroconf discovery

So Home Assistant can **auto-discover** the bridge instead of you typing its host and port,
the bridge can advertise itself on the LAN over mDNS / DNS-SD (the same mechanism printers
and Chromecasts use). It is **opt-in and off by default**, **stdlib-only** (a tiny
hand-rolled responder over `node:dgram` — no new dependency), and **read-only**: it only
sends a small announcement describing the already-running HTTP service.

Enable it by setting **`ITEMGUBBINS_BRIDGE_MDNS=on`**. It is only meaningful when the bridge is
**LAN-exposed** (`ITEMGUBBINS_BRIDGE_HOST=0.0.0.0`) — advertising a loopback-only bind to the
LAN is pointless, so on the `127.0.0.1` default it is **auto-skipped** (logged, not an
error). The advertiser starts and stops with the HTTP server.

What is advertised (service type **`_itemgubbins._tcp.local`**):

| Record | Value |
| --- | --- |
| Instance name | `itemGubbins Bridge` (override with `ITEMGUBBINS_BRIDGE_MDNS_NAME`). |
| Port | the bridge's HTTP port. |
| TXT | `server=itemgubbins-bridge`, `api=v1`, `path=/api/v1`, `version=<itemGubbins version>`, `id=<`[stable identity](#the-bridges-stable-identity)`>`. |

The `version=` value is the **itemGubbins release the checkout is on** (e.g. `0.3.0`) — the bridge
has no version of its own to advertise. See [Updating the bridge](#updating-the-bridge).

> **No secret is ever advertised.** The TXT record carries only the API path/version and the
> bridge's [stable identity](#the-bridges-stable-identity) — **never** a credential. Home Assistant
> still prompts for the API token in its UI; discovery only pre-fills the host and port. See
> [`../homeassistant/README.md`](../homeassistant/README.md) for the HA side.

Advertising is **best-effort**: if the mDNS UDP port can't be bound (another responder such
as Avahi already holds it without address-reuse, or multicast isn't permitted), the bridge
logs a warning and carries on serving HTTP normally — discovery just won't be available, and
you can still add the integration manually.

---

## Shared-code mechanism (the important decision)

The single most important design choice for the bridge is **how it reuses the app's pure
search/DB code without forking it** — above all `parseASTtoSQL`, the one SQL translator
that defines itemGubbins' search semantics. A fork would let bridge answers silently drift
from the app's. So the bridge **imports** these modules from `../src`; it never copies
them.

**Decision: a `tsconfig` path alias `@/* → ../src/*`, honoured at runtime by a tiny
zero-dependency ESM loader, with Node's built-in TypeScript support running the code
directly.** No build step, no bundler, no runtime dependencies.

Concretely there are two halves:

| Context | How `@/…` and extensionless imports resolve |
| --- | --- |
| **Type-checking** (`tsc`) and **tests** (Vitest) | The `paths` alias in [`tsconfig.json`](tsconfig.json) and the `resolve.alias` in [`vitest.config.ts`](vitest.config.ts) — exactly mirroring the app's bundler-mode config. |
| **Runtime** (`node bridge/cli.mjs`) | [`loader.mjs`](loader.mjs), a ~40-line ESM `resolve` hook that maps `@/…` → `../src/…` and retries the app's extensionless imports with a `.ts`/`index.ts` suffix. Node then strips the TypeScript types on the fly — see [Requirements](#requirements) for which builds do. |

Why this over the alternatives the plan floated:

- **vs. an npm workspace + `@itemgubbins/core` export map** — the app's source uses `@/…`
  aliases *internally* everywhere, so a package boundary alone wouldn't make it
  Node-resolvable; we'd still need alias resolution. The loader is simpler and touches no
  root config (important while another agent works on the PWA concurrently).
- **vs. compiling with `tsc` to `dist/`** — `tsc` leaves both the `@/` alias and the
  extensionless specifiers unrewritten, so the emitted JS still wouldn't run under plain
  Node. We'd need a bundler or a path-rewriter anyway. The loader avoids the whole build.

The one piece that is a **copy, not a shared import**, is the database *driver*
([`src/node-driver.ts`](src/node-driver.ts)) — a Node-runnable sibling of the app's
test-only `src/test/drivers/memory-driver.ts`. Both implement the same production
`IDatabaseDriver` over `node:sqlite`. The test driver lives under `src/test/**` (excluded
from the app tsconfig and `@/`-aliased for Vitest); rather than widen the app's tsconfig to
drag a test module into a Node build, the bridge keeps a small injected copy. The driver is
plumbing, not search semantics — the thing that must never fork (`parseASTtoSQL`) is
imported.

---

## Requirements

- **Node ≥ 24**, or **Node ≥ 22.18** (LTS) — **not** any Node v23.x build. That floor is the
  overlap of two independent requirements, which is why it isn't simply "the newest thing":

  1. **Built-in TypeScript type-stripping**, because the bridge has no build step and imports
     `.ts` directly. It existed behind `--experimental-strip-types` from Node 22.6, and became
     the default — no flag — in **Node 22.18.0** and **Node 23.6.0** (and every Node 24+).
  2. **`node:sqlite` with FTS5 support**, which itemGubbins' schema requires
     (`CREATE VIRTUAL TABLE … USING fts5`). FTS5 shipped in `node:sqlite` via
     [nodejs/node#57621](https://github.com/nodejs/node/pull/57621), which landed in
     **Node 22.16.0** and **Node 24.0.0** — but was **never backported to the v23.x line**, so
     a v23.x Node (including 23.6+) hydrates every snapshot into a migration failure
     (`no such module: fts5`) however well it runs the TypeScript.

  A **v22.16 or v22.17** build has FTS5 but not unflagged stripping, so it works only if you
  run it yourself as `node --experimental-strip-types …`. That fallback is why the startup
  check below is fractionally more permissive than the package's `engines` range
  (`>=22.18.0 <23.0.0 || >=24.0.0`), which states the floor at which the bridge needs no help.

  **Every entry point checks this before it loads any TypeScript** ([`node-version.mjs`](node-version.mjs)),
  so an unsupported Node stops with a sentence naming the version you have and the version you
  need — rather than a raw `SyntaxError` from a type annotation, which reads like a broken
  checkout.
- The repo-root dev toolchain (Vitest, TypeScript) — the bridge has **no `node_modules` of
  its own** and no runtime dependencies; it borrows the root install. Run `npm install`
  once at the repository root.
- Any app source the bridge imports must stay **strip-only-compatible** — Node's type-stripping
  loader erases types but does not transform code, so no TypeScript parameter properties,
  `enum`, or `namespace` may appear anywhere in the bridge's import graph (they would fail at
  runtime even though they type-check and pass under Vitest's esbuild).

---

## Try it (HA-1 parity CLI)

A throwaway CLI hydrates a snapshot and prints the item count plus one sample item with its
location, driven through the app's real repositories — proof the headless DB matches the
app:

```bash
# Against the synthetic fixture shipped with the tests:
node bridge/cli.mjs bridge/src/fixtures/synthetic-snapshot.json

# Against a real exported snapshot (point it at your synced folder):
node bridge/cli.mjs /path/to/your/itemgubbins-sync.json
```

Expected output (fixture):

```
Active items: 4

Sample item:
  name     : ESP32 Dev Board
  quantity : 7
  location : Shelf 2
  ...
```

## Tests

```bash
# from the bridge/ directory (uses the repo-root Vitest):
npx vitest run --config vitest.config.ts
# or from the repo root:
npx vitest run --config bridge/vitest.config.ts
```

The tests hydrate the **synthetic** fixture ([`src/fixtures/synthetic-snapshot.json`](src/fixtures/synthetic-snapshot.json)
— made-up parts and `*-synthetic` makers only) and assert row counts and a
`parseTextQuery → searchByAst` round-trip, including the power-user `cap:` syntax.

## Type-check

```bash
npx tsc --noEmit -p bridge/tsconfig.json
```

---

## Security & hardening

The bridge is designed to be safe by construction; this is the checklist it satisfies.

- **Read-only by default; every mutation is opt-in and gated.** With **both**
  `ITEMGUBBINS_BRIDGE_ALLOW_WRITES` **and** `ITEMGUBBINS_BRIDGE_ALLOW_PUSH` unset (the default), hydration
  into a *private, in-memory* `node:sqlite` DB is the only write and the snapshot file on disk is
  only ever read — no endpoint mutates anything. The opt-in
  [limited write endpoints](#limited-writes-opt-in) never string-build SQL: they apply a bounded,
  reversible per-item change through the app's **own** repository mutation and round-trip it through
  the §7.3 sync merge, so even when enabled there is no bespoke write path and no risk of sync
  drift. The opt-in [snapshot-ingest endpoint](#snapshot-push-opt-in) runs **no *caller-supplied*
  SQL** either, but it is the **wider** privilege of the two — it merges a caller-supplied snapshot
  into the **whole** served dataset through that same §7.3 reconcile, so it can reshape any row, not
  just a stock level. Both mutate only through the app's own merge; neither is "read-only", so the
  bridge is read-only precisely when **neither** flag is set.
- **Parameterised queries only.** Every query — casual phrase or power-user
  `field:`/`cap:` syntax — is parsed to an AST and translated by the app's single
  `parseASTtoSQL`. SQL is **never string-built** from user input, so there is no injection
  surface; the bridge imports that translator rather than forking it, so its semantics can't
  drift from the app's.
- **An identified caller on every request.** Every request must present an
  [API token minted in the app](#identities--permissions); the bridge resolves it to the user who
  owns it and enforces that user's permissions on the route. A missing, unknown or revoked token
  is a `401`; a valid token whose owner's role doesn't cover the route is a `403`. Only a
  **SHA-256 hash** of each token is ever stored, so a snapshot or backup cannot yield a usable
  credential, and revocation is a hard delete that propagates like any other deletion. The bridge
  holds no inbound credential in its environment at all.
- **Authentication fails closed.** Until the first snapshot has loaded there is nothing to resolve
  a token against, so every route — including the Home Assistant scale reads — answers `503`
  rather than being let through.
- **Capability flags bound what permissions can reach.** A route the operator disabled is a `404`
  for every caller, whatever their role; permissions only ever narrow the operator's choices.
- **Local-bind by default.** The server binds `127.0.0.1` unless you set
  `ITEMGUBBINS_BRIDGE_HOST=0.0.0.0`, which it logs as a deliberate LAN-exposure choice.
- **Plaintext HTTP transport — no TLS, so keep it loopback or trusted-LAN.** The bridge speaks
  `http` only: it has no certificate handling and takes no TLS option. On the loopback default that
  is moot — nothing leaves the host. But once you set `ITEMGUBBINS_BRIDGE_HOST=0.0.0.0` to expose it on
  the LAN, **every request crosses the network in cleartext**, including the `Authorization: Bearer`
  token — and, on the [calendar](#calendar-subscription) and [feed](#feeds--metrics) paths, the
  `?token=` in the URL. A passive observer or an ARP-spoofing peer on the same segment can capture
  that token and replay it for whatever the owning account may do (read, and — if enabled — write
  and push). The **outbound** Home Assistant call has the same exposure the other way: since
  `ITEMGUBBINS_BRIDGE_HA_URL` accepts an `http://` address it will put the long-lived HA token on the
  wire in cleartext, and the [Home Assistant custom component](../custom_components/itemgubbins/api.py)
  likewise reaches the bridge over plain HTTP. So keep the default loopback bind, or confine any
  wider bind to a network you actually trust; to reach the bridge across an untrusted network, front
  it with a **TLS-terminating reverse proxy** (nginx, Caddy, a tunnel) — the bridge stays plain HTTP
  bound to loopback *behind* the proxy — and give it an `https://` Home Assistant URL. This is the
  same weaker posture the token-in-URL trade-off under
  [Calendar subscription](#calendar-subscription) already flags, stated here for transport as a whole.
- **No PII in logs or errors.** Logs are limited to lifecycle lines (bound address, snapshot
  loaded/failed). Item names, query text, tokens, and client IPs are **never logged**, and
  every unexpected failure is collapsed to a generic `500 { "error": "Internal error" }` —
  no SQL, paths, or stack traces leak to the caller.
- **Rate-limited.** See [below](#rate-limiting).
- **No secrets or real data in the repo.** Only [`.env.example`](.env.example) (placeholders)
  is committed; [`.gitignore`](.gitignore) and the repo-root [`.dockerignore`](../.dockerignore)
  block any real `.env`, `webhooks.json`, snapshot, `.sqlite`/`.db`, or `itemgubbins-sync.json`.
  A unit test (`src/lib/docker-context-ignore.test.ts`) checks every rule in both `.gitignore`
  files against `.dockerignore`, so a file that git refuses to track cannot be copied into an
  image layer. Keep local test
  data under `bridge/local/`. The only fixture committed is the fully synthetic
  `src/fixtures/synthetic-snapshot.json` (made-up parts, `example.com`/`localhost` only).
- **Minimal dependency surface.** Zero runtime dependencies — stdlib `node:http` /
  `node:fs` / `node:crypto` (and `node:dgram` / `node:os` for the optional mDNS advertiser,
  `node:net` / `node:tls` for the optional MQTT client) only — so there is no third-party
  supply-chain surface to vet. The MQTT publisher speaks a **hand-rolled**, publish-only subset
  of MQTT 3.1.1 rather than taking a client dependency (see [MQTT publishing](#mqtt-publishing-opt-in)).

### Rate limiting

Each request is charged against a small **per-client (per-IP) token bucket** before any
work, including the token check, so a runaway query loop — a misbehaving automation, a stuck
voice device — can't peg the host. A client may **burst** up to `ITEMGUBBINS_BRIDGE_RATE_CAPACITY`
requests (default 60), then is held to `ITEMGUBBINS_BRIDGE_RATE_REFILL` requests/second (default
1) as the bucket refills. An exhausted client gets `429 Too Many Requests` with a
`Retry-After` header. The key is the socket's source IP — client-supplied
`X-Forwarded-For` is deliberately **not** trusted, so the limit can't be forged away. Set
`ITEMGUBBINS_BRIDGE_RATE_CAPACITY=0` to disable it and rely solely on the LAN/firewall. This is
a backstop, not the security boundary — the identity check and the loopback default are.

### Cross-origin (CORS) policy

The bridge authenticates with a bearer token in the `Authorization` header (never a cookie), so
the token — not the browser's same-origin policy — is the security boundary. But the bridge sits
on the LAN, and a blanket `Access-Control-Allow-Origin: *` would let **any web page the user
happened to be viewing** script requests at it from inside the network — a free scanning /
token-guessing position a remote attacker could not otherwise reach. So the bridge instead grants
CORS only to an **allow-list** of browser origins:

- **By default**, the hosted app origin (`https://bootblock.github.io`), plus **any loopback
  origin** (`localhost` / `127.0.0.1` / `::1`, any port — a page served from your own machine can
  only be you). An allow-listed origin is reflected on **every** response, including errors, so the
  app can read a meaningful error body.
- Any **other** browser origin gets **no CORS header at all** — the browser then blocks the page
  from reading the response, so a hostile page can't tell a valid token from an invalid one (both
  read as an opaque failure). A refused origin is logged **once** with a hint, so a legitimately
  self-hosted app that simply isn't listed is easy to diagnose.
- **Non-browser clients are unaffected.** Home Assistant, a Prometheus scrape, `curl` and the MCP
  server send no `Origin` header, so CORS never applies to them.

If you serve the itemGubbins PWA from your own domain **and** use "push to bridge" from the browser,
add that origin to `ITEMGUBBINS_BRIDGE_ALLOWED_ORIGINS` (comma-separated, e.g.
`https://itemgubbins.example.com`). To deliberately restore the old permissive behaviour, set it to
`*`. The active policy is printed at startup.

## Layout

```
bridge/
  package.json          # no runtime deps; borrows the repo-root toolchain (and deliberately no version field)
  tsconfig.json         # @/* → ../src/* alias (type-check only; bundler resolution)
  vitest.config.ts      # node env + the same @/ alias, pinned to bridge/ as root
  loader.mjs            # zero-dep ESM resolve hook (the runtime half of the alias)
  cli.mjs               # bare-node bootstrap: register loader, import src/cli.ts
  serve.mjs             # bare-node bootstrap: register loader, load .env, import src/serve.ts
  mcp.mjs               # bare-node bootstrap: register loader, load .env, import src/mcp/serve.ts
  Dockerfile            # thin, build-free node:slim image (context = repo root)
  itemgubbins-bridge.service # example systemd unit (hardened, runs as an unprivileged user)
  openapi.yaml          # committed OpenAPI 3 spec for /api/v1 (generated from src/openapi.ts)
  scripts/
    emit-openapi-yaml.mjs # regenerate openapi.yaml from the typed spec (run after editing src/openapi.ts)
  .env.example          # placeholder config only
  src/
    node-driver.ts      # node:sqlite IDatabaseDriver (:memory: or a file copy; sibling of the test memory-driver)
    hydrate.ts          # source → migrated, loaded driver (dispatches JSON vs raw .sqlite)
    sqlite-source.ts    # raw .sqlite front-end: detect source + copy/open/migrate/baseline-check; write-gating
    query.ts            # read-only query core: searchItems / whereIs (transport-agnostic)
    spoken.ts           # pure spoken-answer shaper (the voice UX)
    version.ts          # the bridge's reported build — read from the repo-root package.json, never hand-maintained
    config.ts           # env-driven host/port/snapshot-path/rate-limit (pure, injectable)
    rate-limit.ts       # pure per-IP token-bucket abuse guard (injectable clock)
    server.ts           # node:http server (legacy paths + auth/rate-limit; delegates /api/v1; POST writes)
    write.ts            # opt-in limited writes: apply via app repos → write merged snapshot back (peer-device)
    push.ts             # opt-in snapshot ingest (PWA "push to bridge"): stream body → validate → atomic replace
    openapi.ts          # the OpenAPI 3 document as a typed object (single source of truth)
    openapi-yaml.ts     # tiny zero-dep YAML emitter (object → openapi.yaml)
    watcher.ts          # debounced, atomic snapshot re-hydrate on file change
    serve.ts            # composition root: config → watcher → server → listen
    cli.ts              # throwaway HA-1 parity CLI
    item-detail.ts      # shared item-detail loader (HTTP /items/{id} + MCP get-item, one source)
    mdns/
      records.ts        # pure DNS-SD record/TXT building + question parsing + opt-in/loopback gating
      advertise.ts      # node:dgram multicast lifecycle (announce/respond/goodbye; best-effort)
      records.test.ts   # pure wire-format / TXT / gating / address-pick tests
    mqtt/               # opt-in outbound MQTT publishing (EI-5) — zero-dep, publish-only
      packet.ts         # pure hand-rolled MQTT 3.1.1 codec (CONNECT/CONNACK/PUBLISH/PING/DISCONNECT)
      client.ts         # node:net/node:tls connection shell: connect/CONNACK/keep-alive/reconnect/LWT
      topics.ts         # pure topic + payload builders (status/summary/location/event)
      state.ts          # read-only inventory-state projection through the app repositories
      discovery.ts      # pure Home Assistant MQTT-discovery config builder (no custom component)
      publisher.ts      # orchestrator: EventSink + per-generation retained state + availability
      packet.test.ts / topics.test.ts / discovery.test.ts / state.test.ts / client.test.ts / publisher.test.ts
    mcp/
      tools.ts          # the six read-only itemgubbins_* MCP tools + the five opt-in write tools
      dispatcher.ts     # stdlib JSON-RPC dispatcher (initialize/tools.list/tools.call/ping)
      stdio.ts          # newline-delimited JSON-RPC over stdin/stdout
      serve.ts          # MCP composition root: watcher → stdio server (logs to stderr)
      tools.test.ts     # per-tool shape/not-found/bounds tests over the fixture
      dispatcher.test.ts # JSON-RPC handshake/call/guard tests over the fixture
    api/
      v1.ts             # versioned /api/v1 router (items/locations/categories/capabilities + aliases)
      dto.ts            # stable public DTOs + pure row→DTO mappers
      field-select.ts   # generic fields/include projection engine (parse + validate + lazy project)
      item-view.ts      # item field vocabulary + lazy relational context (SSOT for projectable fields)
      location-view.ts  # location field vocabulary (defaults + the opt-in custom-field values)
      reads.ts          # the shared read engine both envelopes project through (no drift by construction)
      odata-service.ts  # the conformant OData v4 read service at /api/v1/odata (envelope + routing)
      odata.ts          # OData-style option layer: $-alias reader + $orderby parser
      odata-filter.ts   # constrained OData $filter → SearchAST compiler (never bespoke SQL)
      odata-metadata.ts # OData v4 CSDL $metadata builder (+ the real capability restrictions)
      respond.ts        # shared JSON / text / xml / error-envelope helpers (legacy flat + v1 structured)
      params.ts         # shared q / pagination parsing (clamped; $top/$skip aliases)
      limits.ts         # shared request/pagination bounds
      v1.test.ts        # in-process /api/v1 endpoint + pagination + auth + 404 + field-selection + OData tests
      field-select.test.ts # unit tests for the generic projection engine
      item-view.test.ts # item registry drift-guard + lazy-resolution tests
      odata.test.ts     # $orderby validation + alias-reader tests
      odata-filter.test.ts # $filter parser grammar + rejection tests
      odata-metadata.test.ts # $metadata CSDL shape + registry/capability drift-guard tests
      odata-service.test.ts # the whole OData conversation: service doc → $metadata → entity sets
    hydrate.test.ts     # hydration tests over the synthetic fixture
    sqlite-source.test.ts # raw .sqlite source tests (generated synthetic .sqlite, detection, write-gating)
    query.test.ts       # query-core tests over the synthetic fixture
    spoken.test.ts      # pure shaper unit tests
    config.test.ts      # pure env-resolution tests
    rate-limit.test.ts  # pure token-bucket tests (deterministic clock)
    server.test.ts      # in-process HTTP-endpoint + auth + rate-limit tests over the fixture
    server-writes.test.ts # in-process POST write-endpoint routing/gating/validation tests
    server-push.test.ts # in-process POST /api/v1/snapshot routing/gating/error-mapping tests
    write.test.ts       # write core + the gold no-drift LWW/Delta-CRDT round-trip via the real reconcile
    push.test.ts        # push validation + streaming ingest + the watcher-serves-a-pushed-snapshot round-trip
    openapi.test.ts     # spec drift-guard + internal-reference sanity
    watcher.test.ts     # reload/atomic-swap + fs.watch pickup tests
    fixtures/synthetic-snapshot.json
```

## Running it as a service

The bridge is meant to run continuously next to your synced folder. Two supported recipes:

### Run with Docker

A thin, **build-free** image ([`Dockerfile`](Dockerfile)) — single `node:slim` stage, no
`npm install`, no compile. The build **context is the repo root** (the bridge imports the
app's pure modules from `../src`, and reads the root `package.json` for the version it
reports — see [Updating the bridge](#updating-the-bridge)):

```bash
# from the repo root
docker build -f bridge/Dockerfile -t itemgubbins-bridge .

docker run --rm \
  -p 127.0.0.1:8787:8787 \
  -e ITEMGUBBINS_SNAPSHOT_PATH=/data/itemgubbins-sync.json \
  -v /path/to/synced/folder/itemgubbins-sync.json:/data/itemgubbins-sync.json:ro \
  itemgubbins-bridge
```

Notes:

- **No inbound credential goes into the container at all** — callers present an
  [API token minted in the app](#identities--permissions), which arrives in the mounted
  snapshot. The snapshot path (and any outbound broker / Home Assistant credentials) are passed
  at run time, never baked into the image. A repo-root [`.dockerignore`](../.dockerignore) keeps
  every file the two `.gitignore` files refuse to track — a real `.env`, `webhooks.json`,
  snapshot, database, backup archive, or private key — out of the build context as a safety net.
  The bridge image is a single stage, so anything copied in stays in the published layer. **If you built a bridge image before this exclusion existed** and had a real
  `bridge/webhooks.json` in your working tree, that image holds your signing secrets: rebuild it,
  and rotate the secrets on every affected target.
- Mount the snapshot **read-only** (`:ro`) — the bridge only ever reads it.
- Inside the container the process binds `0.0.0.0` (so Docker's port mapping works at all);
  keep it host-local by publishing to `127.0.0.1:8787:8787` as above. To let Home Assistant
  on another machine reach it, publish to the host's LAN IP instead (a deliberate choice).

### Run with systemd

An example unit ships as [`itemgubbins-bridge.service`](itemgubbins-bridge.service). In short: put a
checkout at `/opt/itemgubbins`, create `/etc/itemgubbins-bridge.env` (from `.env.example`, `chmod
640`, holds the snapshot path and any outbound credentials), copy the unit to
`/etc/systemd/system/`, then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now itemgubbins-bridge
journalctl -u itemgubbins-bridge -f      # logs carry no token and no item data
```

The unit runs as a dedicated unprivileged user with a tight sandbox
(`ProtectSystem=strict`, `ProtectHome=read-only`, `NoNewPrivileges`, restricted address
families) — the bridge only needs to **read** the snapshot and listen on a socket. See the
file's header comments for the full walkthrough.

### Where to run it

Anywhere that can see the synced folder and that Home Assistant can reach over the LAN:

- **On the Home Assistant host.** Simplest if HA is on a general-purpose box (an Intel NUC,
  a mini-PC) where you can also run Node ≥ 24 (or 22.18+ LTS) or Docker. Keep the bridge on `127.0.0.1`
  and point the integration at `127.0.0.1:8787` — nothing touches the LAN. (Home Assistant
  OS is a locked-down appliance; prefer one of the other two options there.)
- **On a Raspberry Pi.** A Pi that already mounts the synced folder makes a tidy always-on
  host. Use a 64-bit OS and a Node ≥ 24 (or 22.18+ LTS) build (or the Docker image, which is `arm64`-ready
  via `node:slim`). Expose it with `ITEMGUBBINS_BRIDGE_HOST=0.0.0.0` only if HA runs elsewhere.
- **On a NAS** (Synology, QNAP, etc.). If the NAS is where `itemgubbins-sync.json` already
  lands, run the bridge there in Docker so it reads the snapshot locally with no extra copy.
  Publish the port to the NAS's LAN IP so HA can reach it, and keep the firewall tight.

In every case the bridge re-hydrates **automatically and atomically** whenever the watched
snapshot changes, so it always answers from fresh data without a restart.

---

## Updating the bridge

The bridge **re-reads your data** by itself, but it never **updates itself**. It has no build
step, no published package and no release artefact — by design: it ships as source *inside this
repository* and Node runs the TypeScript directly (see
[Shared-code mechanism](#shared-code-mechanism-the-important-decision)). So it only moves when
you move the checkout it runs from.

### How to update it

| You run it as | Update it by |
| --- | --- |
| A checkout (`node bridge/serve.mjs`, systemd) | `git pull` in the repository, then restart the process. |
| The Docker image | `git pull`, then `docker build -f bridge/Dockerfile -t itemgubbins-bridge .` from the repo root again, then recreate the container. |

`npm install` is only needed again if the **root** toolchain changed — the bridge itself has no
dependencies of its own to install.

### Which build am I running?

The bridge **has no version of its own**. It reports the version of the itemGubbins repository the
checkout is on — the same number the PWA shows on its About screen — because that is the only
thing that actually identifies which code is answering. (`bridge/package.json` deliberately
carries no `version` field: a second, hand-edited number could only ever drift, and did.)

Ask the running bridge directly:

```bash
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8787/api/v1
```

```jsonc
{
  "name": "itemGubbins Bridge API",
  "version": "1.0.0",          // the API *contract* version — see the note below
  "bridge": {
    "version": "0.3.0",        // which itemGubbins release this bridge's checkout is on
    "schemaVersion": 5         // the data-schema generation it expects
  },
  "openapi": "/api/v1/openapi.json"
  // …
}
```

> **ℹ️ Two different versions live in that index.** The top-level `version` is the **API
> contract** version — what the `/api/v1` endpoints promise, which stays put across many
> releases of the software implementing it. The `bridge` block is **which build is answering**.
> They are unrelated numbers; don't compare one against the other.

The same value is what mDNS advertises in its `version=` TXT record and what MQTT discovery
reports as `sw_version`, so a Home Assistant device page shows the bridge's build too.

### `schemaVersion` is the one that matters

Of the two numbers in the `bridge` block, **`schemaVersion` is the one that governs whether the
bridge reads your data correctly.** It is the compatibility generation of the stored schema. A
bridge a release or two behind on `version` is untidy but still reading the snapshot correctly;
a bridge behind on `schemaVersion` may be reading columns that have since moved — the failure
that shows up as plausible-looking but wrong answers rather than an error.

### The app tells you when yours is stale

You don't have to poll this yourself. The itemGubbins app compares the `bridge` block against its
own build and, on the **Sync** screen's bridge section, says so when they differ:

| What the app sees | What it tells you |
| --- | --- |
| Same version, same schema | Nothing — it stays quiet. |
| Older `schemaVersion` | A **warning**: the bridge may misread your data. Update it. |
| Same schema, older `version` | An informational note that an update is available. |
| Newer than the app | A note — usually just a browser tab that hasn't reloaded since the checkout moved. |
| No `bridge` block at all | The bridge predates this reporting, so it is definitely old. |

### What this does *not* give you

Being honest about the limits:

- **No signed or checksummed release artefact.** There is no tarball, tag-based download or
  published image to verify — you get whatever your `git pull` fetched. Verify the *repository*
  (clone over HTTPS/SSH from the canonical remote) if you need provenance.
- **No version pin.** The bridge always reports and runs whatever the checkout is on; there is
  no way to hold it at a version independent of the repository. Pin by checking out a tag or
  commit yourself.
- **No auto-update and no update channel.** Nothing checks for, downloads or applies updates.
  The app's notice tells you drift exists; acting on it is manual.
