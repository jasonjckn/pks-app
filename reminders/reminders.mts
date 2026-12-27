/* PKS reminders: push a phone alert (ntfy) for every open task with a due date, and mirror those
 * tasks onto a Google Calendar. A vault runs it through the GitHub Action beside it (action.yml),
 * on a schedule of its own; no Obsidian or Claude session involved. TypeScript that Node (26+)
 * runs directly; no packages to install.
 *
 *   node reminders/reminders.mts [--vault DIR] [--state FILE] [--vault-name NAME] [--time-zone TZ]
 *                                [--test] [--dry-run] [--now ISO]
 *
 * Syntax (one line, anywhere in a note): `- [ ] Call the bank due: 2026-12-19` or `… due: 2026-12-19 14:30`.
 * No time means 9:00, in the vault's time zone (--time-zone, default America/Los_Angeles).
 *
 * Rules:
 * - A reminder alerts once its due time has passed, then once a day at that time of day until the
 *   task is checked off ([x]) or deleted. A reminder already alerted today (the vault's date) is skipped.
 * - Queue: GitHub delays and drops scheduled runs, so each run queues the alerts of the next 70 hours
 *   in ntfy (its limit is 3 days), which delivers each at its exact time; reminders due at the same time
 *   share one push. The next run cancels the ones whose task was finished, deleted or moved, so an alert
 *   can still arrive between that edit and the run. A few runs a day are enough, plus one per note push.
 * - Cancel, then queue under a new id: ntfy.sh doesn't replace a queued message published again with the
 *   same id (it delivers both), and then can't cancel it either. So no id is ever used twice.
 * - Catch-up: what is already owed when a run starts (a task added late, a run that never came) goes
 *   out at once, as one push. If yesterday's alert never went out, today's does too, before its hour.
 * - Stall warning: one more queued push, 70 hours ahead, that every run puts off again. It arrives
 *   only when no run has happened for that long, when the queue is about to be empty.
 * - The push text is generic ("2 reminders due"): ntfy.sh is a third party, which also learns when tasks
 *   are due, up to 70 hours ahead. The task text never leaves GitHub except as a calendar event title with amounts and long numbers stripped.
 * - State (what was alerted on which day, what is queued) is a JSON file the workflow keeps on branch
 *   `reminders-state`, so the vault's main branch and the phone never see it.
 * - Env: NTFY_TOPIC (required unless --dry-run), GCAL_SA_JSON + GCAL_CALENDAR_ID (optional: calendar
 *   sync is skipped without them). Exit status 1 on any failure; the workflow then pushes a
 *   "reminder check failed" alert. */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isNotePath, NOTE_SKIP_FOLDERS, TASK_RE, taskDue, type TaskDue } from "../plugin/src/core.ts";

/** The vault's name in Obsidian (for obsidian:// links) and the time zone its due times are in; set by --vault-name / --time-zone. */
export const config = { vaultName: "pks", timeZone: "America/Los_Angeles" };
const DEFAULT_TIME = "09:00";
const NTFY_URL = "https://ntfy.sh/";
const EVENT_MINUTES = 30;
const HORIZON_MS = 70 * 3600_000; // how far ahead alerts are queued: ntfy.sh's longest delay is 3 days
const SOON_MS = 60_000; // an alert due sooner is sent at once: too close to queue

/* ---- parsing (the rules are the plugin's: plugin/src/core.ts) ---- */
export type Reminder = TaskDue & { key: string, path: string, line: number };

/** Open tasks with a due date in one note's text. */
export function remindersIn(body: string, relPath: string): Reminder[] {
  const out: Reminder[] = [];
  body.split("\n").forEach((line, i) => {
    const t = TASK_RE.exec(line);
    if (!t || t[2] !== " ") return;
    const due = taskDue(t[3]);
    if (!due) return;
    const key = crypto.createHash("sha1").update(relPath + "\n" + due.text).digest("hex").slice(0, 12);
    out.push({ ...due, key, path: relPath, line: i });
  });
  return out;
}

/** Vault-relative paths, with / separators, of every note (core.ts's isNotePath). */
export function noteFiles(vault: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const ent of fs.readdirSync(path.join(vault, rel), { withFileTypes: true })) {
      if (ent.name.startsWith(".")) continue; // never a note, and .git or .obsidian can be large
      const r = rel ? rel + "/" + ent.name : ent.name;
      if (ent.isDirectory()) { if (!(rel === "" && NOTE_SKIP_FOLDERS.includes(ent.name))) walk(r); }
      else if (isNotePath(r)) out.push(r);
    }
  };
  walk("");
  return out.sort();
}
export function collectReminders(vault: string): Reminder[] {
  return noteFiles(vault).flatMap((p) => remindersIn(fs.readFileSync(path.join(vault, p), "utf8"), p));
}

/* ---- time (the vault's time zone; Temporal, built into Node 26+) ---- */
/** Wall-clock parts of an instant in the vault's time zone. */
export function zoned(ms: number): { date: string, time: string } {
  const z = Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(config.timeZone);
  return { date: z.toPlainDate().toString(), time: z.toPlainTime().toString({ smallestUnit: "minute" }) };
}
/** The instant a wall-clock time in the vault's time zone happens. A time skipped by a DST change
 * counts as the same time after the jump (02:30 on spring-forward day = 03:30); a repeated one as
 * the first. */
export function zonedToUtc(date: string, time: string): number {
  return Temporal.PlainDateTime.from(`${date}T${time}`).toZonedDateTime(config.timeZone).epochMilliseconds;
}
export function addDays(date: string, days: number): string { return Temporal.PlainDate.from(date).add({ days }).toString(); }

/* ---- what to alert ---- */
/** A push for one instant, and the keys of the reminders it covers. */
export type Alert = { at: number, keys: string[], push: Push };
/** `queued`: what ntfy holds for later, by the id it was published with. */
export type State = { alerted: Record<string, string>, testAlert?: string, calendar?: Record<string, string>, queued?: Record<string, Alert> };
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

/* ---- alerts queued ahead in ntfy ---- */
const STALL = "stall"; // in place of a reminder's key, which is 12 hex digits
/** `state` with the reminders in `alert` alerted on the vault date of its time. */
function markDelivered(state: State, alert: Alert): State {
  const { date } = zoned(alert.at), alerted = { ...state.alerted };
  for (const k of alert.keys) if (k !== STALL && !(alerted[k] >= date)) alerted[k] = date;
  return { ...state, alerted };
}
/** State with the queued alerts whose time has come counted as delivered. */
export function settleQueue(state: State, now: number): State {
  const queued: Record<string, Alert> = {};
  let next = state;
  for (const [id, q] of Object.entries(state.queued ?? {})) {
    if (q.at <= now) next = markDelivered(next, q);
    else queued[id] = q;
  }
  return { ...next, queued };
}
/** The alerts due after `now` and within the horizon, except on days a reminder was already alerted. */
export function wantedAlerts(rems: Reminder[], alerted: State["alerted"], now: number): Alert[] {
  const today = zoned(now).date, byTime = new Map<number, Reminder[]>();
  for (const r of rems) {
    for (let date = r.date > today ? r.date : today; ; date = addDays(date, 1)) {
      const at = zonedToUtc(date, r.time);
      if (at > now + HORIZON_MS) break;
      if (at > now && !(alerted[r.key] >= date)) byTime.set(at, [...(byTime.get(at) ?? []), r]);
    }
  }
  return [...byTime].sort(([a], [b]) => a - b).map(([at, rs]) => ({ at, keys: rs.map((r) => r.key), push: alertFor(rs) }));
}
/** The warning that arrives when no run has put it off for the whole horizon. */
export function stallWarning(now: number): Alert {
  return { at: now + HORIZON_MS, keys: [STALL], push: { title: "PKS reminders have stopped", message: "No reminder check has run for almost 3 days. Alerts may be missing.", tags: ["warning"] } };
}
/** Changes that make the queue match `wanted`: ids to cancel, then alerts to send at once and to queue. */
export function queuePlan(queued: Record<string, Alert>, wanted: Alert[], now: number): { cancel: string[], send: Alert[], queue: Alert[] } {
  const cancel: string[] = [], missing = [...wanted];
  for (const [id, q] of Object.entries(queued)) {
    const i = missing.findIndex((w) => isDeepStrictEqual(w, q));
    if (i < 0) cancel.push(id); else missing.splice(i, 1);
  }
  return { cancel, send: missing.filter((w) => w.at <= now + SOON_MS), queue: missing.filter((w) => w.at > now + SOON_MS) };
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
type Ntfy = { send(push: Push): Promise<void>, queue(id: string, alert: Alert): Promise<void>, cancel(id: string): Promise<void> };
function ntfyClient(topic: string, fetchFn: typeof fetch): Ntfy {
  const post = async (body: object) => {
    const res = await fetchFn(NTFY_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ topic, ...body }) });
    if (!res.ok) throw new Error(`ntfy: HTTP ${res.status} ${await res.text()}`);
  };
  return {
    send: post,
    queue: (id, { at, push }) => post({ ...push, sequence_id: id, delay: String(Math.floor(at / 1000)) }),
    cancel: async (id) => {
      const res = await fetchFn(`${NTFY_URL}${topic}/${id}`, { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(`ntfy cancel: HTTP ${res.status} ${await res.text()}`); // 404: already gone
    },
  };
}
/** For --dry-run: says what it would do. */
const dryNtfy: Ntfy = {
  send: async (push) => console.log("would push:", JSON.stringify(push)),
  queue: async (_id, { at, push }) => { const z = zoned(at); console.log(`would queue for ${z.date} ${z.time}:`, JSON.stringify(push)); },
  cancel: async (id) => console.log("would cancel:", id),
};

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
/** One run. The environment and `fetchFn` (used for ntfy) are parameters for the tests. */
export async function main(argv: string[], vars: Record<string, string | undefined>, fetchFn: typeof fetch = fetch): Promise<void> {
  const a = parseArgs(argv);
  const topic = vars.NTFY_TOPIC || "";
  if (!topic && !a.dryRun) throw new Error("NTFY_TOPIC is not set (add it as a repository secret)");
  const state: State = a.state && fs.existsSync(a.state) ? JSON.parse(fs.readFileSync(a.state, "utf8")) : { alerted: {} };
  state.alerted = state.alerted || {};
  const ntfy = a.dryRun ? dryNtfy : ntfyClient(topic, fetchFn);

  const rems = collectReminders(a.vault);
  console.log(`${rems.length} open reminder(s) with a due date`);
  const errors: string[] = [];

  let next = settleQueue(state, a.now); // first, so that an alert ntfy delivered isn't sent again
  try {
    if (a.test || !state.testAlert) {
      await ntfy.send({ title: "PKS reminder test", message: "Reminders are on. Tap to open the vault.", click: obsidianLink(""), tags: ["white_check_mark"] });
      next = { ...next, testAlert: zoned(a.now).date };
      console.log("sent the test alert");
    }
    const owed = owedAlerts(rems, next, a.now);
    if (owed.length) { await ntfy.send(alertFor(owed)); console.log(`alerted ${owed.length} reminder(s)`); }
    next = nextState(next, rems, owed, a.now);

    // `next` follows every call that succeeded: an alert ntfy holds but the state doesn't know can't be cancelled
    const plan = queuePlan(next.queued ?? {}, [...wantedAlerts(rems, next.alerted, a.now), stallWarning(a.now)], a.now);
    for (const id of plan.cancel) {
      await ntfy.cancel(id);
      next = { ...next, queued: Object.fromEntries(Object.entries(next.queued ?? {}).filter(([k]) => k !== id)) };
    }
    for (const w of plan.send) { await ntfy.send(w.push); next = markDelivered(next, w); }
    for (const w of plan.queue) {
      const id = crypto.randomBytes(8).toString("hex");
      await ntfy.queue(id, w);
      next = { ...next, queued: { ...next.queued, [id]: w } };
    }
    console.log(`queue: ${plan.cancel.length} cancelled, ${plan.send.length} sent at once, ${plan.queue.length} queued`);

    if (vars.GCAL_SA_JSON && vars.GCAL_CALENDAR_ID) {
      if (a.dryRun) console.log("calendar sync skipped (dry run)");
      else {
        try {
          const ops = await syncCalendar(vars.GCAL_SA_JSON, vars.GCAL_CALENDAR_ID, rems);
          console.log(`calendar: ${ops.length} change(s)`);
        } catch (e) { errors.push(String((e as Error)?.message || e)); }
      }
    } else console.log("calendar sync off (GCAL_SA_JSON / GCAL_CALENDAR_ID not set)");
  } finally {
    if (a.state && !a.dryRun) fs.writeFileSync(a.state, JSON.stringify(next, null, 2) + "\n");
  }
  if (errors.length) throw new Error(errors.join("\n"));
}

if (import.meta.main) main(process.argv.slice(2), process.env).catch((e) => { console.error(String(e && e.stack || e)); process.exit(1); });
