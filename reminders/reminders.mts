/* PKS reminders: push a phone alert (ntfy) for every open task with a due date, and mirror those
 * tasks onto a Google Calendar. A vault runs it through the GitHub Action beside it (action.yml),
 * on a schedule of its own; no Obsidian or Claude session involved. TypeScript that Node (22.18+)
 * runs directly; no dependencies.
 *
 *   node reminders/reminders.mts [--vault DIR] [--state FILE] [--vault-name NAME] [--time-zone TZ]
 *                                [--test] [--dry-run] [--now ISO]
 *
 * Syntax (one line, anywhere in a note): `- [ ] Call the bank due: 2026-12-19` or `… due: 2026-12-19 14:30`.
 * No time means 9:00, in the vault's time zone (--time-zone, default America/Los_Angeles).
 *
 * Rules:
 * - A reminder alerts once its due time has passed, then once a day at that time of day until the
 *   task is checked off ([x]) or deleted. Each run sends at most one push, covering every reminder
 *   owed an alert; a reminder already alerted today (the vault's date) is skipped.
 * - Catch-up: a reminder owed an alert is sent by the next run that happens (the vault picks the
 *   schedule, e.g. hourly while awake and on note pushes).
 *   If yesterday's alert never went out, today's goes out at once instead of waiting for the hour.
 * - The push text is generic ("PKS: 2 reminders due"): ntfy.sh is a third party. The task text
 *   never leaves GitHub except as a calendar event title with amounts and long numbers stripped.
 * - State (what was alerted on which day) is a JSON file the workflow keeps on branch
 *   `reminders-state`, so the vault's main branch and the phone never see it.
 * - Env: NTFY_TOPIC (required unless --dry-run), GCAL_SA_JSON + GCAL_CALENDAR_ID (optional: calendar
 *   sync is skipped without them). Exit status 1 on any failure; the workflow then pushes a
 *   "reminder check failed" alert. */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** The vault's name in Obsidian (for obsidian:// links) and the time zone its due times are in; set by --vault-name / --time-zone. */
export const config = { vaultName: "pks", timeZone: "America/Los_Angeles" };
const DEFAULT_TIME = "09:00";
const NTFY_URL = "https://ntfy.sh/";
const EVENT_MINUTES = 30;

/* ---- parsing ---- */
export const TASK_RE = /^\s*[-*+]\s+\[(.)\]\s?(.*)$/;
export const DUE_RE = /(?:^|\s)due:\s*(\d{4}-\d{2}-\d{2})(?:\s+(\d{1,2}):(\d{2}))?(?=\s|$)/i;

/** same shape as the pks-hierarchy plugin's taskDue() */
export type TaskDue = { date: string, time: string, text: string };
export type Reminder = TaskDue & { key: string, path: string, line: number };

/** The due date of a task's text, or null. */
export function parseDue(text: string): TaskDue | null {
  const m = DUE_RE.exec(text || "");
  if (!m) return null;
  const [y, mo, d] = m[1].split("-").map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  const h = m[2] == null ? 9 : Number(m[2]), mi = m[3] == null ? 0 : Number(m[3]);
  if (h > 23 || mi > 59) return null;
  const time = `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`;
  const rest = (text.slice(0, m.index) + " " + text.slice(m.index + m[0].length)).replace(/\s+/g, " ").trim();
  return { date: m[1], time, text: rest };
}

/** Open tasks with a due date in one note's text. */
export function remindersIn(body: string, relPath: string): Reminder[] {
  const out: Reminder[] = [];
  body.split("\n").forEach((line, i) => {
    const t = TASK_RE.exec(line);
    if (!t || t[1] !== " ") return;
    const due = parseDue(t[2]);
    if (!due) return;
    const key = crypto.createHash("sha1").update(relPath + "\n" + due.text).digest("hex").slice(0, 12);
    out.push({ ...due, key, path: relPath, line: i });
  });
  return out;
}

/* Same notes as the plugin's isNote: every .md outside Templates/, _attachments/, hidden folders, root CLAUDE.md/README.md. */
const SKIP_FOLDERS = new Set(["Templates", "_attachments", "node_modules"]);
const SKIP_ROOT_FILES = new Set(["CLAUDE.md", "README.md"]);
/** Vault-relative paths with / separators. */
export function noteFiles(vault: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const ent of fs.readdirSync(path.join(vault, rel), { withFileTypes: true })) {
      if (ent.name.startsWith(".")) continue;
      const r = rel ? rel + "/" + ent.name : ent.name;
      if (ent.isDirectory()) { if (!(rel === "" && SKIP_FOLDERS.has(ent.name))) walk(r); }
      else if (ent.name.endsWith(".md") && !(rel === "" && SKIP_ROOT_FILES.has(ent.name))) out.push(r);
    }
  };
  walk("");
  return out.sort();
}
export function collectReminders(vault: string): Reminder[] {
  return noteFiles(vault).flatMap((p) => remindersIn(fs.readFileSync(path.join(vault, p), "utf8"), p));
}

/* ---- time (the vault's time zone, no libraries) ---- */
/** Wall-clock parts of an instant in the vault's time zone. */
export function zoned(ms: number): { date: string, time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: config.timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms));
  const p: Record<string, string> = {};
  for (const x of parts) p[x.type] = x.value;
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
/** The instant a wall-clock time in the vault's time zone happens. */
export function zonedToUtc(date: string, time: string): number {
  const [y, mo, d] = date.split("-").map(Number), [h, mi] = time.split(":").map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const offset = (ms: number) => { const z = zoned(ms); const [zy, zm, zd] = z.date.split("-").map(Number), [zh, zmi] = z.time.split(":").map(Number); return Date.UTC(zy, zm - 1, zd, zh, zmi) - ms; };
  let t = wall - offset(wall);
  t = wall - offset(t); // second pass settles DST changeover days
  return t;
}
export function addDays(date: string, days: number): string { const [y, m, d] = date.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10); }

/* ---- what to alert ---- */
export type State = { alerted: Record<string, string>, testAlert?: string, calendar?: Record<string, string> };
/** Reminders owed an alert at `now`. */
export function owedAlerts(rems: Reminder[], state: State, now: number): Reminder[] {
  const { date: today, time: nowTime } = zoned(now);
  const yesterday = addDays(today, -1);
  return rems.filter((r) => {
    if (zonedToUtc(r.date, r.time) > now) return false;
    const last = state.alerted[r.key] || "";
    if (last >= today) return false;
    return nowTime >= r.time || last < yesterday; // today's time reached, or yesterday's alert was missed
  });
}
/** State after alerting `sent` today; keys of reminders that are gone are dropped. */
export function nextState(state: State, rems: Reminder[], sent: Reminder[], now: number): State {
  const today = zoned(now).date;
  const alerted: Record<string, string> = {};
  for (const r of rems) if (state.alerted[r.key]) alerted[r.key] = state.alerted[r.key];
  for (const r of sent) alerted[r.key] = today;
  return { ...state, alerted };
}

/* ---- alert text: generic, no task text ---- */
export function obsidianLink(relPath: string): string {
  return `obsidian://open?vault=${encodeURIComponent(config.vaultName)}` + (relPath ? `&file=${encodeURIComponent(relPath.replace(/\.md$/, ""))}` : "");
}
type Push = { title: string, message: string, click?: string, tags?: string[], priority?: number };
export function alertFor(sent: Reminder[]): Push {
  const n = sent.length;
  const notes = [...new Set(sent.map((r) => r.path))];
  return {
    title: "PKS reminder",
    message: `${n} reminder${n === 1 ? "" : "s"} due. Tap to open${notes.length > 1 ? " the first" : ""}.`,
    click: obsidianLink(notes[0]),
    tags: ["bell"],
  };
}
/** Calendar titles: the task text minus links' brackets, amounts, long numbers, emails and URLs. */
export function scrubText(text: string): string {
  return text
    .replace(/\[\[([^\]|]+\|)?([^\]]+)\]\]/g, "$2")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\S+@\S+\.\S+/g, "")
    .replace(/[$€£¥]\s?\d[\d,]*(\.\d+)?|\d[\d,]*(\.\d+)?\s?(USD|EUR|GBP|dollars?)\b/gi, "")
    .replace(/\b[\w-]*\d[\w-]*\b/g, (w) => (w.replace(/\D/g, "").length >= 4 ? "" : w))
    .replace(/[#*_`]/g, "")
    .replace(/\s+([,.;:!?)])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/* ---- ntfy ---- */
async function ntfy(topic: string, msg: Push) {
  const res = await fetch(NTFY_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ topic, ...msg }) });
  if (!res.ok) throw new Error(`ntfy: HTTP ${res.status} ${await res.text()}`);
}

/* ---- Google Calendar (service account; events tagged with private extended property pksKey) ---- */
async function googleToken(sa: { client_email: string, private_key: string }): Promise<string> {
  const b64 = (o: unknown) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64({ alg: "RS256", typ: "JWT" }) + "." + b64({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/calendar.events", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 });
  const sig = crypto.createSign("RSA-SHA256").update(unsigned).sign(sa.private_key).toString("base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: unsigned + "." + sig }) });
  if (!res.ok) throw new Error(`Google token: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()).access_token;
}
/** The event a reminder should have. */
export function eventFor(r: Reminder) {
  const start = zonedToUtc(r.date, r.time);
  return {
    summary: "PKS: " + (scrubText(r.text) || "reminder"),
    description: `Open in Obsidian: ${obsidianLink(r.path)}\nCheck the task off in the vault to remove this event.`,
    start: { dateTime: new Date(start).toISOString(), timeZone: config.timeZone },
    end: { dateTime: new Date(start + EVENT_MINUTES * 60000).toISOString(), timeZone: config.timeZone },
    extendedProperties: { private: { pksKey: r.key } },
  };
}
type CalendarEvent = { id: string, summary?: string, start?: { dateTime?: string }, extendedProperties?: { private?: Record<string, string> } };
/** Changes that make the calendar match the open reminders. */
export function calendarPlan(rems: Reminder[], events: CalendarEvent[]) {
  const want = new Map(rems.map((r) => [r.key, eventFor(r)]));
  const ops: { op: "insert" | "patch" | "delete", id?: string, event?: ReturnType<typeof eventFor> }[] = [];
  const seen = new Set<string>();
  for (const ev of events) {
    const key = ev.extendedProperties?.private?.pksKey;
    const w = key && want.get(key);
    if (!key || !w || seen.has(key)) { ops.push({ op: "delete", id: ev.id }); continue; }
    seen.add(key);
    const same = ev.summary === w.summary && ev.start?.dateTime && Date.parse(ev.start.dateTime) === Date.parse(w.start.dateTime);
    if (!same) ops.push({ op: "patch", id: ev.id, event: w });
  }
  for (const [key, w] of want) if (!seen.has(key)) ops.push({ op: "insert", event: w });
  return ops;
}
async function syncCalendar(saJson: string, calendarId: string, rems: Reminder[]) {
  const token = await googleToken(JSON.parse(saJson));
  const base = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
  const call = async (url: string, init: RequestInit = {}): Promise<any> => {
    const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
    if (!res.ok && !(init.method === "DELETE" && (res.status === 404 || res.status === 410))) throw new Error(`Calendar ${init.method || "GET"}: HTTP ${res.status} ${await res.text()}`);
    return res.status === 204 || init.method === "DELETE" ? null : res.json();
  };
  const events: CalendarEvent[] = [];
  let pageToken = "";
  do {
    // the API filters extended properties only by key=value, so list the calendar and keep pksKey events
    const q = new URLSearchParams({ maxResults: "250" });
    if (pageToken) q.set("pageToken", pageToken);
    const page = await call(`${base}?${q}`);
    events.push(...(page.items || []).filter((e: CalendarEvent) => e.extendedProperties?.private?.pksKey));
    pageToken = page.nextPageToken || "";
  } while (pageToken);
  const ops = calendarPlan(rems, events);
  for (const o of ops) {
    if (o.op === "insert") await call(base, { method: "POST", body: JSON.stringify(o.event) });
    else if (o.op === "patch") await call(`${base}/${o.id}`, { method: "PATCH", body: JSON.stringify(o.event) });
    else await call(`${base}/${o.id}`, { method: "DELETE" });
  }
  return ops;
}

/* ---- main ---- */
function parseArgs(argv: string[]) {
  const a = { vault: process.cwd(), state: "", test: false, dryRun: false, now: Date.now() };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--vault") a.vault = argv[++i];
    else if (k === "--state") a.state = argv[++i];
    else if (k === "--test") a.test = true;
    else if (k === "--dry-run") a.dryRun = true;
    else if (k === "--now") a.now = Date.parse(argv[++i]);
    else if (k === "--vault-name") config.vaultName = argv[++i];
    else if (k === "--time-zone") config.timeZone = argv[++i];
    else throw new Error(`unknown argument ${k}`);
  }
  return a;
}
async function main() {
  const a = parseArgs(process.argv.slice(2));
  const topic = process.env.NTFY_TOPIC || "";
  if (!topic && !a.dryRun) throw new Error("NTFY_TOPIC is not set (add it as a repository secret)");
  const state: State = a.state && fs.existsSync(a.state) ? JSON.parse(fs.readFileSync(a.state, "utf8")) : { alerted: {} };
  state.alerted = state.alerted || {};
  const send = async (msg: Push) => { if (a.dryRun) console.log("would push:", JSON.stringify(msg)); else await ntfy(topic, msg); };
  const today = zoned(a.now).date;

  const rems = collectReminders(a.vault);
  console.log(`${rems.length} open reminder(s) with a due date`);
  const errors: string[] = [];

  let next = state;
  if (a.test || !state.testAlert) {
    await send({ title: "PKS reminder test", message: "Reminders are on. Tap to open the vault.", click: obsidianLink(""), tags: ["white_check_mark"] });
    next = { ...next, testAlert: today };
    console.log("sent the test alert");
  }
  const owed = owedAlerts(rems, state, a.now);
  if (owed.length) { await send(alertFor(owed)); console.log(`alerted ${owed.length} reminder(s)`); }
  next = nextState(next, rems, owed, a.now);

  if (process.env.GCAL_SA_JSON && process.env.GCAL_CALENDAR_ID) {
    if (a.dryRun) console.log("calendar sync skipped (dry run)");
    else {
      try {
        const ops = await syncCalendar(process.env.GCAL_SA_JSON, process.env.GCAL_CALENDAR_ID, rems);
        console.log(`calendar: ${ops.length} change(s)`);
      } catch (e) { errors.push(String((e as Error)?.message || e)); }
    }
  } else console.log("calendar sync off (GCAL_SA_JSON / GCAL_CALENDAR_ID not set)");

  if (a.state && !a.dryRun) fs.writeFileSync(a.state, JSON.stringify(next, null, 2) + "\n");
  if (errors.length) throw new Error(errors.join("\n"));
}

if (import.meta.main) main().catch((e) => { console.error(String(e && e.stack || e)); process.exit(1); });
