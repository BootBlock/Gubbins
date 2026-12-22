# Signing in

With the **Users** module switched on, itemGubbins asks who you are before it opens, and then keeps you
to whatever your [[role|Roles-and-Permissions]] allows. This page covers what that looks like, and
how to get back in if it goes wrong.

**Where to find it:** it appears by itself when you open itemGubbins, once the Users module is on. Sign
*out* from the main menu.

![The sign-in screen: a tile for each account that can sign in](images/sign-in.png)

## Turning sign-in on

Sign-in comes with the **Users** module, switched on from [[Modules|Modular-UI]]. Because switching
it on immediately puts a door in front of the app, itemGubbins checks first that somebody can still get
through it:

- If **no account can sign in**, it refuses and tells you to add one — rather than locking you out.
- If at least one account has **no password**, it names that account, so you know your way back in.
- If **every** account has a password, it lists them and asks you to be sure you know one.

The confirmation also spells out what you're turning on: you'll be asked to sign in each time
itemGubbins opens on this device, every change gets recorded against whoever made it, and you can switch
it back off at any time without losing anything.

## Signing in

Pick your tile, and enter your password if the account has one. Accounts with no password sign in
with a tap, and are labelled **No password set** so nobody is misled about it.

An account whose sign-in has been turned off is labelled as such on its tile. Selecting it explains
why, using whatever message the person who administers this device left — *"On leave until August"*,
say — or a general note if they didn't leave one.

> **ℹ️ Note**
> Sign-in is **per device**. Staying signed in on your own machine has no effect on the workshop
> tablet, and signing out on one doesn't sign you out on the other.

## Signing out

**Sign out** sits in the main menu, showing who's currently signed in. Signing out returns you to the
tiles.

Signing out also **forgets the credentials this device is holding for you**, so the next person to
sign in doesn't inherit them:

- The [[bridge access token|Bridge-API-Tokens]] entered on the Sync screen. The bridge *address* is
  kept — it isn't a secret, and the next person needs it to enter a token of their own. Your token
  keeps working elsewhere until you revoke it in **Users**.
- The [[cloud sync|Cloud-Sync]] access token, so the device is signed out of your cloud account too.

Two things stay put, because neither is a credential anybody could take away with them: the bridge
address above, and the [[sync folder|Cloud-Sync]] this device is linked to. Clear the folder link
from **Sync links & pending deletions** in the [[Danger Zone|Danger-Zone-Erasing-Data]] if you want
it gone.

> **ℹ️ Note**
> This happens only where accounts are in use. With the Users module off there is no sign-out, so a
> single-user device keeps its bridge token until you clear it — **Bridge access token** in the
> [[Danger Zone|Danger-Zone-Erasing-Data]] does exactly that, without touching your other settings.

## What a password actually protects

This is worth being plain about, because it would be easy to assume more.

- ✅ It **controls who gets into the app** on this device.
- ✅ It **puts a name against every change**, so the [[activity log|Activity-Log]] says who. That
  holds even if sign-in is later switched off while you're still signed in — your changes keep your
  name on this device until sign-in is switched back on.
- ❌ It **does not encrypt your data.** Anyone who can reach this device's files can read your whole
  inventory regardless of any password you set.

> **⚠️ Heads-up**
> Sign-in is a boundary between the people who share a device, not a defence against someone who has
> the device. If you need the data itself protected, use your device's passcode or disk encryption —
> itemGubbins can't substitute for either. See [[Privacy & security|Privacy-and-Security]].

## Can't sign in?

Because the [[Modules|Modular-UI]] screen — the only way to switch sign-in off — sits behind the
sign-in screen itself, a forgotten password would otherwise be a dead end. So the sign-in screen
carries a **Can't sign in?** escape hatch that switches the Users module off **on this device** and
puts you straight back to your data.

Nothing is deleted: every account, role and record of who changed what is kept, and comes back the
moment you switch sign-in on again.

> **ℹ️ Note**
> This doesn't weaken anything that was ever true. As above, a password controls who gets into the
> app rather than whether the data is encrypted — anyone holding this device could read the files
> without going near the app.

## Related pages

- **[[Users & accounts|Users-and-Accounts]]** — creating accounts and setting passwords.
- **[[Roles & permissions|Roles-and-Permissions]]** — what each person may do once signed in.
- **[[Modular UI|Modular-UI]]** — switching the Users module on and off.
- **[[Privacy & security|Privacy-and-Security]]** — the full picture of what's protected.
