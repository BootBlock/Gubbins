# Kiosk & tablet mode

Running itemGubbins on a **wall-mounted tablet** in the workshop or store? **Kiosk mode** keeps the
screen awake and the interface contained, so a shared display stays usable all day without
fiddling.

**Where to find it:** **Settings → Dashboard → Kiosk & display**.

## What it does

Turn kiosk mode on and itemGubbins:

- **Keeps the screen awake** with a wake-lock, so the tablet doesn't sleep mid-task.
- **Contains touch and selection** on the dashboard, so stray taps and text-selection don't
  disrupt a display people walk up to and use.

It pairs naturally with an [[installed|Installing-itemGubbins]] app running full-screen in its own
window.

> **💡 Tip**
> Kiosk mode is great with a lean **[[module set|Modular-UI]]**: hide everything the shared tablet
> doesn't need, switch kiosk on, and you've got a focused, always-on inventory station.

> **ℹ️ Note**
> The screen wake-lock depends on browser/device support and only holds while itemGubbins is in the
> foreground — it's a convenience for a dedicated display, not a guarantee the screen never sleeps.

## Large-format displays

On tablets and foldables, itemGubbins also **widens its layout** to make better use of the extra room —
so a big screen isn't just a stretched phone view.

## Phones & narrow windows

The same adaptation runs the other way. Below tablet width, screens that normally show a list beside
its details — the location tree on **Inventory**, the project list on **Projects** — move that list
into a **panel that slides in from the left**, reached from a button above the content. The details
then get the whole width instead of a sliver of it.

Nothing is removed: the panel holds the full list, search and all, and closes as soon as you pick
something. It follows the **width of the window**, not the kind of device, so a narrow desktop
window or a zoomed-in page adapts too. See
[[Locations & stock|Locations-and-Stock]] and [[Projects & BOM|Projects-and-BOM]].

## Related pages

- **[[Installing itemGubbins|Installing-itemGubbins]]** — running full-screen as an app.
- **[[Modular UI|Modular-UI]]** — trimming the interface for a shared device.
- **[[Dashboard & widgets|Dashboard-and-Widgets]]** — what a kiosk display shows.
