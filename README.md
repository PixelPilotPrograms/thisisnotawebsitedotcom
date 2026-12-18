# thisisnotawebsitedotcom — Decrypted

An unofficial, offline-friendly browser and decoded catalog for the **636 codes** of [thisisnotawebsitedotcom.com](https://thisisnotawebsitedotcom.com/) (Gravity Falls / *The Book of Bill* terminal).

The repository contains the full code index, plaintext and link answers, compact HTML snapshots, and a single-page viewer that opens each response inside a sandboxed frame.

## What is in this repository

| Path | Contents |
| --- | --- |
| `index.html`, `style.css`, `app.js` | Static viewer. No build step, no dependencies. |
| `data/codes.json` | Complete catalog of 636 entries with mode, kind, text, links, media URLs, first-seen date, hint, byte size, SHA-256 and snapshot path. |
| `data/CATALOG.md` | Human-readable table of all 636 codes. |
| `data/responses/` | 233 bundled HTML snapshots (192.5 KiB) that serve 402 entries. |
| `vendor/` | Original site CSS and four display fonts used to render HTML responses inside the viewer. |
| `tools/decrypt.py` | Standard-library Python script that fetches every code live and rebuilds the catalog and bundled snapshots. |

## Catalog at a glance

- **636 codes**: 326 frontstage and 310 backstage.
- **Response kinds**: 195 text, 58 links, 222 interactive HTML, 100 images, 60 videos, 1 audio.
- **Works without the code service**: 402 entries — 195 text, 58 links and 149 interactive HTML snapshots.
- **Fetched live when opened**: 234 entries — 73 large HTML pages, 100 images, 60 videos and 1 audio file.

Backstage codes use `wip` in the live API. The viewer shows the display code without that prefix, and the original site requires typing `backstage` to enter backstage mode. Use the **BACKSTAGE** toggle in the viewer.

## Run the viewer

Serve the folder with any static HTTP server:

```bash
python3 -m http.server 8000
```

Then open <http://localhost:8000>. Opening `index.html` directly with `file://` will not work because the viewer fetches `data/codes.json`.

Deep links use the entry id: `#code/axolotl`, `#code/blacksheep`, `#code/wipnextform`. The folder is static, so GitHub Pages can serve it from the repository root (`.nojekyll` is included).

## Offline behavior

Text and link answers are fully offline. Stored HTML snapshots open without the code service, but images or media referenced inside them by URL still load from `files.thisisnotawebsitedotcom.com` when the browser has network access.

Entries marked **LIVE FETCH** are not stored in git because the full response set is about 421 MB. The viewer requests them from the public code service (`POST https://codes.thisisnotawebsitedotcom.com/` with multipart field `code`) when you open them. If the service is unreachable or rate-limited, the viewer shows the extracted text, link list, media URLs and a retry button instead. Live requests use CORS; the service allows browser requests.

## Refresh the catalog

```bash
python3 tools/decrypt.py                 # fetch 636 codes, rebuild catalog + snapshots
python3 tools/decrypt.py --archive archive  # also save every raw response locally
```

The script uses only the Python standard library and reads the code list from `data/codes.json`. It fetches six responses in parallel, sleeps briefly if the service returns HTTP 429, and writes `data/codes.json`, `data/CATALOG.md` and `data/responses/`. `--archive DIR` saves all 636 raw responses (about 421 MB) for private analysis; `archive/` is ignored by git.

## Credits and disclaimer

- Code list, discovery dates and hints: [haykam's Not a Website Tracker](https://haykam.com/notawebsite/).
- Responses, interactive pages, artwork, audio, video, site CSS and fonts belong to the original site's creators and rights holders.
- This is an unofficial fan archive. It is not affiliated with Alex Hirsch, Disney, or the original site. Large response files are not redistributed here; they are fetched from the original public service on demand.
