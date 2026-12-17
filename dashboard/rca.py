#!/usr/bin/env python3
"""
kernel-bug-rca integration for the fstests dashboard (stdlib only).

Drives the kernel_bug_rca.py tool as a detached subprocess - one job at a
time, user-triggered from the dashboard UI (POST /api/rca). A local copy of
the tool lives next to this module (dashboard/kernel_bug_rca.py) and is ours
to patch; everything here is framework-agnostic so fstests-dashboard.py only
adds the HTTP routing layer on top (and a future move to a real web
framework would rewrite only that routing layer, not this module).

Config knobs (repo-root config, read once at server start - restart the
service after changing them):
    RCA_TOKEN        shared secret for POST /api/rca (X-RCA-Token header);
                     empty => the feature is disabled (fail-closed)
    RCA_SCRIPT       path to kernel_bug_rca.py (default: the local copy
                     dashboard/kernel_bug_rca.py next to this module)
    RCA_BACKEND      ollama | vllm | mistral | claude
    RCA_MODEL        model name (tool's per-backend default if empty)
    RCA_TIMEOUT      per-LLM-call HTTP timeout in seconds, forwarded to the
                     tool as KERNEL_RCA_TIMEOUT (empty = the tool's own
                     default of 240; local decode can need far more)
    RCA_EXTRA_ARGS   extra argv for the tool (shlex-split), e.g.
                     "--no-json-mode --skills DIR"
The kernel tree analyzed is $KDIR from the same config; a run's
--- KERNEL-COMMIT --- marker (if any) pins the exact ref via --branch.

Artifacts live in <results>/rca/<stem>.{report.txt,llm.log,md,json}:
the extracted report we feed the tool, the tool's stderr progress log,
and the tool's --out/--json-out outputs. The directory is gitignored.
"""

import json
import os
import re
import shlex
import signal
import subprocess
import sys
import threading
import time

# Repo root = parent of the dashboard/ directory this module lives in.
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# Console-log asset markers and the log-name stem format, mirrored from
# fstests-dashboard.py (the server keeps its own copies; these are used by
# the extractor and the artifact routes).
START_MARK_RE = re.compile(r"^---\s*%<\s*---\s*$")
END_MARK_RE = re.compile(r"^---\s*>%\s*---\s*$")
STEM = r"fstests-\d{4}-\d{2}-\d{2}-\d{2}:\d{2}(?::\d{2})?"
ARTIFACT_RE = re.compile(r"^(%s)\.(md|json|report\.txt|llm\.log)$" % STEM,
                         re.IGNORECASE)

# Crash/splat anchors for the extraction, mirroring kernel_bug_rca.py's own
# CRASH_PATTERNS (kept in sync by eye - the tool re-extracts traces from the
# report anyway; this front-loads the valuable content because the tool
# truncates its input hard: triage sees the first ~24 KB of the body).
CRASH_ANCHOR_RE = re.compile(
    r"general protection fault|bug:|warning:|oops:|kernel panic|call trace:|"
    r"rip:|unable to handle|list_del corruption|refcount_t|"
    r"workqueue:.*hung|task .* blocked for more than|hung_task|i/o error|"
    r"btrfs error|btrfs warning|btrfs:.*assert|xfs.*error|blk_zone|"
    r"zone append|write pointer",
    re.IGNORECASE)

DEFAULTS = {
    "RCA_TOKEN": "",
    # The tool is vendored next to this module; RCA_SCRIPT can override.
    "RCA_SCRIPT": os.path.join(os.path.dirname(os.path.abspath(__file__)),
                               "kernel_bug_rca.py"),
    "RCA_BACKEND": "ollama",
    # The tool's own default (qwen3:32b) is not pulled on this box; qwen4 is.
    "RCA_MODEL": "qwen4:35b-a3b",
    # Empty = the tool's own default (240 s per LLM call).
    "RCA_TIMEOUT": "",
    "RCA_EXTRA_ARGS": "",
}


def artifact_ctype(name):
    """Content type for an RCA artifact (used by the server's routes)."""
    if name.endswith(".json"):
        return "application/json"
    return "text/plain; charset=utf-8"


class RCAError(Exception):
    """Job/route failure carrying the HTTP status the server should use."""

    def __init__(self, code, error):
        super().__init__(error)
        self.code = code
        self.error = error


def load_config(path=None):
    """Lenient KEY=VALUE parser for the repo config (the shell subset used
    there: comments, blanks, bare values, optional quotes). $RCA_CONFIG
    overrides the path - the test harnesses use it to point the server at a
    synthetic config."""
    path = (path or os.environ.get("RCA_CONFIG")
            or os.path.join(REPO_ROOT, "config"))
    cfg = {}
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                cfg[k.strip()] = v.strip().strip("\"'")
    except OSError:
        pass
    return cfg


def effective_config(cfg):
    """DEFAULTS overridden by the (RCA_*) config file entries."""
    out = dict(DEFAULTS)
    out.update(cfg)
    return out


# ---------------------------------------------------------------------------
# Report extraction: console log -> compact bug report for kernel_bug_rca.py
# ---------------------------------------------------------------------------

def _merge_ranges(anchors, before, after, nlines):
    """Line windows around anchor indices, overlapping ones merged."""
    ranges = []
    for a in anchors:
        s, e = max(0, a - before), min(nlines, a + after)
        if ranges and s <= ranges[-1][1]:
            ranges[-1] = (ranges[-1][0], max(ranges[-1][1], e))
        else:
            ranges.append((s, e))
    return ranges


def build_report(data, summary, kernel_commit, run_label):
    """Curate one run's console log into the report we hand the tool.

    Order matters: the tool truncates its input hard (triage prompt takes
    the first ~24 KB of the body, its own trace extraction caps at 20 KB,
    the RCA prompt 8 KB), so the most-valuable content goes first:
    ground-truth header, then kernel splat regions, then per-failing-test
    windows. The base64 asset region between the %</>% markers is skipped
    wholesale - base64 never reaches the LLM.
    """
    text = data.decode("utf-8", "replace")
    lines = re.split(r"\r\n|\n|\r", text)

    # Blank the base64 asset region wholesale (markers inclusive) into a
    # parallel array: every window below is a raw line slice, so the region
    # must be gone from the array the slices read - base64 never reaches the
    # LLM. Blanking (not dropping) keeps line numbering 1:1 with the log.
    in_asset = False
    clean = []
    for ln in lines:
        if START_MARK_RE.match(ln):
            in_asset = True
            clean.append("")
            continue
        if in_asset:
            clean.append("")
            if END_MARK_RE.match(ln):
                in_asset = False
            continue
        clean.append(ln)
    n = len(clean)

    failed = summary.get("failed")
    total = summary.get("total")
    head = ["Subject: fstests run %s: %s" % (
        run_label,
        ("%s of %s tests failed" % (failed, total)) if failed is not None
        else "outcome unknown (run unfinished or summary line lost)")]
    head.append("")
    head.append("Run: %s" % run_label)
    if kernel_commit:
        head.append("Kernel commit: %s" % kernel_commit)
    if summary.get("fstyp"):
        head.append("FSTYP: %s" % summary["fstyp"])
    if failed is not None:
        nr = summary.get("notRun")
        head.append("Failed: %s of %s tests%s" % (
            failed, total,
            "" if nr is None else "; not run: %s" % nr))
    if summary.get("failures"):
        head.append("Failures: %s" % " ".join(summary["failures"]))
    head.append("")

    # Single pass: find crash anchors (blanked asset lines can't match).
    anchors = []
    for i, ln in enumerate(clean):
        if CRASH_ANCHOR_RE.search(ln):
            anchors.append(i)

    out = list(head)
    out.append("===== KERNEL SPLATS / OOPS / HUNG TASKS (%d anchor(s) in the "
               "log) =====" % len(anchors))
    ranges = _merge_ranges(anchors, before=2, after=40, nlines=n)
    budget = 48000
    used = 0
    shown = 0
    for s, e in ranges:
        block = "\n".join(clean[s:e])
        if used + len(block) > budget and shown:
            break
        out.append("--- splat block @ line %d ---" % (s + 1))
        out.append(block)
        used += len(block)
        shown += 1
    if shown < len(ranges):
        out.append("... %d more splat block(s) omitted (budget); see the log"
                   % (len(ranges) - shown))
    out.append("")

    # Per-failing-test windows: one big alternation, single pass over the
    # lines (ids are distinctive group/NNN strings; longer first so a longer
    # id wins over a shorter prefix of itself).
    failures = summary.get("failures") or []
    out.append("===== FAILED-TEST OUTPUT WINDOWS =====")
    if not failures:
        out.append("(the log's ground-truth Failures: line lists none)")
    else:
        ids = sorted(set(failures), key=len, reverse=True)
        id_re = re.compile("|".join(re.escape(i) for i in ids))
        idx_by_id = {i: [] for i in ids}
        for i, ln in enumerate(clean):
            for m in id_re.finditer(ln):
                idx_by_id[m.group(0)].append(i)
        budget = 64000
        used = 0
        omitted = 0
        for tid in ids:
            idxs = idx_by_id.get(tid) or []
            if not idxs:
                continue
            tranges = _merge_ranges(idxs, before=12, after=12, nlines=n)
            out.append("--- %s (%d mention(s)) ---" % (tid, len(idxs)))
            for s, e in tranges:
                block = "\n".join(clean[s:e])
                if used + len(block) > budget and used:
                    omitted += 1
                    continue
                out.append(block)
                used += len(block)
        if omitted:
            out.append("... %d window(s) omitted (budget); see the log/tgz"
                       % omitted)
    out.append("")
    out.append("(extraction is best-effort: serial-console noise can destroy "
               "lines; the run's results.tgz and console log remain the "
               "ground truth)")
    return "\n".join(out)


# ---------------------------------------------------------------------------
# Job manager: one detached kernel_bug_rca.py at a time
# ---------------------------------------------------------------------------

class JobManager:
    def __init__(self, results_dir=None):
        # Artifacts live under <results>/rca/; the server passes its own
        # --results value so the two never disagree.
        self.results_dir = os.path.abspath(results_dir or "results")
        self._cfg = effective_config({})
        self._lock = threading.Lock()
        self._jobs = {}          # stem -> job dict
        self._warm_model = None  # model pre-warmed for ollama (backend swap)

    def set_config(self, cfg):
        self._cfg = effective_config(cfg)

    def _rca_dir(self):
        d = os.path.join(self.results_dir, "rca")
        os.makedirs(d, exist_ok=True)
        return d

    def _build_prewarm(self):
        """Best-effort ollama warm-up so a cold model load doesn't blow the
        tool's per-call HTTP timeout (RCA_TIMEOUT). ollama only."""
        if self._cfg.get("RCA_BACKEND", "ollama") != "ollama":
            return ""
        model = self._cfg.get("RCA_MODEL") or DEFAULTS["RCA_MODEL"]
        base = os.environ.get("OLLAMA_URL", "http://localhost:11434/v1")
        payload = json.dumps({"model": model,
                              "messages": [{"role": "user", "content": "."}],
                              "stream": False})
        return ("curl -s -m 900 -o /dev/null -H 'Content-Type: application/json' "
                "-d %s %s >/dev/null 2>&1 || true"
                % (shlex.quote(payload), shlex.quote(base.rstrip("/") + "/chat/completions")))

    def start(self, stem, data, summary, kernel_commit):
        """Extract the run's report and spawn the tool detached. Raises
        RCAError(409) when a job is already running."""
        cfg = self._cfg
        script = cfg.get("RCA_SCRIPT", "")
        if not script or not os.path.isfile(script):
            raise RCAError(500, "RCA_SCRIPT not found: %r (check the config)"
                          % script)
        kdir = cfg.get("KDIR", "")

        with self._lock:
            for s, j in self._jobs.items():
                if j["state"] == "running":
                    raise RCAError(409, "an RCA job is already running: %s.log" % s)
            rca_dir = self._rca_dir()
            report_path = os.path.join(rca_dir, stem + ".report.txt")
            md_path = os.path.join(rca_dir, stem + ".md")
            json_path = os.path.join(rca_dir, stem + ".json")
            llm_log = os.path.join(rca_dir, stem + ".llm.log")

            report = build_report(data, summary, kernel_commit, stem)
            with open(report_path, "w", encoding="utf-8") as f:
                f.write(report)

            argv = [sys.executable, script, report_path]
            if kdir:
                argv += ["--repo", kdir]
            if kernel_commit and kernel_commit != "unknown":
                argv += ["--branch", kernel_commit]
            argv += ["--backend", cfg.get("RCA_BACKEND", "ollama")]
            if cfg.get("RCA_MODEL"):
                argv += ["--model", cfg["RCA_MODEL"]]
            argv += ["--out", md_path, "--json-out", json_path]
            argv += shlex.split(cfg.get("RCA_EXTRA_ARGS", ""))

            shell = self._build_prewarm()
            if shell:
                shell += "\n"
            shell += "exec " + " ".join(shlex.quote(a) for a in argv)

            env = None
            timeout = (cfg.get("RCA_TIMEOUT") or "").strip()
            if timeout:
                env = dict(os.environ, KERNEL_RCA_TIMEOUT=timeout)

            with open(llm_log, "wb") as lf:
                proc = subprocess.Popen(["sh", "-c", shell],
                                        stdout=lf, stderr=subprocess.STDOUT,
                                        stdin=subprocess.DEVNULL,
                                        start_new_session=True,
                                        env=env)
            self._jobs[stem] = {"state": "running", "proc": proc,
                                "started": time.time(), "ended": None,
                                "exit": None}

    def _reap(self):
        """Finalize finished processes (caller holds the lock)."""
        for s, j in self._jobs.items():
            if j["state"] == "running" and j["proc"] is not None:
                rc = j["proc"].poll()
                if rc is not None:
                    j["state"] = "done" if rc == 0 else "failed"
                    j["exit"] = rc
                    j["ended"] = time.time()

    def status(self):
        """Job list for the UI: live registry merged with artifacts on disk
        (so completed state survives a server restart). Entries carry the
        artifact sizes (null until the tool has written them)."""
        with self._lock:
            self._reap()
            live = dict(self._jobs)
        stems = set(live)
        try:
            for n in os.listdir(self._rca_dir()):
                m = ARTIFACT_RE.match(n)
                if m:
                    stems.add(m.group(1))
        except OSError:
            pass
        out = []
        for s in sorted(stems):
            j = live.get(s)
            entry = {"name": s + ".log",
                     "state": j["state"] if j else "done",
                     "exit": j["exit"] if j else None,
                     "started": j["started"] if j else None,
                     "ended": j["ended"] if j else None}
            for ext, key in (("md", "mdBytes"), ("json", "jsonBytes")):
                try:
                    entry[key] = os.path.getsize(
                        os.path.join(self._rca_dir(), s + "." + ext))
                except OSError:
                    entry[key] = None
            out.append(entry)
        return out

    def artifact_path(self, name):
        """Resolved path of a valid artifact file name, or None (invalid
        name or not on disk yet)."""
        if not ARTIFACT_RE.match(name):
            return None
        p = os.path.join(self._rca_dir(), name)
        return p if os.path.isfile(p) else None

    def cancel(self, stem):
        with self._lock:
            j = self._jobs.get(stem)
            if not j or j["state"] != "running":
                raise RCAError(404, "no running RCA job for %s.log" % stem)
            try:
                os.killpg(j["proc"].pid, signal.SIGTERM)
            except OSError as e:
                raise RCAError(500, "kill failed: %s" % e)
            j["state"] = "canceled"
            j["ended"] = time.time()
