"use strict";
/* ------------------------------------------------------------------ *
 * Log parsing (same parser as the standalone HTML version)
 * ------------------------------------------------------------------ */
const FILE_RE = /^fstests-(\d{4}-\d{2}-\d{2})-(\d{2}:\d{2}(?::\d{2})?)\.log$/i;

const TEST_LINE_RE   = /^ {0,2}([\w-]+)\/(\d+)\s+(.*)$/;
const NOTRUN_RE      = /\[not run\]/i;
const FAILED_RE      = /\[failed|- output mismatch|_check_dmesg: something found|is inconsistent|died abnormally/;
const SUMMARY_RE     = /^(Ran:|Not run:|Failures:|Failed \d+ of \d+ test)/i;
const CRASH_HARD_RE  = /kernel panic|Oops:|BUG:|KASAN:|general protection fault|Internal error:|unable to handle kernel/i;
const CRASH_WARN_RE  = /WARNING:|possible circular locking|DEADLOCK|lockdep|stack backtrace:/i;

function parseLog(fileName, text) {
  const m = fileName.match(FILE_RE);
  const run = {
    fileName,
    date: m ? m[1] : null,
    time: m ? m[2] : null,
    id: m ? `${m[1]} ${m[2]}` : fileName,
    fstyp: "unknown",
    platform: "",
    kernel: "",
    mkfs: "",
    mountOpts: "",
    sections: [],
    tests: new Map(),
    notRunIds: new Set(),
    passedCount: 0,
    failedCount: 0,
    notRunCount: 0,
    summaryFailed: null,
    summaryTotal: null,
    ranList: null,        // "Ran:" summary line: every test xfstests tried
    notRunList: null,     // "Not run:" summary line
    failuresList: null,    // "Failures:" summary line
    body: null,           // body-derived counters before reconciliation (see below)
    lostIds: [],          // Ran: entries whose body line console noise destroyed
    ranLost: 0,           // summaryTotal - len(Ran:): names lost from the Ran: line itself
    order: [],            // every parsed test in log order: {id, status, time, reason}
    assetB64: null,     // base64 payload between "--- %< ---" and "--- >% ---"
    assetBytes: null,
  };

  // Serial-console logs mix \r\n, \r\r\n and bare \r/\n (console interleaving
  // even splits single logical lines). Split on any of them and drop any
  // trailing CR a split left behind, so anchors like $ and \s*$ stay exact.
  const lines = text.split(/\r\n|\n|\r/).map(l => l.replace(/\r+$/, ""));
  let cur = null;
  let inAsset = false;      // between "--- %< ---" and "--- >% ---" (or EOF)
  let assetChunks = [];

  // The end marker may never arrive: the runner tars the results dir and the
  // VM is often powered down right afterwards (dmesg can even glue itself
  // onto the last base64 line without a newline). So the asset section ends
  // at the end marker OR at end of file, whichever comes first.
  const finalizeAsset = () => {
    inAsset = false;
    const b64 = assetChunks.join("");
    assetChunks = [];
    if (b64.length > 8) {   // sanity: not just decode noise
      run.assetB64 = b64;
      run.assetBytes = Math.floor(b64.length * 3 / 4);
    }
  };

  const startTest = (group, seq, rest) => {
    cur = { id: `${group}/${seq}`, group, seq: +seq, status: null, time: null, reason: "", output: [], crash: null };
    scanContent(rest);
  };

const KERN_LINE_RE   = /^\s*\[\s*\d+\.\d+\]/;   // kernel console noise "[ 123.456] ..."

  const scanContent = (s) => {
    if (!s) return;
    // crash indicators can appear in kernel console noise
    if (CRASH_HARD_RE.test(s)) cur.crash = "crash";
    else if (CRASH_WARN_RE.test(s) && cur.crash !== "crash") cur.crash = cur.crash || "warn";
    // kernel-timestamped lines are dmesg output only - they never decide status
    if (KERN_LINE_RE.test(s)) return;
    // "[not run]" is terminal: nothing after it can turn the test into a fail/pass
    if (cur.status === "notrun") return;
    if (NOTRUN_RE.test(s)) { cur.status = "notrun"; cur.reason = s.replace(/\[not run\]\s*/i, "").trim(); return; }
    if (FAILED_RE.test(s)) { cur.status = "fail"; return; }
    const t = s.match(/(?:^|\s)(\d+)s\s*$/);
    if (t && cur.time == null) cur.time = +t[1];
  };

  const finishTest = () => {
    if (!cur) return;
    if (cur.status === "fail" || (cur.status === null && (cur.time != null || cur.output.length))) {
      if (cur.status !== "fail") cur.status = "pass";
      run.tests.set(cur.id, cur);
      if (cur.status === "fail") run.failedCount++; else run.passedCount++;
      run.order.push({ id: cur.id, status: cur.status, time: cur.time, reason: cur.reason });
    } else if (cur.status === "notrun") {
      run.notRunCount++;
      run.notRunIds.add(cur.id);
      run.order.push({ id: cur.id, status: "notrun", time: null, reason: cur.reason });
    }
    cur = null;
  };

  for (const line of lines) {
    let mm;
    // Embedded binary asset: the runner tars+gzips the results dir and
    // appends it base64-encoded between marker lines. Collect it raw;
    // the download link decodes it in the browser.
    if (/^---\s*%<\s*---\s*$/.test(line)) {
      finishTest();
      inAsset = true; assetChunks = [];
      continue;
    }
    if (inAsset) {
      if (/^---\s*>%\s*---\s*$/.test(line)) {
        finalizeAsset();
      } else {
        // Console noise can interleave with the base64: whole dmesg lines,
        // or a kernel timestamp glued onto the tail of a base64 line
        // without any newline ("...kzZF[ 6108.659726] ACPI: ..."). Base64
        // itself never contains "[", so cut at the first timestamp
        // fragment, then keep the line only if what remains is pure
        // base64 - stray text ("reboot: Power down") is dropped.
        const cleaned = line.replace(/\[\s*\d+\.\d+\].*/g, "").trim();
        if (cleaned !== "" && /^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
          assetChunks.push(cleaned);
        }
      }
      continue;
    }
    if ((mm = line.match(/^(FSTYP|PLATFORM|MKFS_OPTIONS|MOUNT_OPTIONS)\s*--?\s*(.*)$/))) {
      const key = mm[1], val = mm[2].trim();
      if (key === "FSTYP") run.fstyp = val;
      else if (key === "PLATFORM") run.platform = val;
      else if (key === "MKFS_OPTIONS") run.mkfs = val;
      else run.mountOpts = val;
      continue;
    }
    if ((mm = line.match(/^KERNEL:\s*(.+)$/i))) { run.kernel = mm[1].trim(); continue; }
    if ((mm = line.match(/^SECTION\s*--\s*(\S+)/))) {
      finishTest();
      if (!run.sections.includes(mm[1])) run.sections.push(mm[1]);
      continue;
    }
    if ((mm = line.match(TEST_LINE_RE)) && !SUMMARY_RE.test(line)) {
      finishTest();
      startTest(mm[1], mm[2], mm[3]);
      continue;
    }
    if (SUMMARY_RE.test(line)) {
      finishTest();
      if ((mm = line.match(/^Ran:\s+(.*)$/i))) {
        run.ranList = mm[1].trim().split(/\s+/).filter(Boolean);
      }
      if ((mm = line.match(/^Not run:\s+(.*)$/i))) {
        run.notRunList = mm[1].trim().split(/\s+/).filter(Boolean);
      }
      if ((mm = line.match(/^Failures:\s+(.*)$/i))) {
        run.failuresList = mm[1].trim().split(/\s+/).filter(Boolean);
      }
      if ((mm = line.match(/^Failed (\d+) of (\d+) tests/i))) {
        run.summaryFailed = +mm[1]; run.summaryTotal = +mm[2];
      }
      continue;
    }
    if (cur) {
      scanContent(line);
      if (line.trim() !== "") cur.output.push(line);
    }
  }
  finishTest();
  if (inAsset) finalizeAsset();   // end marker never came - VM died mid-asset

  // Console noise can eat the first character(s) of a group name in a test
  // header line ("generic/679" captured as "eneric/679", "eric/663"). The
  // summary list lines carry the intact names, so use them to repair body
  // IDs whose group is a suffix of exactly one known group (ambiguous
  // cases are left alone).
  const knownGroups = new Set();
  for (const list of [run.ranList, run.notRunList, run.failuresList])
    if (list) for (const tok of list) {
      const i = tok.lastIndexOf("/");
      if (i > 0) knownGroups.add(tok.slice(0, i));
    }
  const repairGroup = grp => {
    if (knownGroups.has(grp)) return grp;
    let cand = null;
    for (const g of knownGroups)
      if (g !== grp && g.endsWith(grp)) {
        if (cand !== null && cand !== g) return grp;   // ambiguous
        cand = g;
      }
    return cand !== null ? cand : grp;
  };
  if (knownGroups.size) {
    const fixId = id => {
      const i = id.lastIndexOf("/");
      if (i <= 0) return id;
      const grp = id.slice(0, i);
      const rg = repairGroup(grp);
      return rg === grp ? id : `${rg}/${id.slice(i + 1)}`;
    };
    const fixedTests = new Map();
    for (const [id, t] of run.tests) {
      const nid = fixId(id);
      if (nid !== id) { t.id = nid; t.group = nid.slice(0, nid.lastIndexOf("/")); }
      fixedTests.set(nid, t);
    }
    run.tests = fixedTests;
    for (const o of run.order) o.id = fixId(o.id);
    if (run.notRunIds.size) {
      const nr2 = new Set();
      for (const id of run.notRunIds) nr2.add(fixId(id));
      run.notRunIds = nr2;
    }
    for (const key of ["ranList", "notRunList", "failuresList"]) {
      const list = run[key];
      if (list) run[key] = list.map(tok => {
        const i = tok.lastIndexOf("/");
        return i <= 0 ? tok : fixId(tok);
      });
    }
  }

  // Ground-truth reconciliation. The log's own "Failed N of M tests" line
  // is what xfstests concluded - the authoritative tally for the run. The
  // body heuristics can disagree in both directions: console noise destroys
  // whole test lines (under-count), and older check versions counted
  // post-test fs-check noise differently (e.g. "filesystem ... is
  // inconsistent" in a passing test's console block, over-count). Headline
  // counts therefore reconcile to the summary line; the body snapshot is
  // kept so sync() can report how much of the body survived.
  if (run.summaryTotal != null) {
    run.body = { ran: run.passedCount + run.failedCount, failed: run.failedCount, notrun: run.notRunCount };
    // When the "Failures:" list is complete (its length equals the FO
    // line's N), it is the run's authoritative failure set: any body line
    // that matched a failure pattern but is not listed was counted as a
    // pass by the run itself; any listed failure whose body line console
    // noise destroyed gets a synthesized entry so the detail view agrees
    // with the headline counts.
    if (run.failuresList && run.failuresList.length === run.summaryFailed) {
      const fl = new Set(run.failuresList);
      for (const t of run.tests.values())
        if (t.status === "fail" && !fl.has(t.id)) t.status = "pass";
      for (const o of run.order)
        if (o.status === "fail" && !fl.has(o.id)) o.status = "pass";
      for (const id of fl)
        if (!run.tests.has(id)) {
          const i = id.lastIndexOf("/");
          run.tests.set(id, {
            id, group: id.slice(0, i), seq: +id.slice(i + 1), status: "fail",
            time: null, reason: "test line destroyed by console noise", output: [], crash: null,
          });
        }
    }
    const nr = run.notRunList ? run.notRunList.length : run.notRunCount;
    run.failedCount = run.summaryFailed;
    run.notRunCount = nr;
    run.passedCount = Math.max(0, run.summaryTotal - nr - run.summaryFailed);
  }

  run.totalRan = run.passedCount + run.failedCount;
  run.passRate = run.totalRan ? (run.passedCount / run.totalRan) * 100 : 0;
  run.failedTests = [...run.tests.values()].filter(t => t.status === "fail");
  run.crashTests = [...run.tests.values()].filter(t => t.crash);
  run.groups = [...new Set([...run.tests.values()].map(t => t.group))];
  if (run.sections.length === 0) run.sections = run.groups;
  return run;
}

/* ------------------------------------------------------------------ *
 * Server sync
 *
 * The /api/logs response carries, per log file, the server-computed
 * headline summary (total/failed/not-run counts, fstyp, failure ids,
 * embedded-asset size). The page builds its whole table from that one
 * small request - log bodies are never fetched up front. A body is only
 * fetched when the user opens a run's detail panel, or via the
 * "load all bodies" escape hatch (needed for full-text search over
 * failed-test output). Fetched bodies are cached for the session and
 * re-fetched automatically when their size:mtime changes (watching a
 * run in progress).
 * ------------------------------------------------------------------ */
let runs = [];

/* UI state that must survive the 30s re-renders (AJAX-style):
 * which run's detail row is expanded, and which inner <details> boxes
 * (failed tests, crash boxes, all-tests table) the user has opened. */
let openRunKey = null;            // fileName of the expanded run detail
const openBoxes = new Set();       // "<fileName>|<boxId>" of opened details

/* Cheap revision of a run - if none of these moved, the visible numbers
 * didn't change and the table doesn't need to be re-rendered at all. */
const revOf = r => `${r.totalRan}:${r.failedCount}:${r.notRunCount}`;
const fileState = new Map();   // fileName -> "size:mtime" of the last fetched body
const refetchDirty = new Set(); // names whose last fetch didn't match the listing
const bodyInFlight = new Map(); // fileName -> Promise of an in-progress body fetch

/* Table record built from an /api/logs entry alone. Counts are null while
 * unknown (unfinished run: no summary line yet), and the body-derived
 * fields stay empty until loadBody() swaps in the real parse. */
function stubFromEntry(e) {
  const finished = e.total != null;
  const failed = finished ? e.failed : null;
  const nr = finished ? (e.notRun ?? 0) : null;
  const passed = finished ? Math.max(0, e.total - nr - e.failed) : null;
  const totalRan = finished ? passed + failed : null;
  return {
    fileName: e.name,
    size: e.size,
    fileMtime: e.mtime,
    id: idOf(e.name),
    fstyp: e.fstyp || "unknown",
    platform: "", kernel: "", mkfs: "", mountOpts: "",
    kernelCommit: e.kernelCommit || null,
    sections: [], groups: [],
    tests: new Map(), notRunIds: new Set(),
    passedCount: passed, failedCount: failed, notRunCount: nr,
    totalRan,
    passRate: totalRan ? (passed / totalRan) * 100 : (finished ? 0 : null),
    summaryFailed: finished ? e.failed : null,
    summaryTotal: finished ? e.total : null,
    ranList: null, notRunList: null, failuresList: null,
    body: null, lostIds: [], ranLost: 0, order: [],
    failedTests: (e.failures || []).map(id =>
      ({ id, status: "fail", time: null, reason: "", output: [], crash: null })),
    crashTests: [],
    assetB64: null, assetBytes: e.assetBytes ?? null,
    sidecarBytes: e.sidecarBytes ?? null,
    bodyLoaded: false,
    unfinished: !finished,
    parseSuspect: false,
  };
}

function idOf(fileName) {
  const m = fileName.match(FILE_RE);
  return m ? `${m[1]} ${m[2]}` : fileName;
}

/* Refresh a stub record's headline fields from a fresh /api/logs entry.
 * Records whose body has been fetched own their counts already (they come
 * from the same ground-truth lines), so only stubs are updated here. */
function updateStub(r, e) {
  r.size = e.size;
  r.fileMtime = e.mtime;
  r.sidecarBytes = e.sidecarBytes ?? null;
  // The server parses the --- KERNEL-COMMIT --- marker host-side, so the
  // record carries it even before (or without) a body fetch.
  r.kernelCommit = e.kernelCommit || null;
  if (r.bodyLoaded) return;
  const s = stubFromEntry(e);
  r.passedCount = s.passedCount;
  r.failedCount = s.failedCount;
  r.notRunCount = s.notRunCount;
  r.totalRan = s.totalRan;
  r.passRate = s.passRate;
  r.summaryFailed = s.summaryFailed;
  r.summaryTotal = s.summaryTotal;
  r.failedTests = s.failedTests;
  r.assetBytes = s.assetBytes;
  r.unfinished = s.unfinished;
  if (e.fstyp) r.fstyp = e.fstyp;
}

/* ------------------------------------------------------------------ *
 * Debug mode: open the dashboard with ?debug=1
 * Shows, per fetched log file: expected vs received bytes, parsed totals
 * vs the log's own summary line, and the verdict for each fetch - so
 * transport or parse problems are visible immediately instead of being
 * inferred from wrong numbers on screen.
 * ------------------------------------------------------------------ */
const DEBUG = new URLSearchParams(location.search).has("debug");
const debugLog = [];
let dbgEl = null;
function dbg(entry) {
  if (!DEBUG) return;
  if (!dbgEl) {
    dbgEl = document.createElement("details");
    dbgEl.id = "dbgpanel";
    dbgEl.open = true;
    dbgEl.innerHTML = `<summary style="cursor:pointer;font-weight:700;color:#fbbf24">
      Fetch/parse diagnostics (debug mode)</summary><div id="dbgbody"></div>`;
    Object.assign(dbgEl.style, { position: "fixed", right: "12px", bottom: "12px",
      maxWidth: "46%", maxHeight: "40vh", overflow: "auto", zIndex: 999,
      background: "#0b1220", border: "1px solid #fbbf2455", borderRadius: "10px",
      padding: "10px 12px", fontSize: "11.5px", whiteSpace: "pre-wrap" });
    document.body.appendChild(dbgEl);
  }
  const body = document.getElementById("dbgbody");
  body.innerHTML = debugLog.map(d => `<div style="border-bottom:1px solid #1e293b;padding:4px 0">
<b>${esc(d.name)}</b> ,  expected ${d.expectedSize}B ,  status ${esc(d.status)} ,  received ${d.received ?? "-"}B
  parsed: ${esc(d.parsed ?? "-")} ,  summary: ${esc(d.summary ?? "-")}
  verdict: ${esc(d.verdict)}</div>`).join("");
  console.debug("[xfstests-dbg]", entry);
}
let connected = false;
const dashEl = document.getElementById("dashboard");
const offEl  = document.getElementById("offline");
const connEl = document.getElementById("conn");

/* ------------------------------------------------------------------ *
 * RCA integration (kernel-bug-rca)
 *
 * The server injects the shared secret into index.html
 * (<meta name="rca-token">). Empty means the server has the feature
 * disabled (RCA_TOKEN unset in the repo config) - the client then
 * renders no RCA controls at all (fail-closed). Jobs are user-triggered
 * per finished run, one at a time (server-enforced single slot); their
 * states live in rcaJobs, refreshed on every sync(). The modal renders
 * the tool's --json-out artifact (triage / evidence / root cause).
 * ------------------------------------------------------------------ */
const RCA_TOKEN = (() => {
  try {
    const m = document.querySelector('meta[name="rca-token"]');
    return m && m.content ? m.content : "";
  } catch (e) { return ""; }
})();
const RCA_ENABLED = RCA_TOKEN !== "";
let rcaJobs = new Map();   // fileName -> {name, state, exit, started, ended, mdBytes, jsonBytes}
let rcaModalStem = null;   // fileName of the run whose RCA modal is open
let rcaModalDoc = null;    // parsed .json artifact of the open modal
let rcaModalErr = null;    // artifact fetch error of the open modal
let rcaModalEl = null;

const rcaRunning = () => {
  for (const j of rcaJobs.values()) if (j.state === "running") return true;
  return false;
};

async function rcaPost(path, fileName) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-RCA-Token": RCA_TOKEN },
    body: JSON.stringify({ name: fileName }),
  });
  let body = null;
  try { body = await res.json(); } catch (e) { /* non-JSON error body */ }
  if (!res.ok) throw new Error((body && body.error) || ("HTTP " + res.status));
  return body;
}

/* Start an analysis job for one finished run. Optimistically marks it
 * running; the next sync() replaces that with the server's truth. Errors
 * surface on the status line (they get overwritten by the next sync). */
async function rcaStart(fileName) {
  try {
    await rcaPost("/api/rca", fileName);
    rcaJobs.set(fileName, { name: fileName, state: "running", exit: null,
                            started: Date.now() / 1000, ended: null });
    render();
  } catch (e) {
    setConn(true, "RCA start failed: " + e.message);
  }
}

async function rcaCancel(fileName) {
  try {
    await rcaPost("/api/rca/cancel", fileName);
  } catch (e) {
    setConn(true, "RCA cancel failed: " + e.message);
  }
  await syncRcaJobs();
  render();
}

/* Refresh job states from the server; returns true when something
 * changed (the caller re-renders the table then). An open modal follows
 * its job's state: running -> done pulls the JSON artifact, other
 * transitions just re-render the shell. */
async function syncRcaJobs() {
  let jobs;
  try {
    const res = await fetch("/api/rca");
    if (!res.ok) throw new Error("API " + res.status);
    jobs = await res.json();
  } catch (e) {
    return false;   // server without the RCA routes: leave things as-is
  }
  const next = new Map(jobs.map(j => [j.name, j]));
  let changed = next.size !== rcaJobs.size;
  if (!changed) {
    for (const [k, j] of next) {
      const old = rcaJobs.get(k);
      if (!old || old.state !== j.state || old.exit !== j.exit) { changed = true; break; }
    }
  }
  rcaJobs = next;
  if (!changed) return false;
  if (rcaModalStem) {
    const j = rcaJobs.get(rcaModalStem);
    if (j && j.state === "done") loadRcaModalDoc(rcaModalStem, true);
    else renderRcaModal();
  }
  return true;
}

/* Per-run row control: one small pill whose face follows the job state.
 * Rendered empty when the page carries no token (fail-closed). */
function rcaCellHtml(r) {
  if (!RCA_ENABLED) return "";
  const j = rcaJobs.get(r.fileName);
  const state = j ? j.state : null;
  if (state === "running") {
    const el = j.started ? Math.max(0, Math.round(Date.now() / 1000 - j.started)) : null;
    return ` <button class="rca-btn running" title="RCA analysis running${el != null ? " for " + el + "s" : ""} - click to view progress / cancel">&#9203; RCA</button>`;
  }
  if (state === "done")
    return ` <button class="rca-btn done" title="RCA analysis done - click to view">&#10003; RCA</button>`;
  if (state === "failed" || state === "canceled")
    return ` <button class="rca-btn failed" title="RCA ${state}${j && j.exit != null ? " (exit " + j.exit + ")" : ""} - click for details / retry">&#10007; RCA</button>`;
  if (r.unfinished)
    return ` <button class="rca-btn" disabled title="the run has not finished yet (no summary line) - nothing to analyze">&#9655; RCA</button>`;
  return ` <button class="rca-btn" title="run kernel-bug-rca root-cause analysis on this run">&#9655; RCA</button>`;
}

function openRcaModal(fileName) {
  closeRcaModal();
  rcaModalStem = fileName;
  rcaModalDoc = null;
  rcaModalErr = null;
  renderRcaModal();
  const j = rcaJobs.get(fileName);
  if (!j || j.state === "done") loadRcaModalDoc(fileName, true);
}

function closeRcaModal() {
  if (rcaModalEl) { rcaModalEl.remove(); rcaModalEl = null; }
  rcaModalStem = null; rcaModalDoc = null; rcaModalErr = null;
}

/* Fetch the tool's --json-out artifact for the open modal. force=true
 * re-fetches even when a document is already held (state transition). */
async function loadRcaModalDoc(fileName, force) {
  if (!force && rcaModalDoc) return;
  rcaModalErr = null;
  try {
    const res = await fetch("/rca/" +
      encodeURIComponent(fileName.replace(/\.log$/i, "") + ".json"));
    if (!res.ok) throw new Error("HTTP " + res.status);
    rcaModalDoc = await res.json();
  } catch (e) {
    rcaModalErr = String((e && e.message) || e);
    rcaModalDoc = null;
  }
  renderRcaModal();
}

/* Render arbitrary JSON values from the tool's artifact defensively:
 * the LLM controls the shapes, so arrays/objects/strings all get a
 * sensible face and nothing is ever injected as HTML unescaped. */
function rcaRenderVal(v) {
  if (v == null || v === "") return `<span style="color:#475569">(none)</span>`;
  if (Array.isArray(v)) {
    if (!v.length) return `<span style="color:#475569">(empty)</span>`;
    return `<ul class="rca-list">${v.map(rcaRenderVal).join("")}</ul>`;
  }
  if (typeof v === "object") {
    return `<ul class="rca-list">${Object.entries(v).map(([k, x]) =>
      `<li><b>${esc(k)}</b>: ${rcaRenderVal(x)}</li>`).join("")}</ul>`;
  }
  return `<span class="rca-text">${esc(String(v))}</span>`;
}

/* Structured body of a finished analysis, from the --json-out document
 * {report, triage, context, rca}. Long/expendable parts live in collapsed
 * <details>; the root-cause section is open by default. */
function rcaDocBody(doc) {
  const triage = doc.triage || {};
  const ctx = doc.context || {};
  const rca = doc.rca || {};
  const sec = (title, inner, open) =>
    `<details class="rca-sec"${open ? " open" : ""}><summary>${esc(title)}</summary>${inner}</details>`;
  const lbl = t => `<p style="color:#64748b;font-size:12px;margin:8px 0 2px">${esc(t)}</p>`;
  const list = items => (items && items.length)
    ? `<ul class="rca-list">${items.map(rcaRenderVal).join("")}</ul>`
    : `<p style="color:#475569;font-size:12.5px">(none)</p>`;
  const kv = pairs => {
    const rows = pairs.filter(([, v]) => v != null && v !== "" &&
                                         !(Array.isArray(v) && !v.length));
    return rows.length ? `<table class="rca-kv">${rows.map(([k, v]) =>
      `<tr><td>${esc(k)}</td><td>${rcaRenderVal(v)}</td></tr>`).join("")}</table>` : "";
  };
  let out = "";
  out += sec("Triage",
    kv([["subsystem", triage.subsystem], ["severity", triage.severity],
        ["crash type", triage.crash_type], ["reproducible", triage.reproducible],
        ["first bad version", triage.first_bad_version],
        ["crash signature", triage.crash_signature]]) +
    (triage.summary ? `<p class="rca-text">${esc(triage.summary)}</p>` : "") +
    lbl("stack frames") + list(triage.stack_frames) +
    lbl("skills applied") + list(triage.applicable_skills) +
    lbl("questions") + list(triage.questions) +
    lbl("search hints") + list(triage.search_hints),
    true);
  out += sec("Evidence" + (ctx._tool_calls && ctx._tool_calls.length
                             ? ` (${ctx._tool_calls.length} tool calls)` : ""),
    list(ctx.evidence) + lbl("suspect commits") + list(ctx.suspect_commits));
  out += sec("Root cause",
    `<p><span class="badge ${rca.confidence === "high" ? "ok" : (rca.confidence === "low" ? "bad" : "warn")}">confidence: ${esc(rca.confidence || "?")}</span></p>` +
    (rca.root_cause ? `<p class="rca-text">${esc(rca.root_cause)}</p>` : "") +
    lbl("failure chain") + list(rca.failure_chain) +
    kv([["code path", rca.code_path], ["regression", rca.is_regression],
        ["known issue", rca.known_issue]]) +
    lbl("culprit commits") + list(rca.culprit_commits),
    true);
  out += sec("Proposed fix",
    (rca.proposed_fix ? `<p class="rca-text">${esc(rca.proposed_fix)}</p>` : "") +
    (rca.proposed_patch_sketch
      ? `<details class="rca-sec"><summary>patch sketch</summary><pre class="rca-text">${esc(rca.proposed_patch_sketch)}</pre></details>`
      : "") +
    lbl("workarounds") + list(rca.workarounds) +
    lbl("missing info") + list(rca.missing_info));
  // rca.reply_draft exists in the tool's JSON but is deliberately not
  // rendered: a mailing-list reply draft is useless for CI-run analysis.
  return out;
}

function renderRcaModal() {
  if (!rcaModalStem) return;
  // Replace in place: re-renders (doc load, job-state change, poll tick)
  // rebuild the backdrop from scratch; without removing the previous one
  // it stays in the DOM as an orphaned full-screen overlay - closing the
  // top one then exposes it and the page is stuck until reload.
  if (rcaModalEl) rcaModalEl.remove();
  const j = rcaJobs.get(rcaModalStem) || null;
  const state = j ? j.state : "unknown";
  const stem = rcaModalStem.replace(/\.log$/i, "");
  const run = runs.find(r => r.fileName === rcaModalStem);
  const art = ext => `<a href="/rca/${encodeURIComponent(stem + "." + ext)}" target="_blank" rel="noopener" style="text-decoration:none">.${esc(ext)}</a>`;
  let body = "";
  if (state === "running") {
    const el = j.started ? Math.max(0, Math.round(Date.now() / 1000 - j.started)) : null;
    body = `<p>Analysis running${el != null ? ` for <b>${el}s</b>` : ""} - kernel_bug_rca.py works through triage &rarr; evidence &rarr; root cause against the kernel tree (a cold model load takes minutes).</p>
      <p>Live progress: ${art("llm.log")} &nbsp;&middot;&nbsp; extracted input: ${art("report.txt")}</p>
      <button class="btn secondary" id="rcaModalCancel">cancel</button>`;
  } else if (state === "failed" || state === "canceled") {
    body = `<p><span class="badge ${state === "failed" ? "bad" : "warn"}">${state}</span>${j && j.exit != null ? ` &nbsp;exit code ${j.exit}` : ""}</p>
      <p>The tool's progress log is where to look: ${art("llm.log")}${j && j.mdBytes ? ` &nbsp;&middot;&nbsp; partial report: ${art("md")}` : ""}</p>
      <button class="btn secondary" id="rcaModalRetry">run again</button>`;
  } else if (state === "done") {
    if (rcaModalErr) {
      body = `<p><span class="badge bad">could not load the analysis JSON: ${esc(rcaModalErr)}</span></p>
        <p>Raw artifacts: ${art("md")} &nbsp;&middot;&nbsp; ${art("json")} &nbsp;&middot;&nbsp; ${art("report.txt")} &nbsp;&middot;&nbsp; ${art("llm.log")}</p>`;
    } else if (!rcaModalDoc) {
      body = `<p>&#9203; loading analysis&hellip;</p>`;
    } else {
      body = rcaDocBody(rcaModalDoc) +
        `<p style="margin-top:12px;color:#64748b;font-size:12px">raw artifacts: ${art("md")} &nbsp;&middot;&nbsp; ${art("json")} &nbsp;&middot;&nbsp; ${art("report.txt")} &nbsp;&middot;&nbsp; ${art("llm.log")}</p>`;
    }
  } else {
    body = `<p>No RCA job record for this run.</p>`;
  }
  const badge = state === "done" ? `<span class="badge ok">done</span>`
    : state === "running" ? `<span class="badge mid">&#9203; running</span>`
    : state === "failed" ? `<span class="badge bad">failed${j && j.exit != null ? " (exit " + j.exit + ")" : ""}</span>`
    : state === "canceled" ? `<span class="badge warn">canceled</span>`
    : `<span class="badge warn">no job record</span>`;
  const sub = [badge];
  if (run && run.kernelCommit) sub.push(`<span class="mono">kernel ${esc(run.kernelCommit)}</span>`);
  if (run) sub.push(`<span>${esc(run.fstyp)}</span>`);
  rcaModalEl = document.createElement("div");
  rcaModalEl.className = "modal-backdrop";
  rcaModalEl.innerHTML = `
    <div class="modal wide" role="dialog" aria-label="RCA analysis">
      <div class="modal-head">
        <h3>RCA - ${esc(run ? run.id : stem)}</h3>
        <span class="modal-sub">${sub.join(" &nbsp;&middot;&nbsp; ")}</span>
        <button class="btn secondary" id="rcaModalClose">close</button>
      </div>
      <div class="modal-body">${body}</div>
    </div>`;
  // Click on the backdrop (but not inside the panel) closes the modal.
  rcaModalEl.addEventListener("click", ev => { if (ev.target === rcaModalEl) closeRcaModal(); });
  rcaModalEl.querySelector("#rcaModalClose").addEventListener("click", closeRcaModal);
  const cancelBtn = rcaModalEl.querySelector("#rcaModalCancel");
  if (cancelBtn) cancelBtn.addEventListener("click", () => rcaCancel(rcaModalStem));
  const retryBtn = rcaModalEl.querySelector("#rcaModalRetry");
  if (retryBtn) retryBtn.addEventListener("click", () => rcaStart(rcaModalStem));
  document.body.appendChild(rcaModalEl);
}

/* Fetch one log body and turn it into a run record. Self-checks against
 * ground truth, so a truncated or stale body can never silently stick:
 *  1. byte length received must equal the size the server reported in
 *     /api/logs (catches any mid-body transfer truncation);
 *  2. the log's own "Failed X of Y tests" line is ground truth for the
 *     headline counts - parseLog() reconciles to it, and the verdict
 *     below measures how much of the body survived;
 *  3. no summary line at all -> the run never finished (still running,
 *     aborted, crashed or hung). Not an error; mark it unfinished.
 * The verdict is shown in ?debug=1 mode and drives the table badges. */
function consumeBody(e, text) {
  const d = { name: e.name, expectedSize: e.size, status: "", received: null,
              parsed: null, summary: null, verdict: "" };
  debugLog.push(d);
  try {
    const run = parseLog(e.name, text);
    run.fileMtime = e.mtime;   // ms epoch, from /api/logs
    const bytes = new TextEncoder().encode(text).length;
    d.status = "200 OK"; d.received = bytes;
    d.parsed = `${run.totalRan} exec + ${run.notRunCount} not-run = ${run.totalRan + run.notRunCount}`;
    d.summary = run.summaryTotal != null
      ? `Failed ${run.summaryFailed} of ${run.summaryTotal}`
      : "(none - run never finished)";
    run.bodyLoaded = true;
    if (bytes !== e.size) {
      d.verdict = `TRUNCATED TRANSFER: received ${bytes} of ${e.size} bytes`;
      run.parseSuspect = true;
      // Same self-healing as before: don't record the file state, so the
      // sync() filter keeps re-fetching this file every poll until a fetch
      // matches the listing.
      refetchDirty.add(e.name);
      fileState.delete(e.name);
    } else if (run.summaryTotal == null) {
      d.verdict = "UNFINISHED RUN (no summary line): still running, aborted, crashed or hung";
      run.unfinished = true;
      refetchDirty.delete(e.name);
      fileState.set(e.name, `${e.size}:${e.mtime}`);
    } else {
      // The run finished and printed its own summary ("Failed N of M"):
      // that line is ground truth, and parseLog() already reconciled the
      // headline counts to it. Now measure how much of the log body
      // survived, so the loss is reported transparently instead of being
      // silently absorbed:
      //  - lostIds: Ran: entries whose test line console noise destroyed
      //    (identities recoverable from the Ran: line itself);
      //  - ranLost: names the Ran: line lost at capture time (unrecoverable
      //    from a single log - only the count is known).
      const body = run.body;
      const parsed = body.ran + body.notrun;
      const lostIds = run.ranList
        ? run.ranList.filter(id => !run.tests.has(id) && !run.notRunIds.has(id))
        : [];
      run.lostIds = lostIds;
      run.ranLost = run.ranList ? Math.max(0, run.summaryTotal - run.ranList.length) : 0;
      let verdict = `OK - headline counts reconciled to the log's own summary (Failed ${run.summaryFailed} of ${run.summaryTotal})`;
      if (body.failed !== run.summaryFailed)
        verdict += `; body matched failure patterns on ${body.failed} test(s) vs the summary's ${run.summaryFailed}`;
      if (lostIds.length)
        verdict += `; ${lostIds.length} test line(s) destroyed by console noise: ${lostIds.slice(0, 20).join(" ")}${lostIds.length > 20 ? ` ... (+${lostIds.length - 20} more)` : ""}`;
      if (run.ranLost)
        verdict += `; the Ran: list line itself lost ${run.ranLost} name(s) at capture time`;
      d.verdict = verdict;
      refetchDirty.delete(e.name);
      fileState.set(e.name, `${e.size}:${e.mtime}`);
    }
    dbg(d);
    return run;
  } catch (err) { d.status = "exception"; d.verdict = String(err); dbg(d); return null; }
}

/* Fetch /logs/<name> for one listing entry and consume it. Returns the
 * parsed run, or null on any failure. */
async function fetchBodyEntry(e) {
  try {
    const r = await fetch("/logs/" + encodeURIComponent(e.name));
    if (!r.ok) throw new Error("HTTP " + r.status);
    const text = await r.text();
    return consumeBody(e, text);
  } catch (err) {
    debugLog.push({ name: e.name, expectedSize: e.size, status: "exception",
                    received: null, parsed: null, summary: null, verdict: String(err) });
    dbg(debugLog[debugLog.length - 1]);
    return null;
  }
}

/* Lazy body load, deduplicated per file. Called when the user opens a
 * run's detail panel (or downloads its embedded asset); the resolved
 * record replaces the stub in `runs` and triggers a re-render. On failure
 * the record gets bodyError set, so the detail panel shows an error with
 * a retry button instead of retry-looping on every render. */
function loadBody(run) {
  const cur = runs.find(r => r.fileName === run.fileName) || run;
  if (cur.bodyLoaded) return Promise.resolve(cur);
  if (bodyInFlight.has(cur.fileName)) return bodyInFlight.get(cur.fileName);
  const e = { name: cur.fileName, size: cur.size, mtime: cur.fileMtime };
  const p = fetchBodyEntry(e).then(parsed => {
    if (parsed) {
      const i = runs.findIndex(r => r.fileName === parsed.fileName);
      if (i >= 0) runs[i] = parsed;
      render();
    } else {
      cur.bodyError = "fetch failed (see ?debug=1 for details)";
      render();
    }
    return parsed;
  }).finally(() => bodyInFlight.delete(cur.fileName));
  bodyInFlight.set(cur.fileName, p);
  return p;
}

/* Escape hatch for full-text search over failed-test output (and for
 * pre-parsing everything the old way): fetch every body not yet loaded,
 * a few at a time. Newest first: ids sort chronologically, so descending
 * puts the most recent runs (and any in-progress one) at the front of the
 * queue the 4 workers drain. */
async function loadAllBodies() {
  const queue = runs.filter(r => !r.bodyLoaded)
    .sort((a, b) => b.id.localeCompare(a.id));
  if (!queue.length) return;
  setConn(true, `loading ${queue.length} log bodies...`);
  const workers = Array.from({ length: 4 }, async () => {
    while (queue.length) await loadBody(queue.shift());
  });
  await Promise.all(workers);
  const loaded = runs.filter(r => r.bodyLoaded).length;
  setConn(true, `${runs.length} runs shown , ${loaded} bodies loaded , auto-refresh ${pollDelay() / 1000}s`);
  const allBtn = document.getElementById("loadAllBtn");
  if (allBtn) allBtn.classList.add("hidden");   // nothing left to fetch
}

async function sync() {
  let entries;
  try {
    const res = await fetch("/api/logs");
    if (!res.ok) throw new Error("API " + res.status);
    entries = await res.json();
  } catch (e) {
    setConn(false, "server unreachable");
    if (!runs.length) { dashEl.classList.add("hidden"); offEl.classList.remove("hidden"); }
    return;
  }
  const prevRevs = new Map(runs.map(r => [r.fileName, revOf(r)]));
  // 1) Reconcile the table against the server's headline summaries. This
  //    is the only work the initial page load does - no bodies involved.
  const byName = new Map(runs.map(r => [r.fileName, r]));
  for (const e of entries) {
    const r = byName.get(e.name);
    if (r) updateStub(r, e);
    else { const s = stubFromEntry(e); runs.push(s); byName.set(e.name, s); }
  }
  runs.sort((a, b) => (a.id < b.id ? -1 : 1));
  // 2) Bodies we already fetched and that changed on disk (a run still in
  //    progress appending results) are re-fetched. Bodies never fetched
  //    stay lazy - they load when their row is opened.
  const changed = entries.filter(e => {
    if (refetchDirty.has(e.name)) return true;   // last fetch didn't match: retry
    const sig = `${e.size}:${e.mtime}`;
    return fileState.has(e.name) && fileState.get(e.name) !== sig;
  });
  let fetched = 0;
  if (changed.length) {
    setConn(true, `loading ${changed.length} new/updated log${changed.length === 1 ? "" : "s"}...`);
    const parsed = (await Promise.all(changed.map(fetchBodyEntry))).filter(Boolean);
    const seen = new Map(runs.map(r => [r.fileName, r]));
    parsed.forEach(r => seen.set(r.fileName, r));
    runs = [...seen.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    fetched = parsed.length;
  }
  // 3) RCA job states (only when the page carries a token - a disabled
  //    page never calls the route). State changes re-render the table so
  //    the per-run buttons follow the jobs; an open modal refreshes via
  //    syncRcaJobs()/loadRcaModalDoc(). While a job runs, the 5s cadence
  //    below keeps its elapsed time fresh in the modal.
  let rcaChanged = false;
  if (RCA_ENABLED) {
    rcaChanged = await syncRcaJobs();
    if (rcaModalStem && rcaRunning()) renderRcaModal();
  }
  // Re-render only if some run's visible numbers actually moved;
  // in-progress runs re-fetch every poll, but unless a test finished,
  // expanded panels stay untouched.
  if (runs.some(r => prevRevs.get(r.fileName) !== revOf(r)) || rcaChanged) render();
  const unloaded = runs.filter(r => !r.bodyLoaded).length;
  setConn(true, `${runs.length} runs shown ,  ${entries.length} log file${entries.length === 1 ? "" : "s"} ,  ${unloaded} bod${unloaded === 1 ? "y" : "ies"} load on demand${fetched ? ` ,  ${fetched} re-fetched` : ""} ,  auto-refresh ${pollDelay() / 1000}s`);
  const allBtn = document.getElementById("loadAllBtn");
  if (allBtn) {
    allBtn.classList.toggle("hidden", !unloaded);
    allBtn.textContent = `load all ${unloaded} log bodies`;
    allBtn.title = "Fetch and parse every log body in the browser (needed for full-text search over failed-test output)";
  }
  // Live progress: while the newest run is still in progress, make sure its
  // body is loaded once - the changed-body re-fetch above then keeps it fresh
  // as the log grows, and pollDelay() runs at 5s instead of 30s. The body-
  // derived counts of an unfinished run are best effort until the run prints
  // its own "Failed N of M" summary line.
  if (newestRunning() && !newestRun().bodyLoaded) loadBody(newestRun());
}

function setConn(ok, msg) {
  connected = ok;
  connEl.classList.toggle("live", ok);
  connEl.innerHTML = `<span class="dot"></span>${esc(msg)}`;
}

document.getElementById("refreshBtn").addEventListener("click", sync);
document.getElementById("loadAllBtn").addEventListener("click", loadAllBodies);

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */
const fmt = n => n == null ? "&hellip;" : n.toLocaleString("en-US");
const pctCls = p => p >= 98 ? "ok" : (p >= 90 ? "mid" : "bad");

/* An unfinished run (no summary line) is presumed still running only while
 * its log file is younger than 3h; after that it was aborted, crashed or
 * hung, and gets a bug symbol instead of an hourglass. */
const UNFINISHED_GRACE_MS = 3 * 60 * 60 * 1000;
const unfinishedKind = run =>
  (run.fileMtime && Date.now() - run.fileMtime < UNFINISHED_GRACE_MS) ? "running" : "dead";
const unfinishedBadge = run => unfinishedKind(run) === "running"
  ? `<span class="badge mid" title="no summary line yet - log still changing, run probably in progress">&#9203;</span>`
  : `<span class="badge bad" title="no summary line and log untouched for over 3h - run was aborted, crashed or hung">&#128027;</span>`;

function render() {
  dashEl.classList.remove("hidden");
  offEl.classList.add("hidden");

  const totRan = runs.reduce((s, r) => s + (r.totalRan ?? 0), 0);
  const totFail = runs.reduce((s, r) => s + (r.failedCount ?? 0), 0);
  const overall = totRan ? ((totRan - totFail) / totRan) * 100 : 0;
  const uniqueFails = new Set(runs.flatMap(r => r.failedTests.map(t => t.id)));
  const totCrash = runs.reduce((s, r) => s + r.crashTests.length, 0);
  const totHard = runs.reduce((s, r) => s + r.crashTests.filter(t => t.crash === "crash").length, 0);
  // Crash detection needs the log body; unloaded bodies contribute nothing.
  const anyUnloaded = runs.some(r => !r.bodyLoaded);
  const crashHint = anyUnloaded
    ? ` <span style="font-size:12px;color:#94a3b8" title="crash detection needs the log body; unloaded bodies contribute nothing yet">+?</span>`
    : "";

  document.getElementById("cards").innerHTML = `
    <div class="card"><div class="label">Runs loaded</div><div class="value mid">${runs.length}</div></div>
    <div class="card"><div class="label">Overall pass rate</div><div class="value ${pctCls(overall)}">${overall.toFixed(1)}%</div></div>
    <div class="card clickable" id="uniqFailCard" title="Click for a histogram: which tests fail, and in how many runs (current filter)"><div class="label">Unique failing tests</div><div class="value ${uniqueFails.size ? "bad" : "ok"}">${uniqueFails.size}</div></div>
    <div class="card"><div class="label">Kernel splats / crashes</div><div class="value ${totHard ? "bad" : ""}" style="${totCrash && !totHard ? "color:#fbbf24" : (totCrash ? "" : "color:#4ade80")}">${totCrash}${totHard ? ` <span style="font-size:14px;color:#f87171">(${totHard} hard)</span>` : ""}${crashHint}</div></div>`;
  document.getElementById("uniqFailCard").addEventListener("click", openFailFreqModal);

  drawTrend(filteredRuns());
  renderRuns();
}

function filteredRuns() {
  const q = document.getElementById("search").value.trim().toLowerCase();
  const st = document.getElementById("statusFilter").value;
  let out = runs.filter(r => {
    if (st === "clean" && r.failedCount > 0) return false;
    if (st === "failed" && r.failedCount === 0) return false;
    if (q) {
      const hay = `${r.id} ${r.fstyp} ${r.sections.join(" ")} ${r.fileName} ${r.kernelCommit || ""}`.toLowerCase();
      const inFail = r.failedTests.some(t =>
        `${t.id} ${t.output.join("\n")}`.toLowerCase().includes(q));
      if (!hay.includes(q) && !inFail) return false;
    }
    return true;
  });
  const sort = document.getElementById("sortSel").value;
  const rate = r => r.passRate == null ? Infinity : r.passRate;   // unknown last
  const cmp = {
    "date-desc": (a, b) => b.id.localeCompare(a.id),
    "date-asc": (a, b) => a.id.localeCompare(b.id),
    "fail-desc": (a, b) => b.failedCount - a.failedCount,
    "rate-asc": (a, b) => rate(a) - rate(b),
  }[sort];
  return out.sort(cmp);
}

function drawTrend(list) {
  const svg = document.getElementById("trendsvg");
  const chron = [...list].sort((a, b) => a.id.localeCompare(b.id)).filter(r => r.totalRan > 0);
  if (chron.length < 2) { svg.innerHTML = `<text x="500" y="80" fill="#475569" font-size="14" text-anchor="middle">Not enough runs to plot a trend</text>`; return; }
  const W = 1000, H = 160, pad = 6;
  const x = i => pad + (i / (chron.length - 1)) * (W - 2 * pad);
  const y = p => H - pad - (p / 100) * (H - 2 * pad);
  let points = chron.map((r, i) => `${x(i).toFixed(1)},${y(r.passRate).toFixed(1)}`);
  let grid = "";
  for (const g of [0, 25, 50, 75, 100]) {
    grid += `<line x1="${pad}" y1="${y(g)}" x2="${W - pad}" y2="${y(g)}" stroke="#1e293b" stroke-width="1"/>
      <text x="${pad + 2}" y="${y(g) - 3}" fill="#475569" font-size="9">${g}%</text>`;
  }
  let labels = chron.map((r, i) =>
    `<text x="${x(i)}" y="${H - 1}" fill="#475569" font-size="8.5" text-anchor="middle" transform="rotate(90 ${x(i)} ${H - 1})">${r.id}</text>`).join("");
  svg.innerHTML = `${grid}
    <polyline points="${points.join(" ")}" fill="none" stroke="#38bdf8" stroke-width="2.5" stroke-linejoin="round"/>
    ${chron.map((r, i) => `<circle cx="${x(i)}" cy="${y(r.passRate)}" r="3.5" fill="${r.failedCount ? "#f87171" : "#4ade80"}" stroke="#0b1220" stroke-width="1.5"><title>${r.id} - ${r.passRate.toFixed(1)}% (${r.failedCount} failed)</title></circle>`).join("")}
    ${labels}`;
}

function renderRuns() {
  const list = filteredRuns();
  const body = document.getElementById("runsBody");
  if (!list.length) {
    body.innerHTML = `<tr><td colspan="8" class="empty">No runs match the current filters.</td></tr>`;
    return;
  }
  const unk = `<span style="color:#64748b" title="unknown until this log's body is loaded (open the row, or use 'load all bodies')">&hellip;</span>`;
  body.innerHTML = list.map(r => {
    const known = r.totalRan != null;
    const total = known ? r.totalRan + r.notRunCount : 0;
    const pp = total ? (r.passedCount / total) * 100 : 0;
    const fp = total ? (r.failedCount / total) * 100 : 0;
    const np = total ? (r.notRunCount / total) * 100 : 0;
    const bar = !known ? unk : `<div class="bar" title="${r.passedCount} passed, ${r.failedCount} failed, ${r.notRunCount} not run">
      <div class="p" style="width:${pp}%"></div><div class="f" style="width:${fp}%"></div><div class="n" style="width:${np}%"></div></div>`;
    return `<tr class="runrow" data-run="${encodeURIComponent(r.fileName)}">
      <td class="datecell">${r.id}${r.parseSuspect ? ` <span class="badge warn" title="parsed counts don't match the log's own summary line - re-fetching every poll">&#9888;</span>` : ""}${r.unfinished ? unfinishedBadge(r) : ""}${(r.assetB64 || r.assetBytes != null) ? ` <a href="#" class="asset-dl" title="download results.tgz (${fmt(r.assetBytes ?? 0)} bytes) embedded in this log - decoded in your browser" style="text-decoration:none">&#128206;</a>` : (r.sidecarBytes != null ? ` <a href="/logs/${encodeURIComponent(r.fileName.replace(/\.log$/i, ""))}.tgz" download class="asset-dl" title="download results.tgz (${fmt(r.sidecarBytes)} bytes) - out-of-band sidecar file" style="text-decoration:none">&#128206;</a>` : "")}${rcaCellHtml(r)}</td>
      <td class="mono">${esc(r.fstyp)}</td>
      <td>${bar}</td>
      <td>${known ? fmt(r.totalRan) : unk}</td>
      <td>${!known ? unk : (r.failedCount ? `<span class="badge bad">${r.failedCount}</span>` : `<span class="badge ok">0</span>`)}</td>
      <td>${!known ? unk : (r.notRunCount || "-")}</td>
      <td>${!r.bodyLoaded ? unk : (r.crashTests.length ? `<span class="badge ${r.crashTests.some(t => t.crash === "crash") ? "bad" : "warn"}">${r.crashTests.length}</span>` : "-")}</td>
      <td class="pct ${r.passRate == null ? "" : pctCls(r.passRate)}">${r.passRate == null ? unk : r.passRate.toFixed(1) + "%"}</td>
    </tr>`;
  }).join("");

  document.getElementById("summaryline").textContent =
    `Showing ${list.length} of ${runs.length} runs ,  click a row for details and failed-test output`;

  body.querySelectorAll(".runrow").forEach(tr => {
    tr.addEventListener("click", () =>
      toggleDetail(tr, runs.find(r => r.fileName === decodeURIComponent(tr.dataset.run))));
    // Wire the paperclip download (it lives in this run row, so attach here,
    // not in the detail row). stopPropagation so the row toggle doesn't fire.
    // The row shows a paperclip as soon as the server listing says the log
    // embeds an asset; if the body isn't fetched yet, clicking it lazy-loads
    // the body first and then downloads.
    const clip = tr.querySelector(".asset-dl");
    const clipRun = runs.find(r => r.fileName === decodeURIComponent(tr.dataset.run));
    if (clip && clipRun && (clipRun.assetB64 || clipRun.assetBytes != null)) {
      clip.addEventListener("click", async ev => {
        ev.preventDefault();
        ev.stopPropagation();
        let run = clipRun;
        if (!run.assetB64) {
          const loaded = await loadBody(run);
          if (!loaded || !loaded.assetB64) {
            alert("could not load this log's body, so its embedded results.tgz is unavailable");
            return;
          }
          run = loaded;
        }
        try {
          const bin = atob(run.assetB64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const url = URL.createObjectURL(new Blob([bytes], { type: "application/gzip" }));
          // Re-clicking the same anchor whose href we just mutated mid-event
          // is unreliable (Safari/Firefox often ignore it). Use a fresh,
          // detached anchor for the actual download instead.
          const a = document.createElement("a");
          a.href = url;
          a.download = run.fileName.replace(/\.log$/i, "") + ".results.tgz";
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60000);
        } catch (e) {
          clip.title = "failed to decode: " + e;
          alert("results.tgz decode failed: " + e);
        }
      });
    } else if (clip && clipRun && clipRun.sidecarBytes != null) {
      // Sidecar-only run (new format): the anchor navigates to the server
      // route, which sends Content-Disposition: attachment - the browser
      // downloads it directly. Just keep the row's detail panel from
      // toggling on the same click.
      clip.addEventListener("click", ev => ev.stopPropagation());
    }
    // RCA control (only rendered when the page carries a token). Its face
    // follows the job state: no job -> start one; any job state -> open
    // the modal (which carries cancel/retry). stopPropagation so the row
    // toggle doesn't fire.
    tr.querySelectorAll(".rca-btn").forEach(btn => {
      btn.addEventListener("click", async ev => {
        ev.preventDefault();
        ev.stopPropagation();
        if (btn.disabled) return;
        const fileName = decodeURIComponent(tr.dataset.run);
        if (rcaJobs.get(fileName)) openRcaModal(fileName);
        else rcaStart(fileName);
      });
    });
  });

  // Restore the detail panel the user had open (state-surviving refresh).
  if (openRunKey) {
    const tr = body.querySelector(`.runrow[data-run="${encodeURIComponent(openRunKey)}"]`);
    if (tr) toggleDetail(tr, runs.find(r => r.fileName === openRunKey), true);
  }
}

/* kernel-console lines of a test block = its dmesg output */
function dmesgOf(t) {
  const kern = t.output.filter(l => /^\s*\[\s*\d+\.\d+\]/.test(l));
  return kern.length ? kern : t.output;
}

function colorizeOutput(lines) {
  return lines.map(l => {
    if (/^\s*(HINT:|You _MAY_)/.test(l)) return `<span class="hint">${esc(l)}</span>`;
    if (/WARNING:|DEADLOCK|possible circular locking|Call Trace:|RIP:/.test(l)) return `<span class="warnline">${esc(l)}</span>`;
    if (/^\s*\[\s*\d+\.\d+\]/.test(l)) return `<span class="kern">${esc(l)}</span>`;
    if (/^\s*-{3}\s/.test(l) || l.startsWith("--- ")) return `<span class="hdr">${esc(l)}</span>`;
    if (/^\s*\+/.test(l)) return `<span class="add">${esc(l)}</span>`;
    if (/^\s*-/.test(l)) return `<span class="del">${esc(l)}</span>`;
    if (/^\s*@@/.test(l)) return `<span class="hdr">${esc(l)}</span>`;
    return esc(l);
  }).join("\n");
}

function toggleDetail(tr, run, forceOpen) {
  const existing = tr.nextElementSibling;
  if (existing && existing.classList.contains("detail") && !forceOpen) {
    existing.remove();
    openRunKey = null;             // user closed it
    return;
  }
  document.querySelectorAll(".detail").forEach(d => d.remove());
  openRunKey = run.fileName;
  if (!run.bodyLoaded) {
    // Lazy loading: the body is fetched now; when it arrives, loadBody()
    // re-renders and the restore path in renderRuns() opens the real
    // detail panel.
    const row = document.createElement("tr");
    row.className = "detail";
    if (run.bodyError) {
      row.innerHTML = `<td colspan="8"><div class="detail-inner">
        <span class="badge bad">&#9888; could not load this log's body: ${esc(run.bodyError)}</span>
        <button class="btn secondary" id="retryBodyBtn">retry</button></div></td>`;
      tr.after(row);
      row.querySelector("#retryBodyBtn").addEventListener("click", ev => {
        ev.stopPropagation();
        const cur = runs.find(r => r.fileName === run.fileName);
        if (cur) cur.bodyError = null;
        loadBody(cur || run);
      });
    } else {
      row.innerHTML = `<td colspan="8"><div class="detail-inner">
        <span class="badge mid">&#9203; fetching log body&hellip;</span>
        <span style="color:#94a3b8"> - the test list and failed-test output are loaded on demand (the results asset is embedded in the log or served as a sidecar file)</span></div></td>`;
      tr.after(row);
      loadBody(run);
    }
    return;
  }
  const fails = run.failedTests;
  const row = document.createElement("tr");
  row.className = "detail";
  row.innerHTML = `<td colspan="8"><div class="detail-inner">
    <div class="meta">
      <b>File:</b> ${esc(run.fileName)} &nbsp; <b>FSTYP:</b> ${esc(run.fstyp)} &nbsp;
      ${run.platform ? `<b>Platform:</b> ${esc(run.platform)} &nbsp;` : ""}
      ${run.kernel ? `<b>Kernel:</b> ${esc(run.kernel)}` : ""}${run.kernelCommit ? ` &nbsp; <b>Kernel commit:</b> <code>${esc(run.kernelCommit)}</code>` : ""}<br>
      ${run.mkfs ? `<b>MKFS_OPTIONS:</b> ${esc(run.mkfs)}<br>` : ""}
      ${run.mountOpts ? `<b>MOUNT_OPTIONS:</b> ${esc(run.mountOpts)}<br>` : ""}
      <b>Executed:</b> ${fmt(run.totalRan)} (${run.passedCount} passed, ${run.failedCount} failed) &nbsp;
      <b>Not run:</b> ${run.notRunCount}
      ${run.summaryTotal != null ? `<br><b>Summary line:</b> Failed ${run.summaryFailed} of ${run.summaryTotal} tests` : `<br><span class="badge mid" style="padding:2px 8px">&#9203; Unfinished run: log has no summary line - ${unfinishedKind(run) === "running" ? "the run is probably still in progress" : "the log has been untouched for over 3h, so the run was aborted, crashed or hung"}. Counts below are what was parsed so far.</span>`}
      ${run.parseSuspect ? `<br><span class="badge bad" style="padding:2px 8px">&#9888; Parsed totals (executed ${fmt(run.totalRan)} + not run ${run.notRunCount} = ${fmt(run.totalRan + run.notRunCount)}) don't match the log's own summary of ${fmt(run.summaryTotal)} tests - the fetched copy was truncated or stale; the dashboard will re-fetch this file on every poll until the numbers agree.</span>` : ""}
      ${run.lostIds && run.lostIds.length ? `<br><span class="badge mid" style="padding:2px 8px">Missing from this log (console noise destroyed their lines): ${run.lostIds.map(esc).join(", ")}</span>` : ""}
    </div>
    <h4>Failed tests (${fails.length}) - click to expand output</h4>
    ${fails.length
      ? `<div class="failgrid">
        ${fails.map(t => {
          const k = `${run.fileName}|fail:${t.id}`;
          return `<details class="failbox" data-key="${esc(k)}"${openBoxes.has(k) ? " open" : ""}>
            <summary><span>${esc(t.id)}${t.reason ? " - " + esc(t.reason) : ""}</span><span class="time">${t.time != null ? t.time + "s" : ""}</span></summary>
            <pre>${t.output.length ? colorizeOutput(t.output) : "(no output captured in the log)"}</pre>
          </details>`;}).join("")}
        </div>`
      : `<ul class="notrun-list"><li style='background:rgba(34,197,94,.12);border-color:rgba(34,197,94,.35);color:#4ade80'>none - all executed tests passed </li></ul>`}
    <h4>Kernel messages / crash indicators (${run.crashTests.length})</h4>
    ${run.crashTests.length
      ? run.crashTests.map(t => {
        const k = `${run.fileName}|crash:${t.id}`;
        return `<details class="failbox ${t.crash === "crash" ? "" : "warnbox"}" data-key="${esc(k)}"${openBoxes.has(k) ? " open" : ""}>
          <summary><span>${esc(t.id)} - ${t.crash === "crash" ? "kernel crash / BUG" : "kernel warning / splat"}${t.status === "fail" ? " (test failed)" : ""}</span><span class="time">${t.time != null ? t.time + "s" : ""}</span></summary>
          <pre>${colorizeOutput(dmesgOf(t))}</pre>
        </details>`;}).join("")
      : `<ul class="notrun-list"><li>no kernel splats or crashes detected in this run</li></ul>`}
    <h4>All tests (${run.order.length}${run.lostIds && run.lostIds.length ? ", " + run.lostIds.length + " lost" : ""})</h4>
    <details class="alltests" data-key="${esc(run.fileName)}|alltests"${openBoxes.has(`${run.fileName}|alltests`) ? " open" : ""}>
      <summary style="cursor:pointer;color:#94a3b8">show/hide full test table</summary>
      <table class="testtable" style="width:100%;border-collapse:collapse;font-size:12px;margin-top:6px">
        <thead><tr style="text-align:left;color:#64748b">
          <th style="padding:2px 8px">Test</th><th style="padding:2px 8px">Status</th><th style="padding:2px 8px">Time</th><th style="padding:2px 8px">Reason</th>
        </tr></thead>
        <tbody>
        ${run.order.map(t => {
          const cls = t.status === "pass" ? "t-pass" : (t.status === "fail" ? "t-fail" : "t-skip");
          const label = t.status === "pass" ? "pass" : (t.status === "fail" ? "FAIL" : "skip");
          return `<tr class="${cls}"><td class="mono" style="padding:1px 8px">${esc(t.id)}</td><td style="padding:1px 8px">${label}</td><td style="padding:1px 8px">${t.time != null ? t.time + "s" : "-"}</td><td style="padding:1px 8px;color:#94a3b8">${esc(t.reason || "")}</td></tr>`;
        }).join("")}
        ${(run.lostIds || []).map(id => `<tr class="t-lost"><td class="mono" style="padding:1px 8px">${esc(id)}</td><td style="padding:1px 8px">lost</td><td style="padding:1px 8px">-</td><td style="padding:1px 8px;color:#94a3b8">line destroyed by console noise</td></tr>`).join("")}
        </tbody>
      </table>
    </details>
    <h4>Groups covered (${run.groups.length})</h4>
    <ul class="notrun-list">${run.groups.map(g => `<li>${esc(g)}</li>`).join("")}</ul>
  </div></td>`;
  tr.after(row);

  // Track open/close of the inner detail boxes so the next re-render
  // can restore them exactly as the user left them.
  row.querySelectorAll("details[data-key]").forEach(d =>
    d.addEventListener("toggle", () => {
      if (d.open) openBoxes.add(d.dataset.key);
      else openBoxes.delete(d.dataset.key);
    }));
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

["search", "statusFilter", "sortSel"].forEach(id =>
  document.getElementById(id).addEventListener("input", () => { drawTrend(filteredRuns()); renderRuns(); }));

/* ------------------------------------------------------------------ *
 * Failing-test frequency histogram (modal overlay)
 *
 * Opened by clicking the "Unique failing tests" card. Counts, per test
 * id, how many of the currently filtered runs failed it, so the persistent
 * failures stand out at the top. The failing-test ids come from the
 * /api/logs entries (finished runs) and parsed bodies (loaded runs), so no
 * body fetching is needed to populate it. Dependency-free horizontal bars;
 * the content is built once per open - live-refreshing it under the user's
 * scroll position would be worse than a stable view (close and reopen).
 * ------------------------------------------------------------------ */
let failModalEl = null;

function closeFailModal() {
  if (!failModalEl) return;
  failModalEl.remove();
  failModalEl = null;
}

function openFailFreqModal() {
  closeFailModal();
  const list = filteredRuns();
  const freq = new Map();
  for (const r of list)
    for (const t of r.failedTests)
      freq.set(t.id, (freq.get(t.id) || 0) + 1);
  const entries = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const max = entries.length ? entries[0][1] : 0;
  const rows = entries.length
    ? entries.map(([id, n]) => `
        <div class="histrow" title="${esc(id)} failed in ${n} of the ${list.length} filtered run(s)">
          <span class="histid">${esc(id)}</span>
          <div class="histbar"><div class="histfill" style="width:${(n / max * 100).toFixed(1)}%"></div></div>
          <span class="histcount">${n}</span>
        </div>`).join("")
    : `<div class="empty">no failing tests in the current filter</div>`;
  failModalEl = document.createElement("div");
  failModalEl.className = "modal-backdrop";
  failModalEl.innerHTML = `
    <div class="modal" role="dialog" aria-label="Failing tests by frequency">
      <div class="modal-head">
        <h3>Failing tests by frequency</h3>
        <span class="modal-sub">${entries.length} unique failing test(s) across the ${list.length} run(s) matching the current filter</span>
        <button class="btn secondary" id="failModalClose">close</button>
      </div>
      <div class="modal-body">${rows}</div>
    </div>`;
  // Click on the backdrop (but not inside the panel) closes the modal.
  failModalEl.addEventListener("click", ev => { if (ev.target === failModalEl) closeFailModal(); });
  failModalEl.querySelector("#failModalClose").addEventListener("click", closeFailModal);
  document.body.appendChild(failModalEl);
}

document.addEventListener("keydown", ev => { if (ev.key === "Escape") { closeFailModal(); closeRcaModal(); } });

/* ------------------------------------------------------------------ *
 * Adaptive polling
 *
 * 5s while the newest run is still in progress (unfinished log, touched
 * recently - the same condition as the hourglass badge), 30s otherwise.
 * A self-rescheduling setTimeout instead of setInterval so the delay is
 * re-evaluated after every sync: a run finishing, or a new run starting,
 * flips the cadence on the next tick. While running fast, sync() also
 * keeps the newest run's body loaded so its counts stream live.
 * ------------------------------------------------------------------ */
const newestRun = () => runs.length ? runs[runs.length - 1] : null;
const newestRunning = () => {
  const nr = newestRun();
  return !!(nr && nr.unfinished && unfinishedKind(nr) === "running");
};
function pollDelay() { return (newestRunning() || rcaRunning()) ? 5000 : 30000; }
let pollTimer = null;
function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    try { await sync(); } catch (e) { /* keep polling, like the old setInterval */ }
    schedulePoll();
  }, pollDelay());
}

sync().catch(() => {}).then(schedulePoll);