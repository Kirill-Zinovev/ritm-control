"""Prepare an offline image packet from URLs exported from the RITM source rows."""

import argparse
import concurrent.futures
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile

from PIL import Image


SOURCE = re.compile(
    r"https://(?:basket-\d+\.wbbasket\.ru|mow-basket-cdn-\d+\.geobasket\.ru)"
    r"/vol\d+/part\d+/\d+/images/[A-Za-z0-9_-]+/\d+\.(?:webp|jpg|jpeg|png|avif)(?:\?\d+)?"
)
LIMIT = 8 * 1024 * 1024
Image.MAX_IMAGE_PIXELS = 24_000_000


def digest(data):
    return hashlib.sha256(data).hexdigest()


def atomic_write(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(data)
        except BaseException:
            stream.close()
            temporary.unlink(missing_ok=True)
            raise
    try:
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def fetch(url, files):
    if not isinstance(url, str) or not SOURCE.fullmatch(url):
        raise ValueError("Unsupported image address")
    # Use Windows' native TLS trust store. Redirects are deliberately disabled.
    result = subprocess.run(
        ["curl.exe", "--disable", "--silent", "--proto", "=https", "--max-time", "15",
         "--max-filesize", str(LIMIT), "--write-out", "\\n%{http_code} %{content_type}", "--", url],
        capture_output=True, timeout=18, creationflags=subprocess.CREATE_NO_WINDOW,
    )
    data, _, status = result.stdout.rpartition(b"\n")
    if result.returncode or not status.startswith(b"200 image/"):
        raise ValueError("Download failed (" + str(result.returncode) + ", " + status[:3].decode("ascii", errors="replace") + ")")
    if not 0 < len(data) <= LIMIT:
        raise ValueError("Invalid file size")
    with Image.open(io.BytesIO(data)) as photo:
        if photo.format not in {"JPEG", "PNG", "WEBP", "AVIF"} or photo.width * photo.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError("Unsupported image")
        photo.load()
    sha = digest(data)
    target = files / sha
    if not target.exists() or digest(target.read_bytes()) != sha:
        atomic_write(target, data)
    return {"id": digest(url.encode()), "sha256": sha, "bytes": len(data)}


def backup_urls(stage):
    manifest = json.loads((stage / "r2-bulk" / "r2-verification.json").read_text(encoding="utf-8-sig"))
    archived = {row["key"] for row in manifest["verified"]}
    urls = set()
    queries = {
        "printing": ["SELECT json_extract(payload,'$.photo') FROM printing_positions"],
        "assembly": [
            "SELECT url FROM av2_source_photos",
            "SELECT url FROM av2_photo_overrides",
            """SELECT coalesce(nullif(json_extract(p.data,'$.primary'),''),
                               json_extract(p.data,'$.urls[0]'))
                 FROM av2_catalog_photos p
                 JOIN (
                     SELECT DISTINCT e.import_id, json_extract(e.data,'$.photoId') AS photo_id
                       FROM av2_resolved_catalog_entries e JOIN av2_catalog_imports i ON i.id=e.import_id
                      WHERE i.state='active'
                 ) used ON used.import_id=p.import_id AND used.photo_id=p.photo_id""",
            """SELECT json_extract(e.data,'$.photoUrl'), json_extract(e.data,'$.photo.primary')
                 FROM av2_resolved_catalog_entries e JOIN av2_catalog_imports i ON i.id=e.import_id
                WHERE i.state='active'""",
        ],
    }
    for app, statements in queries.items():
        databases = [p for p in (stage / app / "d1").rglob("*.sqlite") if re.fullmatch("[a-f0-9]{64}", p.stem)]
        if len(databases) != 1:
            raise ValueError("Expected one database in the restored " + app + " snapshot")
        db = sqlite3.connect(databases[0].resolve().as_uri() + "?mode=ro", uri=True)
        try:
            for statement in statements:
                for row in db.execute(statement):
                    urls.update(url for url in row if isinstance(url, str) and SOURCE.fullmatch(url))
        finally:
            db.close()
    return sorted(url for url in urls if "catalog/images/" + digest(url.encode()) not in archived)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Restored stage directory or JSON array of exact primary image URLs")
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    urls = backup_urls(args.source) if args.source.is_dir() else json.loads(args.source.read_text(encoding="utf-8-sig"))
    if not isinstance(urls, list) or not all(isinstance(url, str) for url in urls):
        parser.error("Expected a JSON array of strings")
    files = args.destination / "files"
    files.mkdir(parents=True, exist_ok=True)
    index = args.destination / "index.json"
    verified = {}
    if index.exists():
        previous = json.loads(index.read_text(encoding="utf-8"))
        if previous.get("format") != 1:
            raise ValueError("Unknown packet format")
        for entry in previous["images"]:
            if not all(re.fullmatch("[a-f0-9]{64}", entry[key]) for key in ("id", "sha256")):
                raise ValueError("Invalid image index")
            target = files / entry["sha256"]
            if target.is_file() and target.stat().st_size == entry["bytes"] and digest(target.read_bytes()) == entry["sha256"]:
                verified[entry["id"]] = entry
    missing = sorted(url for url in set(urls) if digest(url.encode()) not in verified)
    failures = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        tasks = {pool.submit(fetch, url, files): url for url in missing}
        for task in concurrent.futures.as_completed(tasks):
            try:
                entry = task.result()
                verified[entry["id"]] = entry
            except (OSError, ValueError, subprocess.SubprocessError, Image.DecompressionBombError) as error:
                failures.append({"id": digest(tasks[task].encode()), "error": str(error)})
    images = [verified[key] for key in sorted(verified)]
    atomic_write(index, json.dumps({"format": 1, "images": images}, separators=(",", ":")).encode())
    print(json.dumps({"verifiedUrls": len(images), "distinctFiles": len({e["sha256"] for e in images}), "failed": failures}))
    return bool(failures)


if __name__ == "__main__":
    raise SystemExit(main())
