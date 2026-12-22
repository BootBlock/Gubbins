# Receipt & label OCR

Photograph a **receipt** or a **product label** and itemGubbins can read the text and pre-fill a new
item for you — price, date, model and serial — so you type less when adding things.

**Where to find it:** the OCR prefill option when creating an item, once it's turned on in
**Settings → Scanning & labels**.

## How it works

OCR (optical character recognition) reads the text out of a photo. Point it at a receipt or a
label and itemGubbins extracts what it can — a **price**, a **purchase date**, a **model/part
number**, a **serial** — and drops them into a **reviewable** create-item draft.

- It **only fills blank fields** and **never auto-saves** — you always review and confirm before
  anything is written.
- It runs **entirely on your device** (a bundled text-recognition engine), so no photo is
  uploaded anywhere.

There are two accuracy tiers — **Fast** (smaller, quicker) and **High accuracy** (larger,
better) — selectable in Settings.

> **💡 Tip**
> OCR is best as a *head start*, not a source of truth — glance over the filled fields and fix
> anything it misread before saving. It's a time-saver, not autopilot.

> **⚠️ Heads-up**
> OCR is **opt-in** and its engine is downloaded separately the first time you use it, to keep
> the app small and fast for people who don't need it. Turn it on under **Settings → Scanning &
> labels**. That first download needs a connection and is a few megabytes — but it's kept after
> that, so later scans reuse it rather than downloading it again.

> **ℹ️ Note**
> Once the engine has been downloaded, OCR keeps working **offline** — handy in a garage,
> workshop or storage unit with no signal. Switching accuracy tier fetches that tier's model the
> first time you use it, so pick the one you want while you still have a connection.

> **ℹ️ Note**
> Like everything in itemGubbins, this is offline and private — the recognition happens locally and
> no receipt image leaves your device. See [[Privacy & security|Privacy-and-Security]].

## Related pages

- **[[Items]]** — the create-item form OCR pre-fills.
- **[[Camera scanning|Camera-Scanning]]** — reading barcodes rather than text.
- **[[Scraping supplier data|Scraping-Supplier-Data]]** — pulling details from a supplier page.
