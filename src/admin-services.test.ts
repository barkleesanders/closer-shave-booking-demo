// POST /admin/config/services must be all-or-nothing: every service is
// validated before anything is written, and a valid save lands in one batch.
// Runs the real admin route against an in-memory SQLite database (node:sqlite)
// with the production migrations applied.

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { adminRoutes } from './routes/admin';
import type { Bindings } from './types';

const ADMIN_KEY = 'test-admin-key';

interface ServiceRow {
  id: string;
  duration_minutes: number;
  price_cents: number | null;
  is_active: number;
}

/** Minimal D1Database-compatible shim over node:sqlite, with a transactional batch(). */
class D1Shim {
  readonly sqlite: DatabaseSync;
  batches = 0;

  constructor() {
    this.sqlite = new DatabaseSync(':memory:');
    const here = dirname(fileURLToPath(import.meta.url));
    const migDir = join(here, '..', 'migrations');
    for (const f of readdirSync(migDir).sort()) {
      if (f.endsWith('.sql')) this.sqlite.exec(readFileSync(join(migDir, f), 'utf8'));
    }
    // Start from a known pair of services, whatever the seed migrations hold.
    this.sqlite.exec('DELETE FROM services;');
    this.sqlite.exec(
      `INSERT INTO services (id, barber_id, slug, name, duration_minutes, price_cents, is_active, sort_order)
       VALUES
         ('a', 'jesse', 'svc-a', 'Service A', 30, 5000, 1, 0),
         ('b', 'jesse', 'svc-b', 'Service B', 45, 6000, 1, 1);`,
    );
  }

  prepare(sql: string) {
    // Numbered ?1..?9 placeholders bind by number; node:sqlite does plain ?.
    const order: number[] = [];
    const translated = sql.replace(/\?(\d+)/g, (_m, n) => {
      order.push(Number(n) - 1);
      return '?';
    });
    const stmt = this.sqlite.prepare(translated);
    const bound = (args: unknown[]) => {
      const positional = order.map((i) => args[i]) as [];
      return {
        run: async () => {
          const r = stmt.run(...positional);
          return { meta: { changes: Number(r.changes) } };
        },
        runSync: () => stmt.run(...positional),
        first: async <T>() => (stmt.get(...positional) as T | undefined) ?? null,
        all: async <T>() => ({ results: (stmt.all(...positional) as T[]) ?? [] }),
      };
    };
    return { ...bound([]), bind: (...args: unknown[]) => bound(args) };
  }

  /** D1 batch(): all statements in one transaction, rolled back on any error. */
  async batch(stmts: Array<{ runSync: () => unknown }>) {
    this.batches++;
    this.sqlite.exec('BEGIN');
    try {
      const out = stmts.map((s) => s.runSync());
      this.sqlite.exec('COMMIT');
      return out;
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
  }

  service(id: string): ServiceRow {
    return this.sqlite
      .prepare('SELECT id, duration_minutes, price_cents, is_active FROM services WHERE id = ?')
      .get(id) as unknown as ServiceRow;
  }
}

async function postServices(db: D1Shim, fields: Record<string, string>) {
  const env = { DB: db as unknown as D1Database, ADMIN_KEY } as Bindings;
  return adminRoutes.request(
    '/config/services',
    {
      method: 'POST',
      headers: {
        authorization: `Basic ${btoa(`admin:${ADMIN_KEY}`)}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(fields).toString(),
    },
    env,
  );
}

const ORIGINAL_A: ServiceRow = { id: 'a', duration_minutes: 30, price_cents: 5000, is_active: 1 };
const ORIGINAL_B: ServiceRow = { id: 'b', duration_minutes: 45, price_cents: 6000, is_active: 1 };

describe('POST /config/services (all-or-nothing save)', () => {
  it('writes nothing when a later service has an invalid duration', async () => {
    const db = new D1Shim();
    // Service a is valid (active unchecked); service b's duration is out of range.
    const res = await postServices(db, {
      svc_a_duration: '60',
      svc_a_price: '99',
      svc_b_duration: '2',
      svc_b_price: '60',
      svc_b_active: 'on',
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Invalid duration for Service B (5–480 min).');
    expect(db.service('a')).toEqual(ORIGINAL_A);
    expect(db.service('b')).toEqual(ORIGINAL_B);
    expect(db.batches).toBe(0);
  });

  it('writes nothing when a later service has an invalid price', async () => {
    const db = new D1Shim();
    const res = await postServices(db, {
      svc_a_duration: '60',
      svc_a_price: '99',
      svc_b_duration: '50',
      svc_b_price: '-5',
      svc_b_active: 'on',
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Invalid price for Service B.');
    expect(db.service('a')).toEqual(ORIGINAL_A);
    expect(db.service('b')).toEqual(ORIGINAL_B);
    expect(db.batches).toBe(0);
  });

  it('saves every service together in one batch when all fields are valid', async () => {
    const db = new D1Shim();
    const res = await postServices(db, {
      svc_a_duration: '60',
      svc_a_price: '99',
      svc_b_duration: '20',
      svc_b_price: '',
      svc_b_active: 'on',
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Services saved.');
    expect(db.service('a')).toEqual({
      id: 'a',
      duration_minutes: 60,
      price_cents: 9900,
      is_active: 0,
    });
    expect(db.service('b')).toEqual({
      id: 'b',
      duration_minutes: 20,
      price_cents: null,
      is_active: 1,
    });
    expect(db.batches).toBe(1);
  });
});
