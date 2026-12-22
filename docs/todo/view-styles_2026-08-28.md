# Additional inventory View styles — grounding research (2026-08-28)

> **Status:** 🟢 ACTIVE — **V1 (Gallery) and V2 (Compact list) shipped 2026-08-28**; `V3`–`V4`
> remain shortlisted and unbuilt, `V5`–`V8` held, §7 records what was rejected and why. §1 and §3
> describe the View axis *before* those two landed and are kept as the research record; the
> paragraphs marked **Shipped** say what changed.

Answers issue [#444](https://github.com/BootBlock/itemGubbins/issues/444): *what other visual styles do
people want when they browse an inventory or a collection, and which of them should itemGubbins add?*

**What this document is not.** No user was interviewed and no telemetry exists, so nothing here is
evidence of what *itemGubbins'* users want. It is desk research: the view types comparable products ship
and document publicly, plus a keyword sample of one comparator's issue tracker, read against the
data itemGubbins actually holds. Every claim about the codebase was checked by search against `main` at
`9e317b18`; every claim about another product is sourced in §3.

---

## 1. Where the View axis stands today

The **View** axis is the inventory grid's "how is this drawn" control, orthogonal to grouping
(how the list is arranged) and sorting (how it is ordered). Five modes existed when this was
written, listed in [`view-modes.ts`](../../src/features/inventory/view-modes.ts):

| Mode | Key | Draws |
| --- | --- | --- |
| Card | `visual` | One card per item, photo-led |
| Data | `data` | One dense row per item |
| Table | `table` | A spreadsheet grid of columns |
| Location map | `map` | The whole collection, spatially |
| Value treemap | `treemap` | The whole collection, by value |

Two shapes, not one. The first three are **per-item** renderers driven by the virtualised
[`ItemList`](../../src/features/inventory/components/ItemList.tsx) / `GroupedItemList`, and the type
system enforces that: `ItemDensity` is `Exclude<LayoutDensity, 'map' | 'treemap'>`
([`useLayoutStore.ts:52-60`](../../src/state/stores/useLayoutStore.ts#L52-L60)). The last two are
**whole-collection visualisations**, intercepted before the list and rendered by their own
components ([`InventoryScreen.tsx:1365-1380`](../../src/features/inventory/InventoryScreen.tsx#L1365-L1380)),
with pagination and the item-count control hidden.

**Shipped.** V1 and V2 added two more per-item modes — `gallery` and `compact` — so the control
now offers seven. Both went in as full modes, not as Card options; §4's V1 fork is answered under
that heading.

That split is the single most useful fact for costing anything below. A new **per-item** view is a
row renderer plus a row-height entry, and it inherits virtualisation, selection, grouping, sorting,
filtering and the URL state for free. A new **whole-collection** view is a screen-sized component
that must fetch its own set, and inherits none of that. The split bounds the work; it does not by
itself make a per-item view cheap, because the renderer can still be the hard part.

## 2. What itemGubbins can key a view on

A view style is only as good as the axis it draws. These exist today:

- **A photo.** `item_images` holds a `thumbnail_blob` plus a full-resolution OPFS path, ordered by
  `position` ([`v1-initial.ts:1143-1152`](../../src/db/migrations/v1-initial.ts#L1143-L1152)) — so a
  first image per item is cheap, and a large one is available on demand.
- **A place.** `location_id` is `NOT NULL` on every item, and the location tree is already
  hierarchical, coloured and drawn spatially by the Location map.
- **A category and tags.** Both optional, both already faceted in the filter bar.
- **A status.** Eight of them — `low-stock`, `out-of-stock`, `on-order`, `expiring`, `warranty`,
  `on-loan`, `overdue`, `maintenance-due`
  ([`status-filter.ts:49-60`](../../src/db/repositories/item/status-filter.ts#L49-L60)).
- **Dates.** `acquired_at`, `warranty_expires_at`, `expiry_date` on the item, plus lot expiry on
  `stock_batches`, maintenance schedules, checkouts and bookings. The
  [agenda seam](../../src/features/calendar/agenda.ts) already folds the forward-looking ones into
  a single chronological feed. `acquired_at` is a past date, so it has no lane there.
- **A value.** `purchase_price`, `cost_per_unit_of_measure`, and the valuation seam the treemap
  already consumes.
- **A quantity and a fill level.** `quantity`, and the four gauge scalars for a consumable.

What does **not** exist, and would have to be built first for the views that need it: a
**workflow status a user can set** (the eight statuses above are all *derived*, so nothing can be
dragged between them), an item-to-item **ordering** a user controls, and any **repeating** custom
field ([weak-item-archetypes §2](weak-item-archetypes_2026-07-31.md)).

## 3. What comparable products ship

Two families, and they want different things.

**Database and workspace tools** converge on nearly one list. Airtable's own docs name grid, form,
calendar, gallery, kanban, timeline, list and gantt
([Airtable](https://support.airtable.com/docs/getting-started-with-airtable-views)). Notion's name
table, board, timeline, calendar, list, gallery and chart
([Notion](https://www.notion.com/help/views-filters-and-sorts)). Six types appear on both lists —
grid/table, list, gallery, calendar, timeline and kanban/board — and that is about as close to a
consensus vocabulary as this space has.

When this was written itemGubbins held three of those six on the View axis, two of them loosely. Table
was exact. Card is a responsive multi-column grid of photo-led cards, which is structurally a
**gallery** rather than a distinct type. Data stood in for **list**, though at 60px a row it is a
dense row rather than the minimal single line the comparators mean. Calendar exists, but as a
[separate screen](../../src/features/calendar/CalendarScreen.tsx) rather than a way of looking at
the inventory. Only **timeline** and **board** were absent outright, and `map` and `treemap` match
nothing on the list — they are itemGubbins' own additions to the vocabulary.

**Shipped.** With V1 and V2 in, itemGubbins now holds **four** of the six outright — grid/table,
gallery, list and, still separately, calendar — and neither of the two loose fits is doing
stand-in duty any more: Gallery is a gallery in the comparators' sense rather than a grid of
cards, and Compact is the minimal single line they mean by "list", with Card and Data left to be
themselves. **Timeline** and **board** (V5 and V4) remain the only two absent.

**Collector and home-inventory tools** are built around a different idea: the collection should
*look like* the collection. CLZ sells cover art as the point of the app, and its release notes
record adding cover thumbnails to the plain list view ([CLZ](https://clz.com/)). Delicious Library's
whole identity was a wooden shelf with the spines out, and that is still what it is remembered for
two decades on ([The Big Bookcase](https://www.bigbookcase.com/articles/delicious-library)).

The gap between the two families is the finding: itemGubbins' five modes all sit in the
**workspace-family** vocabulary, and none of them is built to make a collection *look* like one.
Whether that matters depends on an audience assumption this document cannot test — that some of
itemGubbins' users are collectors rather than stock-keepers. Note it as an assumption, not a fact.

**What users actually ask for — a small negative result.** The two paragraphs above are product
documents, so they show what each vendor *built*, not what anyone *requested*. The nearest thing to
a demand sample available is the public issue tracker of the closest open-source comparator,
[Homebox](https://github.com/sysadminsmedia/homebox/issues). Searching it for *gallery view*, *card
view*, *grid view*, *view mode*, *kanban*, *photo wall* and *compact* returns **no request for a new
view type at all**. What it does return is
[#209, customising which columns the table view shows](https://github.com/sysadminsmedia/homebox/issues/209),
and a cluster about sort order not surviving a refresh and about thumbnails.

Two things follow. First, nobody is asking for view styles *by name*, so §4's ordering rests on
inference rather than on demand. Say so, and do not dress it up. Second, of the three themes the
search did surface, the one about presentation — choosing which columns a table shows — is already
built here. The card-field picker (backlog E1,
[`card-fields.ts`](../../src/features/inventory/card-fields.ts)) chooses and orders the attributes a
card shows, and the Table view's middle columns are that same picker's output
([`ItemTable.tsx:32-34`](../../src/features/inventory/components/ItemTable.tsx#L32-L34)). The other
two themes — sort order surviving a refresh, and thumbnails — are not view-style questions and are
out of scope here.

A keyword search of one tracker is thin evidence. Treat it as a prompt to look harder, not as a
settled answer.

## 4. The recommended shortlist

Ordered by value per unit of work. All four are per-item renderers, so all four inherit the list
plumbing from §1 — virtualisation, selection, grouping, sorting, filtering, URL state. That bounds
what each one costs; it does not make each one small. V1 and V2 are small. V3 and V4 each need a
question answered before they can be scheduled, and §8 says which.

### V1 — Gallery

A photo-first grid with the metadata reduced to a caption: image, name, and one configurable line.
Bigger images than Card, several to a row, no chrome between them.

*Why.* This is the collector family's whole idea, at the size the photo is the point rather than a
thumbnail on a card.

*But note the overlap, because it decides the shape of the work.* Card is **already** a gallery
structurally — a responsive multi-column grid of photo-led cards (§3). What separates Gallery from
Card is not the layout but the **tile**: larger image, less metadata, no card chrome. So there is a
fork here, and it should be settled before any code:

- **As a sixth mode.** Honest if the tile differs enough to be a different way of reading the list.
  Costs a renderer, a `LIST_ROW_HEIGHT` entry, an icon and two catalog keys.
- **As Card options** — image size, and whether the card's field list is shown. Cheaper, and it is
  the same shape as the one presentation request §3's tracker sample actually found. itemGubbins already
  owns the picker that would carry it
  ([`card-fields.ts`](../../src/features/inventory/card-fields.ts)).

The second is the better first move. It reaches the same visual result, and if it proves popular the
mode can follow with the tile design already settled.

**Shipped — as a sixth mode, not as Card options.** The fork was settled the other way once the
two tiles were drawn side by side, because the premise above turned out to be wrong: Card is *not*
already a gallery. Its picture is a 44px thumbnail beside the name, and the rest of the card is a
labelled field list, a hero metric, a ± stepper and an action footer. Reaching the Gallery tile
from it would have meant options that hid four of those five things — which is not an option, it
is a second mode wearing the first one's name. Drawn as its own mode the boundary states itself: a
card is a record with a picture on it, a tile is a picture with a caption. The boundaries between
all four per-item modes are written down in
[`view-modes.ts`](../../src/features/inventory/view-modes.ts) so the next one added has to say
where it sits.

The no-photo case went the way this section expected: the category glyph fills the picture box,
ungated by the card-watermark setting (in Gallery the glyph *is* the picture), with a neutral
package glyph behind it for an item that has neither.

*Data.* `item_images.thumbnail_blob`, already loaded for Card. Nothing new.

*Cost.* Small either way. One decision is unavoidable in both: what an item with **no** photo looks
like, because a wall of placeholders is worse than a list. The category glyph watermark
([`CategoryGlyphWatermark.tsx`](../../src/features/inventory/components/CategoryGlyphWatermark.tsx))
is the obvious fallback.

### V2 — Compact list

One line per item, no photo, no card: the name and the key field. Denser than Data.

*Why.* It is the other half of the same axis, and the cheap one. Data is dense *for a row with a
thumbnail* — 60px a row
([`list-window.ts:25`](../../src/features/inventory/list-window.ts#L25)) — which is still three or
four times a text line. Whether anyone wants the tighter option is untested here; the argument is
only that both comparators name a "list" type separate from their table, Notion describes its own
as a minimal layout, and itemGubbins has no equivalent of it.

*Data.* None beyond what a row already reads.

*Cost.* The smallest change on this page. It is close enough to Data that the two should be
specified together, so they do not converge into the same thing.

**Shipped.** Specified against Data as this warned, and the separation held: Compact drops the
corner badge, the stock value and the whole field summary, keeping the name, one value and the
action menu on a single unframed line at roughly half a Data row's height. The "one value" is the
first of the user's configured card fields that the item has actually filled — the same rule as
the Gallery caption, so the picker (backlog E1) governs both rather than a second preference.

### V3 — Shelf

Items drawn as spines or boxes standing side by side inside their location, sized by the item rather
than by the grid. The location is the shelf, and the items sit on it.

*Why.* It is the one candidate here that no comparable product ships, and the only one that would
make itemGubbins look unlike a spreadsheet. It fits itemGubbins specifically, because itemGubbins already knows
the location tree and already draws it spatially — a shelf view is the Location map's data at
reading scale, not a new dataset. The precedent is Delicious Library (§3), not a filed request:
nobody has asked for this, so it is a bet on the collector half rather than a response to demand.

*Data.* `location_id` plus the first image. Optionally `quantity`, for the width of a stack.

*Cost.* Higher than V1 and V2, and the honest risk on this list — it is per-item, but grouped by
construction, which is the open question §8 sets out.

### V4 — Board

Columns of cards, grouped by a chosen axis — category, tag, location or status — with a count per
column.

*Why.* It is on both comparators' lists, and it makes one question legible that the current views
answer badly: *what is the shape of the pile?* Sixty items across four categories read as four
columns; as a list they read as sixty rows. That is a claim about the drawing, not about anyone
having asked for it.

*Data.* Category, tag, location and status all exist, and all four are already faceted.

*Cost.* Moderate, with one caveat that must be stated up front: **the columns are read-only.** Every
axis itemGubbins could group by is either a derived status or a field with its own editor, so dragging a
card between columns is not a free consequence of drawing the board. A board that looks draggable
and is not is worse than one that plainly is not, so the first version must not imply it.

## 5. Held, not rejected

- **V5 — Timeline.** Items on a horizontal date axis. Every date it needs exists, but the
  [Calendar screen](../../src/features/calendar/CalendarScreen.tsx) already answers "what is coming
  up" from the agenda seam. Revisit only if a *per-item* time question turns up that Calendar
  answers badly.
- **V6 — Comparison.** Two to four items side by side, field against field. The case for it is that
  a collection with near-duplicates makes the difference between two rows hard to see, not that
  anyone has asked. It is also arguably a selection action rather than a view mode, which is the
  reason it is held rather than shortlisted.
- **V7 — Fill wall.** Every gauge item as a bar, sorted by how empty it is. Narrow, because it
  serves one tracking mode, but it serves that mode better than anything currently does.
- **V8 — Label sheet.** The inventory laid out as it would print. The
  [labels](../../src/features/inventory/labels) and
  [Catalogue](../../src/features/reports/CatalogueScreen.tsx) surfaces already cover most of this.
  The open question is only whether the *browsing* screen should preview it.

## 6. What any new mode costs beyond its renderer

Adding a mode is not only the drawing. Each one needs, in the same change:

1. A `LAYOUT_DENSITIES` entry ([`useLayoutStore.ts`](../../src/state/stores/useLayoutStore.ts)),
   and — if it is per-item — a `LIST_ROW_HEIGHT` entry
   ([`list-window.ts`](../../src/features/inventory/list-window.ts)). The row-height object
   is indexed by `ItemDensity`, so `tsc` rejects a new per-item mode until the entry is added.
   Since V1/V2 the per-item render fork is one `switch` in
   [`ItemPresentation.tsx`](../../src/features/inventory/components/ItemPresentation.tsx), and the
   layout answers (column width, row and section classes) are data in
   [`density-layout.ts`](../../src/features/inventory/density-layout.ts) — so a mode is a case and
   a record entry rather than a branch in each of the three call sites. A multi-column mode needs
   only a `DENSITY_COLUMN_WIDTH` value; `useColumns` reads it.
2. A descriptor in [`view-modes.ts`](../../src/features/inventory/view-modes.ts) with an icon and a
   `labelKey`, plus that key in `en.json` **and** `de.json`. The catalog-drift test holds the
   English `label` byte-identical to `en.json`, so the two cannot drift silently, and
   `view-modes.test.ts` fails if the descriptor list and `LAYOUT_DENSITIES` disagree — a mode in
   the union with no descriptor is unreachable from the menu.
3. A `normaliseDensity` path, because a persisted value from an older release must still land
   somewhere. In practice this is free: it reconciles against `LAYOUT_DENSITIES` itself, so
   step 1 supplies it — but check the store's own test fixtures, which name a
   plausible-but-unknown density that a new mode could accidentally make real.
4. Wiki coverage. The View control is user-facing, so [`docs/wiki`](../wiki) must describe any mode
   that ships, with a regenerated screenshot.

## 7. Rejected

- **Chart view.** [Reports](../../src/features/reports) is where analysis lives. A chart *of* the
  inventory is not a way of *browsing* the inventory, and putting one on the View axis would blur a
  boundary that is currently clean.
- **Form view.** Airtable ships one because it collects other people's submissions. itemGubbins has a
  create dialog and an import path, so a form view would serve nobody.
- **Feed view.** [Activity](../../src/features/activity) already is one.
- **A second map.** The Location map exists. A geographic map would need coordinates the schema does
  not hold, to answer a question — "where in the world is this?" — that no filed issue asks.

## 8. Suggested next step

Take V1 and V2 together as one change. They share the renderer plumbing, they are the two cheapest,
and shipping them at once forces the Card / Gallery / Data / Compact boundaries to be drawn
deliberately rather than one at a time. Settle V1's fork first: a Card option, or a sixth mode.

Each of the other two has a question to answer before it is scheduled, and neither is a coding
question:

**Shipped.** V1 and V2 landed together as one change, as recommended. What remains below is
unchanged and unstarted.

- **V3 — does a shelf mean anything outside `grouping=location`?** It is grouped by construction, so
  it either forces that grouping or defines a fallback. Answer it with a throwaway prototype, not on
  paper.
- **V4 — is a board with read-only columns still worth having?** Nothing itemGubbins can group by is
  draggable, so the answer decides whether V4 exists at all.

Nothing here is urgent. §3 found no comparable tool's users asking for a new view type, and the one
presentation request it did find is already built here. So the shortlist is a quality bet on the
audience assumption §3 names, not a response to a reported gap — which is the honest framing for
scheduling it, and the reason V1 and V2 lead. They cost least if the assumption is wrong.
