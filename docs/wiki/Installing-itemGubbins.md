# Installing itemGubbins

itemGubbins runs in your web browser — there's nothing to download to *use* it. But **installing** it
as an app gives you a proper window, offline reliability, and features like
[[notifications|Reminder-Notifications]]. This page covers both.

## Just open it

itemGubbins is a web app: open it in a modern browser and you're running. Because it's
[[local-first|How-Your-Data-Is-Stored]], your data stays on your device from the very first item.

### Supported browsers

itemGubbins uses modern browser storage (OPFS) to keep your inventory on your device, so it runs on
any current mainstream browser — Chrome, Edge, Firefox and Safari, on desktop and mobile. It's
tested on Chromium-based browsers (Chrome, Edge). Some advanced features degrade gracefully where
a browser doesn't support them (for example, [[notifications|Reminder-Notifications]] are limited
on iOS).

Under the bonnet itemGubbins picks one of two storage engines for its database, whichever your browser
can provide — the faster one where the page is *cross-origin isolated*, and an equally durable
fallback everywhere else (including iOS 16, and networks that strip the headers isolation needs).
Either way your data is stored the same and everything works the same; the
[[Platform widget|Dashboard-and-Widgets]] on the dashboard names the one in use if you're curious.
itemGubbins settles on an engine the first time it stores anything and then sticks with it, so your
data never ends up split between the two.

> **ℹ️ Note**
> On your **first visit**, itemGubbins may pause on a **“Preparing secure storage…”** screen for a
> moment while it sets up its private storage. That's normal, happens only once, and the page
> carries on by itself. If it can't get any further, the screen offers **Start without it**, which
> opens your data on the fallback engine instead — everything works the same.

If itemGubbins can't start, it says *why* on that screen rather than simply blaming your browser —
because usually the browser is fine and something else is withholding the storage it needs. The
common causes, all of which the screen names along with what to try:

- **The address isn't secure.** itemGubbins needs `https://`, or a `localhost` address if you're
  running it yourself. A plain `http://` network address (like `http://192.168.1.10`) won't do.
- **Something is blocking its scripts** — a content blocker, privacy extension, antivirus, or a
  workplace or school network.
- **Site data is blocked** for the site. itemGubbins keeps everything on your device, so “block all
  cookies” and the strictest tracking-protection modes leave it nowhere to store your inventory.
- **You're in a private or incognito window**, which restricts storage and background helpers.

Only once all of those are ruled out does itemGubbins conclude the browser itself is the problem. The
screen also has a **Technical details** section worth including if you
[[report a problem|FAQ-and-Troubleshooting]].

## Install it as an app (recommended)

itemGubbins is an **installable PWA**. Use your browser's *Install* option (often an icon in the
address bar, or a menu item) to add it to your device. Installed, itemGubbins:

- Opens in its **own window**, like a native app.
- Shows an **offline indicator** and keeps working with no connection.
- Can send **[[reminder notifications|Reminder-Notifications]]**.
- Supports **[[kiosk / tablet mode|Kiosk-and-Tablet-Mode]]** with a screen wake-lock.

> **💡 Tip**
> After installing, grant **persistent storage** if your browser asks — it stops the browser from
> evicting your data when the device is low on space. See [[Storage triage|Storage-Triage]].

> **⚠️ Heads-up**
> Your inventory is stored by the browser for the site you installed from. Don't "clear site data"
> for itemGubbins unless you mean to erase it, and keep a [[backup|Backup-and-Restore]]. Installing on
> a new device starts empty — bring your data with [[cloud sync|Cloud-Sync]] or a
> [[backup|Backup-and-Restore]].

## Staying up to date

As an installed app, itemGubbins updates itself in the background and lets you know when a new version
is ready with a small banner, so you're always current without visiting a store. The new version
only takes over when **you** choose **Reload now** — nothing you're part-way through is lost by an
update arriving.

The banner tells you what the update means for your data before you reload:

- **"Your saved data stays intact"** — a normal update. Reloading keeps everything.
- **A reset warning** — while itemGubbins is still pre-release (before 1.0), some updates change how
  data is stored and **can't carry your existing data across**. When that's the case the banner
  says so up front, so you can take a [[backup|Backup-and-Restore]] or
  [[export|Export-and-Import]] first if you want to keep it. See
  [[How your data is stored|How-Your-Data-Is-Stored]] for why this happens before 1.0.

If you're not ready to update, you have two choices on the banner:

- **Remind me later** — hides it for a while; it comes back so you don't forget.
- **Skip this version** — sits out this particular version for good. The banner stays away until an
  even newer version is released, then reappears so you can decide again.

> **ℹ️ Note**
> If you have itemGubbins open in more than one tab or window, only the one you chose **Reload now**
> in switches over straight away. The others keep working on the old version until they need a
> part of the app they haven't loaded yet, at which point they refresh themselves onto the new
> version — you may see a brief reload as that happens.

> **⚠️ Heads-up**
> Skipping or postponing a reset-warning update doesn't remove the risk — it just delays it. Keep
> your own [[backups|Backup-and-Restore]] until itemGubbins reaches 1.0, after which updates will always
> preserve your data.

## Going back in the installed app

Installed, itemGubbins has no browser toolbar, so your device's own **Back** button or edge swipe is
the only Back there is. It closes whatever is on top of the screen first:

- A **dialog, panel or drawer** — Back closes it, exactly as its **✕** or `Escape` would.
- The **scanner** — Back leaves the camera and returns you to the screen you opened it from.
- Nothing open — Back goes to the previous screen, then out of the app.

Dialogs close one at a time, innermost first, so a dialog opened from inside another takes you
back to the one underneath rather than all the way out.

> **ℹ️ Note**
> Back is a *dismissal*, not a shortcut past anything. A dialog that is part-way through saving
> still refuses to close until it finishes, and one holding an unsaved draft still asks before
> discarding it.

> **⚠️ Heads-up**
> Closing the scanner clears anything queued in a [[continuous
> scan|Continuous-Scan-and-Batch-Actions]] that you haven't applied yet — by Back, by `Escape` or
> by the **✕** alike. Finish the batch before you leave.

## What next?

- **[[Quick start|First-Run-and-Quick-Start]]** — add your first item.
- **[[Core concepts|Core-Concepts]]** — the model behind the app.
- **[[Cloud sync|Cloud-Sync]]** — use itemGubbins across devices.
- **[[Self-hosting with Docker|Self-Hosting-with-Docker]]** — serve itemGubbins from your own machine
  instead of the hosted site.
