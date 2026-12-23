# Drive User Scripts

Userscripts (Tampermonkey / Violentmonkey) that tweak the ad log screens in the Drive scheduling app.

## drive-helper.user.js

| Area | What it does |
|---|---|
| Ad log tab header | `CFM - 03 Dec 2026` → `CFM - Thu 03 Dec 2026` |
| Ad log selector | Date column shows the weekday too |
| Ad clock (log template) | Shown under the date in the ad log tab header and in a new "Clock" column in the selector. Hover for the description. Days with a break-out clock show both (`WEEKENDS_MEDIUM + …`). |
| Warnings list | Under-filled, over-filled and clash warnings only count on breaks whose inventory type includes `STD`. Non-STD breaks are left out of the list unless a spot in them is missing audio (then only that badge shows). |
| Clashes (everywhere) | Voice clashes between spots voiced by `TRB-VOICE` are ignored: warnings list, break badges, spot-row highlight and drag preview. Advertiser/content clashes still count. |
| Main log colours | STD break spot rows: light green = filled and on time with no warnings, light orange = under-filled, light red = over-filled. Spots missing audio are light blue individually. Drive's own spot highlights (clash, outside time, search hit, hover, drag) still show on top. |
| New Audio dialog | Start Date defaults to today, End Date to a year from today (Kill Date follows automatically, as when you pick an end date), and Length to 30 seconds (the storage reference updates to match). Only fills fields that are blank. |
| Audio media upload | On the Audio screen, media is approved automatically after a successful UPLOAD MEDIA (same as clicking "Media Approved"). Not applied on the Producer board. |
| Reconcile screen | "ADLIBS DID AIR" button in the footer: lists every outstanding `ADLIB` spot on the log and, once confirmed, marks each as aired at its scheduled time (same as clicking "Did Air" on each). |

### Install

Open the raw `drive-helper.user.js` file with Tampermonkey/Violentmonkey installed, or paste it into a new script. Change `@match` if your Drive instance is on a different host.

### Configure

- `IGNORE_VOICE_CODES` – voice codes whose clashes are ignored (default `['TRB-VOICE']`).
- Colours are in the `style.textContent` block under "Main log".

## Development

See [CLAUDE.md](CLAUDE.md) for how the Drive front end is put together and how the scripts hook into it, and `tools/` for the browser debugging helpers.
