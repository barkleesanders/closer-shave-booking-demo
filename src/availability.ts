// Timezone-aware slot generation for the demo shop.
// Cloudflare Workers run with UTC as the process timezone, so all owner-day
// math goes through Intl with the shop's IANA timezone (America/Los_Angeles).
// Pattern follows the edge-cal reference architecture.

import {
  BOOKING_DAYS_AHEAD,
  type DayWindow,
  MIN_LEAD_MINUTES,
  SHOP_TZ,
  type ShopHours,
  SLOT_STRIDE_MINUTES,
  type Slot,
} from './types';

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
  minute: number;
  weekday: number; // 0 = Sunday
}

const partsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: SHOP_TZ,
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  hourCycle: 'h23',
  weekday: 'short',
});

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/** UTC instant -> wall-clock fields as seen in the shop timezone. */
export function zonedParts(ts: number): ZonedParts {
  const parts: Record<string, string> = {};
  for (const p of partsFormatter.formatToParts(new Date(ts))) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday: WEEKDAY_INDEX[parts.weekday] ?? 0,
  };
}

/**
 * Wall-clock time in the shop timezone -> UTC epoch ms.
 * Iteratively converges on the offset (handles DST boundaries);
 * nonexistent spring-forward times resolve to a nearby real instant.
 */
export function wallToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number {
  // Wall-clock target as a monotonic number line: Date.UTC on the tuple as
  // if it were UTC. Differences on this line are exact wall-clock minutes,
  // so the iteration cannot confuse the 1st of a month with the 30th of
  // the previous one (the old day-of-month-only comparison did exactly that).
  const targetWall = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = targetWall;
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(guess);
    const actualWall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
    const diffMin = (targetWall - actualWall) / 60000;
    if (diffMin === 0) break;
    guess += diffMin * 60 * 1000;
  }
  return guess;
}

function parseTime(t: string): { h: number; m: number } {
  const [h, m] = t.split(':').map(Number);
  return { h, m };
}

const timeLabelFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: SHOP_TZ,
  hour: 'numeric',
  minute: '2-digit',
});

const dateLabelFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: SHOP_TZ,
  weekday: 'long',
  month: 'long',
  day: 'numeric',
});

/** "2026-09-25" -> {year, month, day}; rejects impossible dates (e.g. 2026-02-30). */
function parseDateStr(dateStr: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null; // e.g. Feb 30 — JS Date would silently roll into March
  }
  return { year, month, day };
}

/**
 * UTC epoch bounds for a shop-local calendar day: [local 00:00, next local 00:00).
 * Bookings are stored as UTC instants, so the busy-range query for a date must
 * use shop-local midnight — a UTC-midnight window can miss evening bookings
 * (e.g. 7pm PDT = 02:00 UTC the next day).
 */
export function localDayBounds(dateStr: string): { start: number; end: number } | null {
  const p = parseDateStr(dateStr);
  if (!p) return null;
  const start = wallToUtc(p.year, p.month, p.day, 0, 0);
  // Next local midnight: add 24h to the wall clock, then convert (DST-safe).
  const next = new Date(Date.UTC(p.year, p.month - 1, p.day) + 24 * 60 * 60 * 1000);
  const end = wallToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0);
  return { start, end };
}

export interface BusyRange {
  start_ts: number;
  end_ts: number;
}

function overlaps(aStart: number, aEnd: number, busy: BusyRange[]): boolean {
  return busy.some((b) => aStart < b.end_ts && aEnd > b.start_ts);
}

/**
 * Legacy helper: collapse single-window-per-day ShopHours into DayWindows.
 * Kept for tests and for any caller that still works with shop_hours rows.
 */
export function shopHoursToWindows(hours: ShopHours[]): DayWindow[] {
  return hours
    .filter((h) => !h.is_closed)
    .map((h) => ({
      day_of_week: h.day_of_week,
      open_time: h.open_time,
      close_time: h.close_time,
    }));
}

/**
 * Generate bookable slots for one date (YYYY-MM-DD in shop tz) from the
 * barber's open windows. Multiple windows on the same day (split shifts)
 * are all scanned; a day with no windows is closed.
 * A slot is valid when it fits inside a window, starts after the minimum
 * lead time, is within the booking window, and doesn't overlap a booking.
 */
export function generateSlotsForDate(
  dateStr: string,
  windows: DayWindow[],
  durationMinutes: number,
  busy: BusyRange[],
  nowTs: number,
): Slot[] {
  const d = parseDateStr(dateStr);
  if (!d) return [];

  const dayStartUtc = wallToUtc(d.year, d.month, d.day, 0, 0);
  const weekday = zonedParts(dayStartUtc).weekday;
  const dayWindows = windows.filter((w) => w.day_of_week === weekday);
  if (!dayWindows.length) return [];

  const leadCutoff = nowTs + MIN_LEAD_MINUTES * 60 * 1000;
  const windowEnd = nowTs + BOOKING_DAYS_AHEAD * 24 * 60 * 60 * 1000;
  const strideMs = SLOT_STRIDE_MINUTES * 60 * 1000;
  const durationMs = durationMinutes * 60 * 1000;

  const slots: Slot[] = [];
  const seen = new Set<number>(); // dedupe overlapping windows defensively
  for (const w of dayWindows) {
    const { h: openH, m: openM } = parseTime(w.open_time);
    const { h: closeH, m: closeM } = parseTime(w.close_time);
    const openUtc = wallToUtc(d.year, d.month, d.day, openH, openM);
    const closeUtc = wallToUtc(d.year, d.month, d.day, closeH, closeM);
    if (closeUtc <= openUtc) continue;
    for (let start = openUtc; start + durationMs <= closeUtc; start += strideMs) {
      if (seen.has(start)) continue;
      const end = start + durationMs;
      if (start < leadCutoff) continue;
      if (start > windowEnd) continue;
      if (overlaps(start, end, busy)) continue;
      seen.add(start);
      slots.push({
        startTs: start,
        endTs: end,
        startLabel: timeLabelFmt.format(new Date(start)),
        endLabel: timeLabelFmt.format(new Date(end)),
        dateLabel: dateLabelFmt.format(new Date(start)),
      });
    }
  }
  slots.sort((a, b) => a.startTs - b.startTs);
  return slots;
}

/**
 * Next N bookable dates (YYYY-MM-DD in shop tz) that have at least one window.
 * Only days inside the booking window are considered (today through
 * BOOKING_DAYS_AHEAD calendar days ahead), so every date returned here is one
 * that isDateInWindow() accepts and /api/slots will serve.
 */
export function nextBookableDates(
  windows: DayWindow[],
  nowTs: number,
  count = BOOKING_DAYS_AHEAD,
): string[] {
  const today = zonedParts(nowTs);
  const openWeekdays = new Set(windows.map((w) => w.day_of_week));
  const dates: string[] = [];
  for (let i = 0; dates.length < count && i <= BOOKING_DAYS_AHEAD; i++) {
    // Calendar arithmetic on a UTC date: Date.UTC normalizes month/year
    // rollover, and a calendar date's weekday does not depend on the timezone.
    const probe = new Date(Date.UTC(today.year, today.month - 1, today.day + i));
    if (!openWeekdays.has(probe.getUTCDay())) continue;
    const dateStr = formatDateStr(
      probe.getUTCFullYear(),
      probe.getUTCMonth() + 1,
      probe.getUTCDate(),
    );
    // Belt and braces: never offer a day the slots endpoint would reject.
    if (!isDateInWindow(dateStr, nowTs)) break;
    dates.push(dateStr);
  }
  return dates;
}

/**
 * True when dateStr is a real calendar date within the booking window:
 * today (in the shop timezone) through BOOKING_DAYS_AHEAD calendar days ahead.
 * Compares calendar days, not elapsed hours, so day +14 stays bookable when a
 * daylight-saving change falls inside the window (a 25-hour fall-back day
 * would otherwise push it past 14 x 24 hours).
 */
export function isDateInWindow(dateStr: string, nowTs: number): boolean {
  const d = parseDateStr(dateStr);
  if (!d) return false;
  const daysAhead =
    calendarDayNumber(d.year, d.month, d.day) - calendarDayNumber(...dateTuple(zonedParts(nowTs)));
  return daysAhead >= 0 && daysAhead <= BOOKING_DAYS_AHEAD;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Days since the Unix epoch for a calendar date (timezone-free). */
function calendarDayNumber(year: number, month: number, day: number): number {
  return Math.round(Date.UTC(year, month - 1, day) / MS_PER_DAY);
}

function formatDateStr(year: number, month: number, day: number): string {
  const y = String(year).padStart(4, '0');
  const mo = String(month).padStart(2, '0');
  const da = String(day).padStart(2, '0');
  return `${y}-${mo}-${da}`;
}

function dateTuple(p: ZonedParts): [number, number, number] {
  return [p.year, p.month, p.day];
}
