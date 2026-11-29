/**
 * Minimal in-memory D1 stand-in for flow tests, backed by Node's built-in
 * node:sqlite and loaded with migrations/schema.sql. Implements just the D1
 * surface the app uses: prepare().bind().first()/all()/run() and batch().
 */
// The project type-checks against Workers types only (no @types/node), so the
// Node built-ins this test helper needs are declared loosely here.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */
declare const require: (id: string) => any;
declare const __dirname: string;
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...p: unknown[]): unknown;
    all(...p: unknown[]): unknown[];
    run(...p: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  };
}

type Row = Record<string, unknown>;

function normalize(params: unknown[]): (string | number | bigint | null)[] {
  return params.map((p) => {
    if (p === undefined || p === null) return null;
    if (typeof p === "boolean") return p ? 1 : 0;
    return p as string | number;
  });
}

export function createTestD1(): { db: D1Database; raw: SqliteDb } {
  const raw: SqliteDb = new DatabaseSync(":memory:");
  raw.exec(readFileSync(join(__dirname, "../../migrations/schema.sql"), "utf8"));

  const makeStmt = (sql: string, params: unknown[] = []) => {
    const stmt = {
      bind: (...p: unknown[]) => makeStmt(sql, p),
      first: async () => (raw.prepare(sql).get(...normalize(params)) as Row | undefined) ?? null,
      all: async () => ({ results: raw.prepare(sql).all(...normalize(params)) as Row[], success: true, meta: {} }),
      run: async () => {
        const r = raw.prepare(sql).run(...normalize(params));
        return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
      raw: async () => [],
    };
    return stmt;
  };

  const db = {
    prepare: (sql: string) => makeStmt(sql),
    batch: async (stmts: ReturnType<typeof makeStmt>[]) => {
      raw.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        raw.exec("COMMIT");
        return out;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      }
    },
    exec: async (sql: string) => { raw.exec(sql); return { count: 0, duration: 0 }; },
    dump: async () => new ArrayBuffer(0),
  } as unknown as D1Database;

  return { db, raw };
}

/** Captured Telegram Bot API call. */
export interface TgCall {
  method: string;
  body: Record<string, unknown>;
}

/** Replace global fetch with a fake Telegram API that records every call. */
export function mockTelegram(): { calls: TgCall[]; restore: () => void } {
  const calls: TgCall[] = [];
  const original = globalThis.fetch;
  let nextMessageId = 1000;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const method = String(url).split("/").pop() ?? "";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ method, body });
    const result = method === "sendMessage" ? { message_id: nextMessageId++ } : true;
    return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}
