// All day boundaries are America/Denver, regardless of server timezone.

export const TIMEZONE = "America/Denver";

const fmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// Local (Denver) calendar date YYYY-MM-DD for a Date or the current instant.
export function denverDate(d = new Date()) {
  return fmt.format(d);
}

export function isValidDateStr(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// Add n days to a YYYY-MM-DD string (pure calendar math, UTC-anchored).
export function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Add n months to a YYYY-MM-DD string, clamping the day to the target
// month's last day (Jan 31 + 1 month = Feb 28, or Feb 29 in a leap year).
export function addMonths(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12 + 1;
  const lastDay = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  const nd = Math.min(d, lastDay);
  const pad = (v) => String(v).padStart(2, "0");
  return `${ny}-${pad(nm)}-${pad(nd)}`;
}

// Add n years to a YYYY-MM-DD string (Feb 29 + 1 year = Feb 28).
export function addYears(dateStr, n) {
  return addMonths(dateStr, n * 12);
}

// UTC offset (ms) of America/Denver at an instant: the Denver wall
// clock read as if it were UTC, minus the instant itself.
function denverOffsetMs(instant) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIMEZONE,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const p = {};
  for (const part of parts) p[part.type] = part.value;
  const localAsUtc = Date.UTC(
    Number(p.year), Number(p.month) - 1, Number(p.day),
    Number(p.hour) % 24, Number(p.minute), Number(p.second),
  );
  return localAsUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

// The UTC instant (ISO string) at which a Denver calendar date begins
// (Denver local midnight). Refined once so a DST transition between the
// guess and the answer cannot skew the result.
export function denverDayStartUtc(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, 0, 0);
  let start = guess - denverOffsetMs(new Date(guess));
  const refined = guess - denverOffsetMs(new Date(start));
  if (refined !== start) start = refined;
  return new Date(start).toISOString();
}

// [start, end) UTC ISO bounds covering one Denver calendar date — for
// range queries over ISO-UTC timestamps (e.g. core_request_log.ts).
export function denverDayRangeUtc(dateStr) {
  return { start: denverDayStartUtc(dateStr), end: denverDayStartUtc(addDays(dateStr, 1)) };
}

export function daysBetween(from, to) {
  const a = new Date(`${from}T12:00:00Z`).getTime();
  const b = new Date(`${to}T12:00:00Z`).getTime();
  return Math.round((b - a) / 86400000);
}
