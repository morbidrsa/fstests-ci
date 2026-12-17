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
                                    notRun, finished, failures, kernelCommit,
                                    assetBytes, sidecarBytes}]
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
    GET /api/rca          -> JSON [{name, state, exit, started, ended,
                                        mdBytes, jsonBytes}] RCA job status
    POST /api/rca          -> start an RCA job for one finished run; requires
                              the X-RCA-Token header (config RCA_TOKEN; empty
                              => feature disabled, fail-closed). Body:
                              {"name": "<log filename>"}; 202 when accepted.
    POST /api/rca/cancel   -> kill the running job (same token gate).
    GET /rca/<artifact>    -> RCA artifacts: <stem>.{md,json,report.txt,
                              llm.log} from results/rca/ (stem must be a
                              valid log stem; read-only, no token needed)
    HEAD on any GET route -> same headers, no body

Requires: Python 3.7+ standard library only.
"""

import argparse
import gzip
import hmac
import json
import os
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

import rca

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
# The vng runner scripts print this before booting the VM (host-side, so a
# mid-run push cannot corrupt it): the exact commit whose kernel the run
# booted. Last-match-wins like every other field here (there is one per log).
KERNEL_COMMIT_RE = re.compile(r"^---\s*KERNEL-COMMIT:\s*(\S+)")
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

# --- kernel-bug-rca integration -----------------------------------------
# RCA config (repo-root config file) is read once at startup - restart the
# service after changing RCA_* knobs. The job manager (single running slot,
# detached kernel_bug_rca.py subprocesses) lives in the rca module; this
# file only adds the HTTP routing layer on top.

RCA_CFG = {}
RCA_TOKEN = ""
JOBS = None                   # rca.JobManager; built in main()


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
    kernel_commit = None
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
        m = KERNEL_COMMIT_RE.match(line)
        if m:
            kernel_commit = m.group(1)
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
        "kernelCommit": kernel_commit,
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

    def _index_html(self):
        """index.html with the RCA token injected into its placeholder
        <meta> tag. Empty token (feature disabled) ships an empty value
        and app.js then renders no RCA controls at all (fail-closed)."""
        with open(os.path.join(STATIC_DIR, "index.html"), "rb") as f:
            return f.read().replace(b"__RCA_TOKEN__",
                                    RCA_TOKEN.encode("utf-8"))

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
            if STATIC_FILES[path][0] == "index.html":
                length = len(self._index_html())
            else:
                length = os.path.getsize(fp)
            self.send_header("Content-Length", str(length))
        elif path == "/api/logs" or path == "/api/rca":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", "0")
        elif path.startswith("/rca/"):
            name = os.path.basename(unquote(path[len("/rca/"):]))
            ap = JOBS.artifact_path(name) if JOBS is not None else None
            if ap is not None:
                self.send_response(200)
                self.send_header("Content-Type", rca.artifact_ctype(name))
                self.send_header("Content-Length", str(os.path.getsize(ap)))
            else:
                self.send_response(404)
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
                if STATIC_FILES[path][0] == "index.html":
                    self._send(200, self._index_html(), STATIC_FILES[path][1])
                else:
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

        if path == "/api/rca":
            self._json(JOBS.status() if JOBS is not None else [])
            return

        if path.startswith("/rca/"):
            self._serve_rca_artifact(path[len("/rca/"):])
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

    # -- kernel-bug-rca routes --------------------------------------------
    def _rca_json_body(self):
        """Parse the request's JSON body; returns the dict, or None on any
        parse failure (the caller decides the status code)."""
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        raw = self.rfile.read(n) if n > 0 else b""
        try:
            return json.loads(raw.decode("utf-8", "replace"))
        except ValueError:
            return None

    def _rca_authed(self):
        """True when the request carries the configured RCA token. Empty
        configured token = feature disabled (fail-closed): always 403."""
        if not RCA_TOKEN:
            self._json({"error": "RCA disabled: set RCA_TOKEN in the repo "
                                 "config and restart the service"}, code=403)
            return False
        tok = self.headers.get("X-RCA-Token") or ""
        if not hmac.compare_digest(tok.encode("utf-8"),
                                   RCA_TOKEN.encode("utf-8")):
            self._json({"error": "bad X-RCA-Token"}, code=403)
            return False
        return True

    def _rca_stem(self):
        """Validated run stem from a POST body {"name": "<log filename>"},
        or None (error response already sent)."""
        body = self._rca_json_body()
        name = body.get("name") if isinstance(body, dict) else None
        if not isinstance(name, str) or not LOG_RE.match(name):
            self._json({"error": "expected JSON body "
                                 "{\"name\": \"<log filename>\"}"}, code=400)
            return None
        return name[:-4]

    def _rca_start(self):
        if not self._rca_authed():
            return
        stem = self._rca_stem()
        if stem is None:
            return
        lp = os.path.join(RESULTS_DIR, stem + ".log")
        try:
            st = os.stat(lp)
        except OSError:
            self._json({"error": "not found"}, code=404)
            return
        summary = _summary_for(stem + ".log", lp, st)
        if not summary.get("finished"):
            self._json({"error": "run not finished yet (no 'Failed N of M' "
                                 "summary line in the log)"}, code=400)
            return
        try:
            with open(lp, "rb") as f:
                data = f.read()
            JOBS.start(stem, data, summary, summary.get("kernelCommit"))
        except rca.RCAError as e:
            self._json({"error": e.error}, code=e.code)
            return
        except OSError as e:
            self._json({"error": str(e)}, code=500)
            return
        self._json({"name": stem + ".log", "state": "running"}, code=202)

    def _rca_cancel(self):
        if not self._rca_authed():
            return
        stem = self._rca_stem()
        if stem is None:
            return
        try:
            JOBS.cancel(stem)
        except rca.RCAError as e:
            self._json({"error": e.error}, code=e.code)
            return
        self._json({"name": stem + ".log", "state": "canceled"})

    def _serve_rca_artifact(self, reqname):
        name = os.path.basename(unquote(reqname))
        if JOBS is None:
            self._json({"error": "RCA not initialized"}, code=500)
            return
        ap = JOBS.artifact_path(name)
        if ap is None:
            self._json({"error": "not found"}, code=404)
            return
        try:
            with open(ap, "rb") as f:
                self._send(200, f.read(), rca.artifact_ctype(name))
        except OSError as e:
            self._json({"error": str(e)}, code=500)

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/api/rca":
            self._rca_start()
        elif path == "/api/rca/cancel":
            self._rca_cancel()
        else:
            self._json({"error": "not found"}, code=404)


def main():
    global RESULTS_DIR, RCA_CFG, RCA_TOKEN, JOBS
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

    # RCA config: read once at startup (restart the service after changing
    # the RCA_* knobs). Empty RCA_TOKEN = feature disabled (fail-closed).
    RCA_CFG = rca.load_config()
    RCA_TOKEN = RCA_CFG.get("RCA_TOKEN", "")
    JOBS = rca.JobManager(results_dir=RESULTS_DIR)
    JOBS.set_config(RCA_CFG)

    url = f"http://{args.bind if args.bind != '0.0.0.0' else 'localhost'}:{args.port}/"
    print(f"xfstests dashboard v2.0: {url}")
    print(f"static files from: {STATIC_DIR}")
    print(f"serving logs from: {RESULTS_DIR}")
    if RCA_TOKEN:
        script = RCA_CFG.get("RCA_SCRIPT", "")
        print(f"RCA: enabled (POST /api/rca, X-RCA-Token; script: {script}"
              f"{'' if os.path.isfile(script) else ' -- MISSING'})")
    else:
        print("RCA: disabled (RCA_TOKEN empty in config)")

    httpd = ThreadingHTTPServer((args.bind, args.port), Handler)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()
