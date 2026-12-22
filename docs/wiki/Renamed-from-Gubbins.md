# Renamed from Gubbins

**Gubbins** is now called **itemGubbins**. It is the same app, from the same author. This page
tells you what moves by itself and what you must change.

| What | What you do |
| --- | --- |
| Items, photos and settings in this browser | Nothing. They move the first time that you open itemGubbins. |
| Backups and archives that Gubbins made | Nothing. itemGubbins can restore them. |
| Printed QR labels | Nothing. They continue to work. |
| The installed app | [Install itemGubbins, then uninstall Gubbins](#the-app-in-your-browser). |
| Cloud sync to a folder | [Choose the folder again](#cloud-sync). |
| `web+gubbins://…` links | [Change them](#links-and-labels). |
| The bridge, MQTT, webhooks and AI assistants | [Change the names in your configuration](#the-bridge). |
| Home Assistant | [Add the integration again](#home-assistant). |
| The browser extension | [Install it again](#the-browser-extension-and-docker). |

## The app in your browser

The new address is **<https://bootblock.github.io/itemGubbins/>**. If you used
the old address before, your browser can still show the old app there. Accept its update, and it sends you to
the new address.

Open the new address in the same browser, on the same device. itemGubbins then finds your items,
photos and settings, and continues to use them. You do not need to move anything.

If you installed the app, do these steps:

1. Close every window and tab of the old app.
2. Open the new address and check that you can see your items.
3. Install itemGubbins from the new address.
4. Uninstall the old Gubbins app. If your browser offers to delete the site's data, **do not
   accept**. Both apps use the same storage, so that deletes your items.

> **💡 Tip**
> Make a [[backup|Backup-and-Restore]] before you start. itemGubbins can restore a backup or an
> archive that Gubbins made.

### If some photos did not move

itemGubbins moves your photos to storage of its own. If a photo cannot move, a notice at the top of the
app tells you how many photos stayed, and which items and locations they belong to. You can still see
these photos in itemGubbins, and a backup includes them.

- Do not open the old Gubbins app while you see this notice. It can delete the photos that did not move.
- itemGubbins tries again while it is open, and each time that it starts. To try at once, choose
  **Move now**.
- If the photos still do not move, close every window of the old app. Then make sure that the device has
  free space.

If your items cannot move, your photos stay with them in the old app, and you can continue to use it.

### If an old tab or the old app is open

Only one tab or window can use your data at a time. This is also true for Gubbins and itemGubbins together.

- If itemGubbins says that it is already open elsewhere, close every tab and window of the old app.
  itemGubbins then continues by itself.
- If the old app says that it is already open elsewhere, close it and use itemGubbins.
- If the old app offers an update, accept it. This is true for a browser tab and for the installed app. The app
  then opens itemGubbins.

Do not add items in the old app after itemGubbins has your data. The old app no longer has your items, so
it starts with a new and empty database. What you add there does not come into itemGubbins by itself.

### If a notice says that there is a separate database

If you added items in the old app after the move, itemGubbins shows this notice: **This device has a separate
database from the old Gubbins app**. Your inventory in itemGubbins is safe, and it has not changed.

To add those items to your inventory:

1. Choose **Save a copy**. The file is a normal [[backup|Backup-and-Restore]]. It also contains the photos of
   the old app, but not its settings.
2. Open **Sync → Backup & restore**, and restore that file with **Merge**. If the Sync module is off, switch it
   on in [[Modules|Modular-UI]] first.
3. Check that you can see the items.

If a record is in both databases, the version that was changed last stays. A record that you deleted in itemGubbins
after its last change in the old app stays deleted, unless a new item needs it. For example, a location comes back
if a new item is in it. The built-in roles stay as they are in itemGubbins.

After you save the copy, the notice shows **Delete the old database**. itemGubbins asks you before it deletes. This
button deletes only the old database and the photos that are in the copy. If you did not get the file, choose
**Save again**. If your browser cannot confirm that it saved the file, itemGubbins asks you to check for it. If you added something in the old app after you saved the copy,
itemGubbins deletes nothing, and you must save a new copy.

If itemGubbins cannot read all of the old database, the notice tells you that the copy is not complete. The old
database then stays on the device, and the notice does not offer to delete it. If itemGubbins cannot read the old
database at all, the file has the database as it is stored. You cannot restore that file in itemGubbins, but a
recovery tool for SQLite databases can possibly read it.

To hide the notice, choose **✕**. The old database stays on the device, and the notice comes back only if the
old app changes that database.

> **ℹ️ Note**
> With the [[Users module|Users-and-Accounts]] switched on, you see this notice only if your
> [[role|Roles-and-Permissions]] has **Backups → View**. To restore the copy, you also need **Backups →
> Change**. To delete the old database, you need **Storage → Change**.

## Links and labels

Printed QR labels continue to work.

If you keep `web+gubbins://…` links in notes or in another app, change them to
`web+itemgubbins://…`.

## Cloud sync

The sync file has a new name, `itemgubbins-sync.json`. Update every device before you sync again,
because an older version continues to use the old file. For [[Cloud sync|Cloud-Sync]] to a folder,
choose the folder again. If you host the app yourself and use Google Drive, add the new app address
to the authorised redirect addresses of your Google client.

## The bridge

The names that the bridge uses have changed, and it does not read the old ones. Change them in your
configuration before you start the new version.

| What | Old name | New name |
| --- | --- | --- |
| Environment variables | `GUBBINS_…` | `ITEMGUBBINS_…` |
| Snapshot file | `gubbins-sync.json` | `itemgubbins-sync.json` |
| Service file | `gubbins-bridge.service` | `itemgubbins-bridge.service` |
| MQTT topics, if you did not set a prefix | `gubbins/…` | `itemgubbins/…` |
| MQTT client name, if you did not set one | `gubbins-bridge` | `itemgubbins-bridge` |
| MQTT entities in Home Assistant | `gubbins_…` | `itemgubbins_…` |
| Prometheus metrics | `gubbins_…` | `itemgubbins_…` |
| Webhook headers | `X-Gubbins-…` | `X-ItemGubbins-…` |
| AI assistant (MCP) tools | `gubbins_…` | `itemgubbins_…` |
| Network discovery | `_gubbins._tcp` | `_itemgubbins._tcp` |

Some things outside the bridge also know the old names:

- **MQTT:** your broker can keep the last messages under the old topics. Delete those messages, or Home
  Assistant can continue to show the old entities as unavailable.
- **Webhooks:** a receiver that checks the signature must read the new header.
- **AI assistants:** if your assistant has a list of permitted tools, add the new tool names to it.
- **Calendar feed:** each event has a new identity. If your calendar shows an event two times, subscribe to
  the feed again.

## Home Assistant

The integration has a new domain, `itemgubbins`. Home Assistant cannot move an integration to a new
domain, so you must add it again:

1. Remove the **Gubbins Inventory** integration in **Settings → Devices & services**.
2. Delete the `custom_components/gubbins` folder, or remove the repository from HACS.
3. Install the new version, then restart Home Assistant.
4. Add the **itemGubbins Inventory** integration.
5. Change `gubbins` to `itemgubbins` in your automations, scripts, dashboards and custom sentences.

## The browser extension and Docker

- Install the [[companion extension|Companion-Extension-Setup]] again from the new version. The old
  version does not recognise the new address.
- The Docker build argument `GUBBINS_BASE_PATH` is now `ITEMGUBBINS_BASE_PATH`.
