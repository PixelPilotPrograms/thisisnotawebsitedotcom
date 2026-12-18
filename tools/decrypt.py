#!/usr/bin/env python3
"""Refresh the decrypted catalog for thisisnotawebsitedotcom.com.

Reads the code list from data/codes.json, requests every code from the live
code service, and rebuilds the decoded fields plus the compact HTML responses.

Usage:
    python3 tools/decrypt.py                 # refresh data/codes.json + CATALOG.md
    python3 tools/decrypt.py --archive out   # also save every raw response
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import html
import json
import re
import threading
import time
import urllib.error
import urllib.request
from collections import Counter
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
RESPONSES = DATA / "responses"
API_URL = "https://codes.thisisnotawebsitedotcom.com/"
SITE_URL = "https://thisisnotawebsitedotcom.com/"
MAX_BUNDLE_BYTES = 200_000
USER_AGENT = "TINAWDC-Decrypted/1.0 (fan archive; offline preservation)"
REQUEST_HEADERS = {
    "Origin": SITE_URL.rstrip("/"),
    "Referer": SITE_URL,
    "User-Agent": USER_AGENT,
}
BLOCK_TAGS = {"p", "div", "li", "h1", "h2", "h3", "h4", "tr", "section"}
SKIP_TAGS = {"script", "style", "svg"}
VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}


class ResponseParser(HTMLParser):
    """Small, dependency-free parser for the HTML snippets returned by the API."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.first_tag = None
        self.root_attrs: dict[str, str] = {}
        self.parts: list[str] = []
        self.skip_depth = 0
        self.data_text: list[str] = []
        self.text_fragments: list[str] = []
        self.data_links: list[str] = []
        self.links: list[str] = []
        self.media: list[dict] = []
        self.content_targets: list[str] = []
        self.media_stack: list[tuple[str, dict]] = []
        self._media_seen: set[tuple] = set()

    def _add_media(self, obj: dict) -> None:
        key = (obj.get("type"), obj.get("src"), bool(obj.get("embedded")), obj.get("alt", ""))
        if key not in self._media_seen:
            self._media_seen.add(key)
            self.media.append(obj)

    @staticmethod
    def _src(value: str) -> tuple[str | None, bool]:
        value = (value or "").strip()
        if value.startswith("data:"):
            return None, True
        return value or None, False

    def _add_link(self, href: str) -> None:
        if href and not href.lower().startswith("javascript:") and href not in self.links:
            self.links.append(href)

    def _add_target(self, value: str) -> None:
        if value and value not in self.content_targets:
            self.content_targets.append(value)

    def _attrs(self, tag: str, attrs: list[tuple[str, str | None]]) -> dict[str, str]:
        d = {k: (v if v is not None else "") for k, v in attrs}
        if self.first_tag is None:
            self.first_tag = tag
            self.root_attrs = d
        if tag in SKIP_TAGS:
            self.skip_depth += 1
        if tag == "br":
            self.parts.append("\n")
        elif tag == "img":
            src, embedded = self._src(d.get("src", ""))
            self._add_media({"type": "image", "src": src, "embedded": embedded, "alt": d.get("alt", "")})
        elif tag in ("video", "audio"):
            src, embedded = self._src(d.get("src", ""))
            obj = {"type": tag, "src": src, "embedded": embedded, "alt": ""}
            if d.get("poster"):
                obj["poster"] = d["poster"]
            self.media_stack.append((tag, obj))
        elif tag == "source" and self.media_stack:
            _, obj = self.media_stack[-1]
            if not obj.get("src") and not obj.get("embedded"):
                src, embedded = self._src(d.get("src", ""))
                obj["src"], obj["embedded"] = src, embedded
                mime = d.get("type", "")
                if mime.startswith("audio/"):
                    obj["type"] = "audio"
                elif mime.startswith("video/"):
                    obj["type"] = "video"
        elif tag == "a":
            self._add_link(d.get("href", "").strip())
        if "data-text" in d:
            self.data_text.append(d["data-text"])
            if "text-fragment" in d.get("class", "").split():
                self.text_fragments.append(d["data-text"])
        if "data-links" in d:
            self.data_links.append(d["data-links"])
            for item in d["data-links"].split(";"):
                item = item.strip()
                if not item:
                    continue
                if re.match(r"https?://", item, re.I):
                    self._add_link(item)
                else:
                    self._add_target(item)
        for key in ("data-content", "data-content-open-param", "data-content-video-param", "data-content-gallery-param", "data-content-external-param"):
            if d.get(key):
                self._add_target(d[key])
        return d

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self._attrs(tag, attrs)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self._attrs(tag, attrs)
        if tag in SKIP_TAGS:
            self.skip_depth = max(0, self.skip_depth - 1)
        if tag in ("video", "audio") and self.media_stack and self.media_stack[-1][0] == tag:
            _, obj = self.media_stack.pop()
            self._add_media(obj)

    def handle_endtag(self, tag: str) -> None:
        if tag in SKIP_TAGS:
            self.skip_depth = max(0, self.skip_depth - 1)
        if tag in ("video", "audio") and self.media_stack and self.media_stack[-1][0] == tag:
            _, obj = self.media_stack.pop()
            self._add_media(obj)
        if tag in BLOCK_TAGS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if not self.skip_depth:
            self.parts.append(data)


def clean_text(text: str) -> str:
    text = text.replace("\r", "")
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r" *\n *", "\n", text)
    text = re.sub(r"\n{2,}", "\n", text)
    return text.strip()


def attr_text_to_plain(value: str) -> str:
    value = re.sub(r"<br\s*/?>", "\n", value, flags=re.I)
    value = re.sub(r"<[^>]+>", "", value)
    return clean_text(html.unescape(value))


def one_line(text: str, limit: int = 96) -> str:
    text = re.sub(r"\s+", " ", text or "").strip()
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def multi_line(text: str, limit: int = 160) -> str:
    text = re.sub(r"\s+", " ", text or "").strip()
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def fetch_code(code: str, attempts: int = 6) -> tuple[int, str, bytes]:
    """POST one code to the code service and return status, content type, body."""
    boundary = "----TINAWDCDECRYPTEDBOUNDARY"
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="code"\r\n\r\n'
        f"{code}\r\n"
        f"--{boundary}--\r\n"
    ).encode("utf-8")
    last_error: Exception | None = None
    for attempt in range(attempts):
        try:
            req = urllib.request.Request(
                API_URL,
                data=body,
                method="POST",
                headers={**REQUEST_HEADERS, "Content-Type": f"multipart/form-data; boundary={boundary}"},
            )
            with urllib.request.urlopen(req, timeout=60) as res:
                return res.status, res.headers.get("content-type", ""), res.read()
        except urllib.error.HTTPError as exc:
            if exc.code == 429:
                time.sleep(4 + attempt * 4)
                continue
            return exc.code, exc.headers.get("content-type", ""), exc.read()
        except Exception as exc:  # network errors / timeouts
            last_error = exc
            time.sleep(1.5 + attempt * 1.5)
    raise RuntimeError(f"Could not fetch code {code!r}: {last_error}")


def analyze(raw_code: str, content_type: str, body: bytes, seed: dict) -> tuple[dict, str | None]:
    ctype = content_type.split(";")[0].strip().lower()
    mode = "backstage" if raw_code.startswith("wip") else "frontstage"
    entry: dict = {
        "id": raw_code,
        "code": raw_code[3:] if mode == "backstage" else raw_code,
        "mode": mode,
        "apiCode": raw_code,
        "contentType": ctype,
        "bytes": len(body),
        "sha256": hashlib.sha256(body).hexdigest(),
        "firstSeen": seed.get("firstSeen"),
        "hint": seed.get("hint") if isinstance(seed.get("hint"), str) and not seed["hint"].startswith("$") else None,
        "kind": "file",
        "text": "",
        "links": [],
        "media": [],
        "contentTargets": [],
        "embeddedImages": 0,
        "response": None,
    }
    bundled_html: str | None = None

    if ctype == "text/html":
        source = body.decode("utf-8", "replace")
        parser = ResponseParser()
        parser.feed(source)
        parser.close()
        root_classes = parser.root_attrs.get("class", "").split()
        has_text = "has-text" in root_classes
        has_link = "has-link" in root_classes
        is_randomtext = "data-randomtext" in parser.root_attrs

        plain = clean_text("".join(parser.parts))
        is_sequential = "sequential-text" in root_classes or bool(parser.text_fragments)
        if has_text and parser.data_text:
            value = parser.data_text[0]
            variants = [v.strip() for v in value.split(";") if v.strip()]
            inorder = parser.root_attrs.get("data-inorder") == "true"
            if len(variants) > 1 and (inorder or all(re.match(r"[A-Z0-9\"'(\[]", v) for v in variants[1:])):
                plain = "\n\n· · ·\n\n".join(attr_text_to_plain(v) for v in variants)
            else:
                plain = attr_text_to_plain(value)
        elif is_randomtext and parser.data_text:
            variants = [attr_text_to_plain(v) for v in parser.data_text[0].split(";") if v.strip()]
            plain = "\n\n· · ·\n\n".join(variants)
        elif is_sequential and parser.text_fragments:
            fragments = [attr_text_to_plain(v) for v in parser.text_fragments]
            plain = "\n\n· · ·\n\n".join(fragments)

        media = parser.media
        links = parser.links
        targets = parser.content_targets
        has_media = bool(media)

        if (has_text or is_randomtext or (is_sequential and parser.text_fragments)) and not has_media and not links and not targets:
            kind = "text"
        elif has_link and not has_media and not plain and not targets:
            kind = "links"
        else:
            kind = "html"

        if len(body) <= MAX_BUNDLE_BYTES:
            key = entry["sha256"][:16]
            bundled_html = key
            entry["response"] = f"data/responses/{key}.html"

        entry.update(
            {
                "kind": kind,
                "text": plain if kind == "text" else plain[:6000],
                "links": links,
                "media": media,
                "contentTargets": targets,
                "embeddedImages": sum(1 for item in media if item.get("embedded")),
            }
        )
    else:
        kind = {
            "image/png": "image",
            "image/jpeg": "image",
            "image/webp": "image",
            "image/gif": "image",
            "video/mp4": "video",
            "video/webm": "video",
            "audio/mpeg": "audio",
            "audio/mp3": "audio",
            "audio/ogg": "audio",
        }.get(ctype, "file")
        entry["kind"] = kind
        entry["media"] = [{"type": kind, "src": None, "embedded": False, "alt": ""}]

    entry["label"] = {
        "text": "Text",
        "links": "Link",
        "image": "Image",
        "video": "Video",
        "audio": "Audio",
        "html": "Interactive",
        "file": "File",
    }[entry["kind"]]
    entry["preview"] = make_preview(entry)
    return entry, bundled_html


def make_preview(entry: dict) -> str:
    kind = entry["kind"]
    if kind == "text":
        return one_line(entry["text"]) or "Text response"
    if kind == "links":
        if entry["links"]:
            return re.sub(r"^https?://(www\.)?", "", entry["links"][0])[:96]
        return "External link"
    if kind == "image":
        return "Image response"
    if kind == "video":
        return "Video response"
    if kind == "audio":
        return "Audio response"
    if kind == "file":
        return f"{entry['contentType']} response"
    counts = Counter(item["type"] for item in entry["media"])
    bits = []
    if counts["image"]:
        bits.append(f"{counts['image']} image" + ("s" if counts["image"] != 1 else ""))
    if counts["video"]:
        bits.append(f"{counts['video']} video" + ("s" if counts["video"] != 1 else ""))
    if counts["audio"]:
        bits.append(f"{counts['audio']} audio")
    text = one_line(entry["text"], 72)
    if text and bits:
        return f"{text} · {', '.join(bits)}"
    if text:
        return text
    if bits:
        return "Interactive response · " + ", ".join(bits)
    return "Interactive HTML response"


def md_cell(value: str) -> str:
    value = value or ""
    value = value.replace("\\", "\\\\").replace("|", "\\|")
    value = value.replace("\r\n", "\n").replace("\r", "\n")
    value = value.replace("\n", "<br>")
    return value


def catalog_result(entry: dict) -> str:
    kind = entry["kind"]
    if kind == "text":
        text = entry["text"]
        if len(text) > 1200:
            text = text[:1199].rstrip() + "…"
        return md_cell(text) or "_empty text_"
    if kind == "links":
        return "<br>".join(f"[{md_cell(url)}]({url})" for url in entry["links"]) or "_no links_"
    if kind in ("image", "video", "audio"):
        return {
            "image": "Image response",
            "video": "Video response",
            "audio": "Audio response",
        }[kind]
    if kind == "html":
        result = md_cell(entry["preview"])
        links = entry.get("links") or []
        if links:
            more = f" · {len(links)} link" + ("s" if len(links) != 1 else "")
            result += f"_{more}_" if not result else f" — _{more.strip(' ·')}_"
        return result or "Interactive HTML response"
    return md_cell(entry["contentType"])


def write_catalog_md(catalog: dict) -> str:
    lines = [
        "# Decrypted code catalog",
        "",
        "Every code below was sent to the live code service at `codes.thisisnotawebsitedotcom.com`.",
        "Backstage codes are entered on the original site after typing `backstage`; the `wip` prefix is shown by this repo only as the API identifier.",
        "",
        f"Generated {catalog['meta']['generatedAt']} · {catalog['meta']['total']} codes · "
        f"{catalog['meta']['bundledFiles']} compact HTML responses bundled in `data/responses/`.",
        "",
        "For full interactive responses, images, videos and audio, open `index.html` through a local web server or use the original site.",
        "",
    ]
    for mode, title in (("frontstage", "Frontstage"), ("backstage", "Backstage")):
        codes = [c for c in catalog["codes"] if c["mode"] == mode]
        lines += [f"## {title} ({len(codes)} codes)", "", "| Code | Type | Decrypted result |", "| --- | --- | --- |"]
        for entry in codes:
            code = entry["code"].replace("|", "\\|").replace("`", "")
            lines.append(f"| `{code}` | {entry['label']} | {catalog_result(entry)} |")
        lines.append("")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--archive", metavar="DIR", help="also save every raw response (including large HTML and media) under DIR/responses")
    parser.add_argument("--workers", type=int, default=6, help="parallel requests (default: 6)")
    args = parser.parse_args()

    catalog_path = DATA / "codes.json"
    if not catalog_path.exists():
        print(f"Missing {catalog_path.relative_to(ROOT)}. It holds the code list and metadata.")
        return 1
    seed_catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    seeds = {entry["id"]: entry for entry in seed_catalog["codes"]}
    codes = sorted(seeds)

    archive_dir = Path(args.archive).resolve() / "responses" if args.archive else None
    if archive_dir:
        archive_dir.mkdir(parents=True, exist_ok=True)

    RESPONSES.mkdir(parents=True, exist_ok=True)
    lock = threading.Lock()
    raw_results: dict[str, tuple[int, str, bytes]] = {}
    errors: list[str] = []

    def job(code: str) -> None:
        try:
            status, ctype, body = fetch_code(code)
        except Exception as exc:  # keep other codes going
            with lock:
                errors.append(f"{code}: {exc}")
            return
        with lock:
            raw_results[code] = (status, ctype, body)

    done = 0
    start = time.time()
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = [pool.submit(job, code) for code in codes]
        for _ in concurrent.futures.as_completed(futures):
            done += 1
            if done % 100 == 0 or done == len(codes):
                print(f"Fetched {done}/{len(codes)} responses in {time.time() - start:.1f}s", flush=True)

    if errors:
        print("Some requests failed:")
        for error in errors:
            print("  " + error)

    entries: list[dict] = []
    bundled: dict[str, bytes] = {}
    status_counts: Counter = Counter()
    for code in codes:
        if code not in raw_results:
            continue
        status, ctype, body = raw_results[code]
        status_counts[status] += 1
        if status != 200:
            print(f"Skipping {code!r}: HTTP {status}")
            continue
        entry, bundle_key = analyze(code, ctype, body, seeds[code])
        if bundle_key and entry["response"]:
            bundled[bundle_key] = body
        entries.append(entry)
        if archive_dir:
            ext = {
                "text/html": "html",
                "image/png": "png",
                "image/jpeg": "jpg",
                "image/gif": "gif",
                "video/mp4": "mp4",
                "audio/mpeg": "mp3",
            }.get(entry["contentType"], "bin")
            safe = re.sub(r"[^a-z0-9]", lambda m: f"_{ord(m.group(0)):02x}", code)
            (archive_dir / f"{safe}.{ext}").write_bytes(body)

    # Remove stale bundled files so the folder always matches the catalog.
    expected = {f"{key}.html" for key in bundled}
    for old in RESPONSES.glob("*.html"):
        if old.name not in expected:
            old.unlink()
    for key, body in bundled.items():
        (RESPONSES / f"{key}.html").write_bytes(body)

    entries.sort(key=lambda item: (0 if item["mode"] == "frontstage" else 1, item["code"]))
    kind_counts = Counter(entry["kind"] for entry in entries)
    mode_counts = Counter(entry["mode"] for entry in entries)
    meta = {
        "title": "thisisnotawebsitedotcom.com — decrypted",
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "total": len(entries),
        "frontstage": mode_counts.get("frontstage", 0),
        "backstage": mode_counts.get("backstage", 0),
        "kinds": dict(sorted(kind_counts.items())),
        "bundledFiles": len(bundled),
        "bundledBytes": sum(len(body) for body in bundled.values()),
        "sources": {
            "site": SITE_URL,
            "codeService": API_URL,
            "codeTracker": "https://haykam.com/notawebsite/",
        },
        "notes": "Code list and discovery dates come from haykam's Not a Website Tracker. Response text, media and interactive HTML belong to the original site's owners. Large responses are fetched on demand by the viewer and are not stored in git.",
    }
    out = {"meta": meta, "codes": entries}
    catalog_path.write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    (DATA / "CATALOG.md").write_text(write_catalog_md(out), encoding="utf-8")

    print("Status counts:", dict(status_counts))
    print("Modes:", dict(mode_counts))
    print("Kinds:", dict(kind_counts))
    print(f"Bundled compact HTML: {len(bundled)} files, {meta['bundledBytes'] / 1024:.1f} KiB")
    print(f"Wrote {catalog_path.relative_to(ROOT)} and data/CATALOG.md")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
