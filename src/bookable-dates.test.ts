// nextBookableDates() must only offer days that isDateInWindow() accepts,
// because /api/slots answers 400 "Date out of range." for anything else.
// Schedules come straight from seeds/barbers.sql so the fixtures cannot drift
// from what the demo actually seeds.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isDateInWindow, nextBookableDates, wallToUtc } from './availability';
import { BARBER_IDS, BOOKING_DAYS_AHEAD, type DayWindow } from './types';

function loadSeededHours(): Map<string, DayWindow[]> {
  const sql = readFileSync(
    fileURLToPath(new URL('../seeds/barbers.sql', import.meta.url).href),
    'utf8',
  );
  const row = /\('([a-z]+)',\s*(\d),\s*\d+,\s*'(\d{2}:\d{2})',\s*'(\d{2}:\d{2})'\)/g;
  const hours = new Map<string, DayWindow[]>();
  for (const m of sql.matchAll(row)) {
    const list = hours.get(m[1]) ?? [];
    list.push({ day_of_week: Number(m[2]), open_time: m[3], close_time: m[4] });
    hours.set(m[1], list);
  }
  return hours;
}

const SEEDED = loadSeededHours();
const hoursFor = (barber: string): DayWindow[] => {
  const h = SEEDED.get(barber);
  if (!h) throw new Error(`no seeded hours for ${barber}`);
  return h;
};

const ALL_OPEN: DayWindow[] = [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({
  day_of_week,
  open_time: '09:00',
  close_time: '18:00',
}));

/** Weekday (0 = Sunday) of a YYYY-MM-DD calendar date. */
const weekdayOf = (dateStr: string): number => new Date(`${dateStr}T00:00:00Z`).getUTCDay();

/** Wednesday 2026-12-30 10:00 PST. */
const NOW = Date.parse('2026-12-30T18:00:00Z');

describe('seed fixtures', () => {
  it('loads hours for every seeded barber', () => {
    expect([...SEEDED.keys()].sort()).toEqual([...BARBER_IDS].sort());
  });
});

describe('nextBookableDates stays inside the booking window (seeded schedules)', () => {
  const expected: Record<string, { offered: string[]; rejectedBefore: string[] }> = {
    // Tue, Thu, Sat
    jesse: {
      offered: ['2026-12-31', '2027-01-02', '2027-01-05', '2027-01-07', '2027-01-09', '2027-01-12'],
      rejectedBefore: ['2027-01-14', '2027-01-16', '2027-01-19'],
    },
    // Tue, Thu, Sat
    temur: {
      offered: ['2026-12-31', '2027-01-02', '2027-01-05', '2027-01-07', '2027-01-09', '2027-01-12'],
      rejectedBefore: ['2027-01-14', '2027-01-16', '2027-01-19'],
    },
    // Mon, Wed, Fri (Monday is a split shift)
    juan: {
      offered: [
        '2026-12-30',
        '2027-01-01',
        '2027-01-04',
        '2027-01-06',
        '2027-01-08',
        '2027-01-11',
        '2027-01-13',
      ],
      rejectedBefore: ['2027-01-15', '2027-01-18'],
    },
    // Sun, Tue, Thu
    rj: {
      offered: ['2026-12-31', '2027-01-03', '2027-01-05', '2027-01-07', '2027-01-10', '2027-01-12'],
      rejectedBefore: ['2027-01-14', '2027-01-17', '2027-01-19'],
    },
  };

  for (const barber of BARBER_IDS) {
    describe(barber, () => {
      const hours = hoursFor(barber);
      const dates = nextBookableDates(hours, NOW);

      it('offers exactly the open days from today through day +14', () => {
        expect(dates).toEqual(expected[barber].offered);
      });

      it('never offers a date isDateInWindow rejects', () => {
        for (const d of dates) expect(isDateInWindow(d, NOW)).toBe(true);
        for (const d of expected[barber].rejectedBefore) {
          expect(isDateInWindow(d, NOW)).toBe(false);
          expect(dates).not.toContain(d);
        }
      });

      it('skips closed weekdays', () => {
        const open = new Set(hours.map((h) => h.day_of_week));
        for (const d of dates) expect(open.has(weekdayOf(d))).toBe(true);
      });

      it('returns at most count dates', () => {
        expect(dates.length).toBeLessThanOrEqual(BOOKING_DAYS_AHEAD);
        expect(nextBookableDates(hours, NOW, 2)).toEqual(expected[barber].offered.slice(0, 2));
        expect(nextBookableDates(hours, NOW, 0)).toEqual([]);
      });
    });
  }

  it('caps an always-open schedule at day +14 even when count asks for more', () => {
    const dates = nextBookableDates(ALL_OPEN, NOW, 30);
    expect(dates).toHaveLength(BOOKING_DAYS_AHEAD + 1);
    expect(dates[0]).toBe('2026-12-30');
    expect(dates.at(-1)).toBe('2027-01-13');
    expect(nextBookableDates(ALL_OPEN, NOW)).toHaveLength(BOOKING_DAYS_AHEAD);
  });

  it('uses the shop-local date when UTC is already tomorrow', () => {
    // 23:30 PST Wed Dec 30 = 07:30 UTC Thu Dec 31.
    const lateNight = wallToUtc(2026, 12, 30, 23, 30);
    const dates = nextBookableDates(hoursFor('juan'), lateNight);
    expect(dates[0]).toBe('2026-12-30');
    expect(dates.at(-1)).toBe('2027-01-13');
    expect(isDateInWindow('2027-01-13', lateNight)).toBe(true);
    expect(isDateInWindow('2027-01-14', lateNight)).toBe(false);
  });
});

describe('daylight-saving changes inside the window', () => {
  const cases = [
    // Clocks fall back Sun 2026-11-01 (a 25-hour day).
    {
      name: 'fall back (2026-11-01)',
      now: wallToUtc(2026, 10, 25, 12, 0),
      plus14: '2026-11-08',
      plus15: '2026-11-09',
      today: '2026-10-25',
      yesterday: '2026-10-24',
    },
    // Clocks spring forward Sun 2027-03-14 (a 23-hour day).
    {
      name: 'spring forward (2027-03-14)',
      now: wallToUtc(2027, 3, 7, 12, 0),
      plus14: '2027-03-21',
      plus15: '2027-03-22',
      today: '2027-03-07',
      yesterday: '2027-03-06',
    },
    // Late evening, just before local midnight, across the fall-back change.
    {
      name: 'fall back, 23:30 local',
      now: wallToUtc(2026, 10, 25, 23, 30),
      plus14: '2026-11-08',
      plus15: '2026-11-09',
      today: '2026-10-25',
      yesterday: '2026-10-24',
    },
    // Just after local midnight, across the spring-forward change.
    {
      name: 'spring forward, 00:15 local',
      now: wallToUtc(2027, 3, 7, 0, 15),
      plus14: '2027-03-21',
      plus15: '2027-03-22',
      today: '2027-03-07',
      yesterday: '2027-03-06',
    },
  ];

  for (const c of cases) {
    describe(c.name, () => {
      it('isDateInWindow accepts today through day +14 and nothing else', () => {
        expect(isDateInWindow(c.today, c.now)).toBe(true);
        expect(isDateInWindow(c.plus14, c.now)).toBe(true);
        expect(isDateInWindow(c.plus15, c.now)).toBe(false);
        expect(isDateInWindow(c.yesterday, c.now)).toBe(false);
      });

      it('nextBookableDates runs exactly to day +14', () => {
        const dates = nextBookableDates(ALL_OPEN, c.now, 30);
        expect(dates).toHaveLength(BOOKING_DAYS_AHEAD + 1);
        expect(dates[0]).toBe(c.today);
        expect(dates.at(-1)).toBe(c.plus14);
        for (const d of dates) expect(isDateInWindow(d, c.now)).toBe(true);
      });

      it('every seeded barber gets only in-window open days', () => {
        for (const barber of BARBER_IDS) {
          const hours = hoursFor(barber);
          const open = new Set(hours.map((h) => h.day_of_week));
          const dates = nextBookableDates(hours, c.now);
          expect(dates.length).toBeGreaterThan(0);
          for (const d of dates) {
            expect(isDateInWindow(d, c.now)).toBe(true);
            expect(open.has(weekdayOf(d))).toBe(true);
          }
          // Day +14 is a Sunday in every case: only RJ works Sundays.
          expect(dates.includes(c.plus14)).toBe(open.has(0));
        }
      });
    });
  }
});
