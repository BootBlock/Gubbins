# Renamed from Gubbins

**Gubbins** is now called **itemGubbins**. It is the same app, from the same author. This page
tells you what moves by itself and what you must change.

## The app in your browser

The new address is **<https://bootblock.github.io/itemGubbins/>**. The old address sends you there.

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
| MQTT topics | `gubbins/…` | `itemgubbins/…` |
| Prometheus metrics | `gubbins_…` | `itemgubbins_…` |
| Webhook headers | `X-Gubbins-…` | `X-ItemGubbins-…` |
| AI assistant (MCP) tools | `gubbins_…` | `itemgubbins_…` |
| Network discovery | `_gubbins._tcp` | `_itemgubbins._tcp` |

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
