#!/usr/bin/env python3
"""
xfstests Results Dashboard - modular service (v2.0).

Serves the dashboard (index.html + app.js + style.css from STATIC_DIR) and
streams xfstests logs from a results directory.

Layout:
    server.py          this file
    static/index.html
    static/app.js
    static/style.css

Usage:
    python3 server.py --results /path/to/results --port 8081 --bind 0.0.0.0

Routes:
    GET /                 -> static/index.html
    GET /app.js, /style.css -> static assets (no-cache, so deploys are picked
                              up by a plain reload; no hard refresh needed)
    GET /api/logs         -> JSON [{name, size, mtime, fstyp, total, failed,
                                    notRun, finished, failures, assetBytes,
                                    sidecarBytes}]
                             The count fields are the log's own ground-truth
                             summary ("Failed N of M tests" line, "Not run:"
                             line), computed server-side and cached per file
                             by size:mtime - the page builds its whole table
                             from this one small response, and only fetches
                             individual log bodies on demand (see app.js).
                             assetBytes: size of the base64 asset embedded in
                             the log itself (the fallback form, every run);
                             sidecarBytes: size of the out-of-band
                             results/<stem>.tgz sidecar (new runs), or null.
    GET /logs/<filename>  -> raw log content (gzip if client accepts, >4KB);
                              a <stem>.tgz name serves that run's sidecar
                              results.tgz as an attachment download
    HEAD on any GET route -> same headers, no body

Requires: Python 3.7+ standard library only.
"""

import argparse
import gzip
import json
import os
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

LOG_RE = re.compile(r"^fstests-(\d{4}-\d{2}-\d{2})-(\d{2}:\d{2}(?::\d{2})?)\.log$",
                    re.IGNORECASE)
# Sidecar asset: results.tgz transferred out-of-band by the guest (vng
# --rwdir share), collected next to the console log as <stem>.tgz.
TGZ_RE = re.compile(r"^fstests-(\d{4}-\d{2}-\d{2})-(\d{2}:\d{2}(?::\d{2})?)\.tgz$",
                    re.IGNORECASE)

RESULTS_DIR = os.path.abspath("results")
STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")

STATIC_FILES = {
    "/":            ("index.html", "text/html; charset=utf-8"),
    "/index.html":  ("index.html", "text/html; charset=utf-8"),
    "/app.js":      ("app.js",     "application/javascript; charset=utf-8"),
    "/style.css":   ("style.css",  "text/css; charset=utf-8"),
}

# --- per-log headline summary -----------------------------------------
# Mirrors the client parser's ground-truth rules exactly: the log's own
# "Failed N of M tests" line is the authoritative tally, the "Not run:" line
# gives the skip count, and the last occurrence of each wins (as in app.js).
# Summaries are cached per file by size:mtime, so the 30s auto-refresh only
# re-reads files that actually changed.

FO_LINE_RE     = re.compile(r"^Failed (\d+) of (\d+) tests", re.IGNORECASE)
NOTRUN_LINE_RE = re.compile(r"^Not run:\s*(.*)", re.IGNORECASE)
FAILURES_LINE_RE = re.compile(r"^Failures:\s*(.*)", re.IGNORECASE)
FSTYP_LINE_RE  = re.compile(r"^FSTYP\s*--?\s*(.*)")
START_MARK_RE   = re.compile(r"^---\s*%<\s*---\s*$")
END_MARK_RE     = re.compile(r"^---\s*>%\s*---\s*$")
B64_LINE_RE     = re.compile(r"^[A-Za-z0-9+/]+={0,2}$")
# Match the client's asset cleaning exactly: app.js does
# line.replace(/\[\s*\d+\.\d+\].*/g, ""), i.e. it drops a kernel timestamp
# AND everything after it on the line (the trailing dmesg noise glued onto a
# base64 line). Stripping only the bracketed timestamp here would leave the
# trailing noise behind and reject the whole line, under-counting the asset.
KERN_NOISE_RE   = re.compile(r"\[\s*\d+\.\d+\].*")

SUMMARY_CACHE = {}            # name -> ((size, mtime_ms), summary dict)
_CACHE_LOCK = threading.Lock()


def _summarize(data):
    """Extract the headline counts from one log's raw bytes.

    Same line-splitting as the client (serial-console logs mix \\r\\n, \\r\\r\\n
    and bare \\r) and same last-match-wins semantics as app.js, so the table
    rows agree with what the browser computes once it fetches a body.
    """
    text = data.decode("utf-8", "replace")
    lines = re.split(r"\r\n|\n|\r", text)
    fstyp = None
    failed = total = notrun = None
    failures = None
    in_asset = False
    asset_chars = 0
    for line in lines:
        if START_MARK_RE.match(line):
            in_asset = True
            continue
        if in_asset:
            if END_MARK_RE.match(line):
                in_asset = False
            else:
                # Console noise can interleave with the base64; the client
                # cuts at kernel timestamps and keeps pure-base64 lines only.
                cleaned = KERN_NOISE_RE.sub("", line).strip()
                if cleaned and B64_LINE_RE.match(cleaned):
                    asset_chars += len(cleaned)
            continue
        m = FSTYP_LINE_RE.match(line)
        if m:
            fstyp = m.group(1).strip()
            continue
        m = FO_LINE_RE.match(line)
        if m:
            failed, total = int(m.group(1)), int(m.group(2))
            continue
        m = NOTRUN_LINE_RE.match(line)
        if m:
            notrun = len(m.group(1).split())
            continue
        m = FAILURES_LINE_RE.match(line)
        if m:
            failures = m.group(1).split()
    finished = total is not None
    return {
        "fstyp": fstyp,
        "total": total,
        "failed": failed,
        "notRun": notrun if finished else None,
        "finished": finished,
        "failures": failures if finished else None,
        "assetBytes": int(asset_chars * 3 // 4) if asset_chars > 8 else None,
    }


def _summary_for(name, path, st):
    """Cached headline summary for one log file, keyed by size:mtime."""
    sig = (st.st_size, int(st.st_mtime * 1000))
    with _CACHE_LOCK:
        cached = SUMMARY_CACHE.get(name)
        if cached is not None and cached[0] == sig:
            return cached[1]
    with open(path, "rb") as f:
        summary = _summarize(f.read())
    with _CACHE_LOCK:
        SUMMARY_CACHE[name] = (sig, summary)
    return summary


class Handler(BaseHTTPRequestHandler):
    server_version = "xfstests-dashboard/2.0"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    # -- helpers ---------------------------------------------------------
    def _static_path(self, path):
        if path not in STATIC_FILES:
            return None
        fname, _ = STATIC_FILES[path]
        return os.path.join(STATIC_DIR, fname)

    def _send(self, code, body, ctype):
        data = body if isinstance(body, bytes) else body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        if len(data) > 4096 and "gzip" in (self.headers.get("Accept-Encoding") or ""):
            data = gzip.compress(data, 6)
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj), "application/json")

    # -- routes ----------------------------------------------------------
    def do_HEAD(self):
        path = urlparse(self.path).path
        fp = self._static_path(path)
        if fp is not None and os.path.isfile(fp):
            _, ctype = STATIC_FILES[path]
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(os.path.getsize(fp)))
        elif path == "/api/logs":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", "0")
        elif path.startswith("/logs/"):
            name = os.path.basename(unquote(path[len("/logs/"):]))
            lp = os.path.join(RESULTS_DIR, name)
            if (TGZ_RE.match(name) or LOG_RE.match(name)) and os.path.isfile(lp):
                self.send_response(200)
                if TGZ_RE.match(name):
                    self.send_header("Content-Type", "application/gzip")
                    self.send_header("Content-Disposition",
                                     'attachment; filename="%s.results.tgz"'
                                     % name[:-4])
                else:
                    self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Content-Length", str(os.path.getsize(lp)))
            else:
                self.send_response(404)
                self.send_header("Content-Length", "0")
        else:
            self.send_response(404)
            self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def do_GET(self):
        path = urlparse(self.path).path

        fp = self._static_path(path)
        if fp is not None:
            if not os.path.isfile(fp):
                self._json({"error": f"static file missing: {STATIC_FILES[path][0]} (deploy the static/ directory next to server.py)"}, code=500)
                return
            try:
                with open(fp, "rb") as f:
                    self._send(200, f.read(), STATIC_FILES[path][1])
            except OSError as e:
                self._json({"error": str(e)}, code=500)
            return

        if path == "/api/logs":
            try:
                out = []
                for n in os.listdir(RESULTS_DIR):
                    lp = os.path.join(RESULTS_DIR, n)
                    if LOG_RE.match(n) and os.path.isfile(lp):
                        try:
                            st = os.stat(lp)
                            entry = {"name": n, "size": st.st_size,
                                     "mtime": int(st.st_mtime * 1000)}
                            entry.update(_summary_for(n, lp, st))
                            # Sidecar asset (new-style runs): results.tgz
                            # transferred out-of-band, collected by the vng
                            # runner as <stem>.tgz next to the log. Checked
                            # per request, not cached: it appears when the run
                            # finishes, without the log file changing again.
                            sp = os.path.join(RESULTS_DIR, n[:-4] + ".tgz")
                            try:
                                entry["sidecarBytes"] = os.path.getsize(sp)
                            except OSError:
                                entry["sidecarBytes"] = None
                            out.append(entry)
                        except OSError:
                            pass
                out.sort(key=lambda e: e["name"])
                self._json(out)
            except FileNotFoundError:
                self._json([])
            return

        if path.startswith("/logs/"):
            name = os.path.basename(unquote(path[len("/logs/"):]))
            if TGZ_RE.match(name):
                sp = os.path.join(RESULTS_DIR, name)
                if not os.path.isfile(sp):
                    self._json({"error": "not found"}, code=404)
                    return
                try:
                    with open(sp, "rb") as f:
                        data = f.read()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/gzip")
                    self.send_header("Content-Disposition",
                                     'attachment; filename="%s.results.tgz"'
                                     % name[:-4])
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    if self.command != "HEAD":
                        self.wfile.write(data)
                except OSError as e:
                    self._json({"error": str(e)}, code=500)
                return
            if not LOG_RE.match(name):
                self._json({"error": "invalid log file name"}, code=400)
                return
            lp = os.path.join(RESULTS_DIR, name)
            if not os.path.isfile(lp):
                self._json({"error": "not found"}, code=404)
                return
            try:
                with open(lp, "rb") as f:
                    self._send(200, f.read(), "text/plain; charset=utf-8")
            except OSError as e:
                self._json({"error": str(e)}, code=500)
            return

        self._json({"error": "not found"}, code=404)


def main():
    global RESULTS_DIR
    ap = argparse.ArgumentParser(description="xfstests Results Dashboard service")
    ap.add_argument("--results", "-r", default="./results",
                    help="path to the results directory (default: ./results)")
    ap.add_argument("--port", "-p", type=int, default=8080,
                    help="port to listen on (default: 8080)")
    ap.add_argument("--bind", "-b", default="127.0.0.1",
                    help="address to bind to (default: 127.0.0.1; use 0.0.0.0 to expose)")
    args = ap.parse_args()

    if not os.path.isdir(args.results):
        print(f"warning: results directory '{args.results}' does not exist yet; "
              f"it will be checked on every request", file=sys.stderr)
    RESULTS_DIR = os.path.abspath(args.results)

    url = f"http://{args.bind if args.bind != '0.0.0.0' else 'localhost'}:{args.port}/"
    print(f"xfstests dashboard v2.0: {url}")
    print(f"static files from: {STATIC_DIR}")
    print(f"serving logs from: {RESULTS_DIR}")

    httpd = ThreadingHTTPServer((args.bind, args.port), Handler)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()
