/**
 * Delivery Quiz backend: stores answers in this Google Sheet.
 *
 * Setup (see README.md for the full steps):
 *  1. Open the Sheet > Extensions > Apps Script, paste this file in as Code.gs.
 *  2. Project Settings > Script properties > add ADMIN_PASSWORD.
 *  3. Deploy > New deployment > Web app: Execute as "Me", Who has access "Anyone".
 *
 * The admin password lives only in Script properties, never in the website code.
 */

// The list of phases lives in config.js on the website. This script accepts any list
// of up to MAX_PHASES distinct phase names, so adding or removing a phase there needs
// no change or redeploy here.
const MAX_PHASES = 30;

const SHEET_NAME = "Submissions";
const HEADER = ["Submitted at", "Team", "Total days", "Browser ID", "Answer (JSON)"]
  .concat(Array.from({ length: MAX_PHASES }, (_, i) => "Step " + (i + 1)));

function doGet() {
  return statusCached_();
}

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); }
  catch (err) { return json({ ok: false, error: "bad_request" }); }

  switch (req.action) {
    case "status": return statusCached_();
    case "submit": return submit_(req);
  }

  const auth = checkPassword_(req.password);
  if (auth) return json({ ok: false, error: auth });
  // Anything the host changes must reach phones on their next check, not after the cache expires.
  if (req.action !== "results") bustStatus_();

  switch (req.action) {
    case "results": return results_();
    case "saveKey": {
      if (req.labels !== undefined && !saveLabels_(req.labels)) return json({ ok: false, error: "bad_request" });
      return saveKey_(req.key);
    }
    case "newRound": {
      // One click runs a whole round: clear the board, open submissions and start the countdown.
      // When the countdown ends, phones send their answers and submissions close by themselves
      // CLOSE_GRACE_MS later, so everyone sees the results without any further clicks.
      const now = Date.now();
      const m = Math.round(Number(req.minutes));
      const minutes = m >= 1 && m <= 60 ? m : 5;
      props_().setProperties({ RESET_AT: String(now), OPEN: "true", TIMER_END: String(now + minutes * 60000) });
      return json({ ok: true, timerEnd: now + minutes * 60000, now: Date.now() });
    }
    case "clearBoard": {
      // Between rounds: hide earlier answers from the board and reset phones, without starting
      // a timer. Nothing is deleted: every answer stays in the Submissions tab.
      if (isOpen_() && timerEnd_() && Date.now() <= timerEnd_() + CLOSE_GRACE_MS) return json({ ok: false, error: "round_running" });
      props_().setProperties({ RESET_AT: String(Date.now()), OPEN: "true" });
      props_().deleteProperty("TIMER_END");
      return json({ ok: true, now: Date.now() });
    }
    case "endRound": {
      // End early: the countdown jumps to 10 seconds, so every phone hears about it before zero
      // and sends its answer; then submissions close as usual.
      const now = Date.now(), cur = timerEnd_();
      const end = cur && cur < now + 10000 ? cur : now + 10000;
      props_().setProperty("TIMER_END", String(end));
      return json({ ok: true, timerEnd: end, now: Date.now() });
    }
    case "setOpen":
      props_().setProperty("OPEN", req.open ? "true" : "false");
      return json({ ok: true, open: !!req.open });
    default:
      return json({ ok: false, error: "bad_request" });
  }
}

/* ---------- Participant ---------- */

function submit_(req) {
  if (!isOpen_()) return json({ ok: false, error: "closed" });

  const team = String(req.team || "").trim().slice(0, 60);
  const clientId = String(req.clientId || "").slice(0, 64);
  const steps = req.steps;
  if (!team || !Array.isArray(steps) || steps.length < 1 || steps.length > MAX_PHASES) {
    return json({ ok: false, error: "bad_request" });
  }
  const seen = {};
  for (const s of steps) {
    if (!s || !validPhase_(s.phase) || seen[s.phase]) return json({ ok: false, error: "bad_request" });
    if (!Number.isInteger(s.days) || s.days < 0 || s.days > 999) return json({ ok: false, error: "bad_request" });
    seen[s.phase] = true;
  }
  const clean = steps.map(s => ({ phase: s.phase, days: s.days }));
  const total = clean.reduce((sum, s) => sum + s.days, 0);

  // Save to Script properties: one fast, independent write per answer, so 80 phones sending at
  // the same moment don't queue for the Sheet. flush_() copies them into the Sheet in batches.
  const entry = { submittedAt: Date.now(), team: team, total: total, clientId: clientId, steps: clean };
  props_().setProperty(BUF + entry.submittedAt + "_" + Math.random().toString(36).slice(2, 8), JSON.stringify(entry));
  return json({ ok: true });
}

/* ---------- Admin ---------- */

// Answers submitted since the current round started: those already in the Sheet plus those
// still waiting in Script properties (counted once if a copy is in both).
function roundSubmissions_() {
  flush_();
  const resetAt = Number(props_().getProperty("RESET_AT") || 0);
  const values = sheet_().getDataRange().getValues();
  const submissions = [];
  const seen = {};
  buffered_().forEach(x => {
    const s = x.entry;
    if (s.submittedAt <= resetAt) return;
    seen[s.submittedAt + "|" + s.clientId] = true;
    submissions.push({ submittedAt: s.submittedAt, team: s.team, total: s.total, clientId: s.clientId, steps: s.steps });
  });
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const at = row[0] instanceof Date ? row[0].getTime() : Number(new Date(row[0]));
    if (!at || at <= resetAt) continue;
    let steps = [];
    try { steps = JSON.parse(row[4]); } catch (err) { continue; }
    if (seen[at + "|" + String(row[3])]) continue;
    submissions.push({ submittedAt: at, team: String(row[1]), total: Number(row[2]), clientId: String(row[3]), steps: steps });
  }
  return submissions.sort((a, b) => a.submittedAt - b.submittedAt);
}

function results_() {
  const resetAt = Number(props_().getProperty("RESET_AT") || 0);
  const submissions = roundSubmissions_();
  const keyRaw = props_().getProperty("KEY");
  return json({
    ok: true,
    open: isOpen_(),
    resetAt: resetAt,
    key: keyRaw ? JSON.parse(keyRaw) : null,
    labels: labels_(),
    timerEnd: timerEnd_(),
    now: Date.now(),
    submissions: submissions
  });
}

function saveKey_(key) {
  if (!key || !Array.isArray(key.order) || key.order.length < 1 || key.order.length > MAX_PHASES) return json({ ok: false, error: "bad_request" });
  const seen = {};
  for (const p of key.order) {
    if (!validPhase_(p) || seen[p]) return json({ ok: false, error: "bad_request" });
    seen[p] = true;
  }
  const days = {};
  for (const p of key.order) {
    const d = key.days ? key.days[p] : null;
    // null (or missing) means "TBD": the step counts for order but not for days.
    if (d === null || d === undefined) { days[p] = null; continue; }
    if (!Number.isInteger(d) || d < 0 || d > 999) return json({ ok: false, error: "bad_request" });
    days[p] = d;
  }
  // Optional "any order" blocks: lists of phases that can be arranged freely among themselves.
  const groups = [];
  const grouped = {};
  if (key.groups !== undefined) {
    if (!Array.isArray(key.groups) || key.groups.length > 10) return json({ ok: false, error: "bad_request" });
    for (const g of key.groups) {
      if (!Array.isArray(g) || g.length < 2) return json({ ok: false, error: "bad_request" });
      for (const p of g) {
        if (!seen[p] || grouped[p]) return json({ ok: false, error: "bad_request" });
        grouped[p] = true;
      }
      groups.push(g.slice());
    }
  }
  const w = Math.max(0, Math.min(100, Number(key.orderWeight)));
  props_().setProperty("KEY", JSON.stringify({ order: key.order, days: days, groups: groups, orderWeight: isNaN(w) ? 50 : w, updatedAt: Date.now() }));
  return json({ ok: true });
}

/* ---------- Step names (set on the admin page, shown to everyone) ---------- */

function labels_() {
  const raw = props_().getProperty("LABELS");
  try { return raw ? JSON.parse(raw) : {}; } catch (err) { return {}; }
}

function saveLabels_(labels) {
  if (!labels || typeof labels !== "object" || Array.isArray(labels)) return false;
  const clean = {};
  const keys = Object.keys(labels);
  if (keys.length > MAX_PHASES) return false;
  for (const p of keys) {
    const v = labels[p];
    if (!validPhase_(p) || typeof v !== "string") return false;
    const t = v.trim().replace(/\s+/g, " ");
    if (t.length > 120) return false;
    if (t) clean[p] = t;
  }
  props_().setProperty("LABELS", JSON.stringify(clean));
  return true;
}

/* ---------- Helpers ---------- */

function validPhase_(p) {
  return typeof p === "string" && p.trim().length > 0 && p.length <= 100;
}

function checkPassword_(given) {
  const real = props_().getProperty("ADMIN_PASSWORD");
  if (!real) return "no_password";

  // Slow down guessing: after 20 wrong tries in 10 minutes, refuse for a while.
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get("pw_fails") || 0);
  if (fails >= 20) { Utilities.sleep(1000); return "unauthorized"; }

  if (typeof given === "string" && given === real) return null;
  cache.put("pw_fails", String(fails + 1), 600);
  Utilities.sleep(800);
  return "unauthorized";
}

// What every participant's phone checks: is the quiz open, and which round is running.
// Once submissions are closed, it also carries the answer key so phones can show results.
function status_() {
  const open = isOpen_();
  // timerEnd: when the host's countdown ends (0 = no timer). now: the server clock, so phones
  // with a wrong clock still show the right time left.
  const out = { ok: true, open: open, round: Number(props_().getProperty("RESET_AT") || 0), labels: labels_(), timerEnd: timerEnd_(), now: Date.now() };
  if (!open) {
    const keyRaw = props_().getProperty("KEY");
    if (keyRaw) {
      out.key = JSON.parse(keyRaw);
      // Anonymous answers (team + steps) so phones can build the team leaderboard.
      out.submissions = roundSubmissions_().map(s => ({ submittedAt: s.submittedAt, team: s.team, clientId: s.clientId, steps: s.steps }));
    }
  }
  return out;
}

/* ---------- Answer buffer and phone-status cache ---------- */

const BUF = "S_";
const STATUS_TTL_S = 3;

function buffered_() {
  const all = props_().getProperties();
  return Object.keys(all).filter(k => k.indexOf(BUF) === 0).map(k => {
    try { return { key: k, entry: JSON.parse(all[k]) }; } catch (err) { return null; }
  }).filter(Boolean);
}

// Copy buffered answers into the Sheet in one write, then remove them from the buffer.
// Skips if another flush is running: the answers are still read from the buffer meanwhile.
function flush_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) return;
  try {
    const items = buffered_().sort((a, b) => a.entry.submittedAt - b.entry.submittedAt);
    if (!items.length) return;
    const width = HEADER.length;
    const rows = items.map(x => {
      const e = x.entry;
      const row = [new Date(e.submittedAt), e.team, e.total, e.clientId, JSON.stringify(e.steps)]
        .concat(e.steps.map(s => s.phase + " (" + s.days + "d)"));
      while (row.length < width) row.push("");
      return row.slice(0, width);
    });
    const sh = sheet_();
    sh.getRange(sh.getLastRow() + 1, 1, rows.length, width).setValues(rows);
    SpreadsheetApp.flush();
    items.forEach(x => props_().deleteProperty(x.key));
  } finally {
    lock.releaseLock();
  }
}

// Phones check in every few seconds. Answer them from a copy that lives a few seconds, so 80
// phones cause one Sheet read every few seconds instead of twenty a second. The server time is
// added fresh to each reply, so countdowns stay exact.
function statusCached_() {
  const cache = CacheService.getScriptCache();
  let body = cache.get("status");
  if (!body) {
    const s = status_();
    delete s.now;
    body = JSON.stringify(s);
    if (body.length < 90000) cache.put("status", body, STATUS_TTL_S);
  }
  return ContentService.createTextOutput(body.replace(/}$/, ',"now":' + Date.now() + '}'))
    .setMimeType(ContentService.MimeType.JSON);
}

function bustStatus_() {
  CacheService.getScriptCache().remove("status");
}

function timerEnd_() {
  return Number(props_().getProperty("TIMER_END") || 0);
}

// Time after the countdown ends for the last automatic answers to arrive.
const CLOSE_GRACE_MS = 20000;

function isOpen_() {
  if (props_().getProperty("OPEN") === "false") return false;
  const end = timerEnd_();
  return !(end && Date.now() > end + CLOSE_GRACE_MS);
}

function props_() {
  return PropertiesService.getScriptProperties();
}

function sheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.appendRow(HEADER);
    sh.setFrozenRows(1);
  }
  return sh;
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
