import { DatabaseSync, type StatementSync } from 'node:sqlite';

/** Above the distinct statements the hub's code writes out, so only generated SQL is ever pushed out. */
const STATEMENTS = 600;
/** Generated `IN (?,?,…)` lists longer than this are rare and not worth keeping. */
const SQL_LENGTH = 8_000;

/**
 * A long-lived connection that compiles each SQL text once. Callers keep writing
 * `db.prepare(sql).get(…)`; compiling it again on every call took most of the hub's database time.
 *
 * - `get`, `all` and `run` finish with the statement before they return, so sharing it is safe.
 *   `iterate` does not: it runs on a statement of its own.
 * - SQLite recompiles a kept statement by itself after the schema changes.
 * - A function given to SQLite must not run the SQL text that is calling it: that statement is busy, and
 *   using it again throws.
 * - `columns()` read after a schema change but before the statement runs again still has the old names.
 * - Statements with options (or ones whose settings a caller changes) are never shared.
 */
export class ReusingDatabase extends DatabaseSync {
  private statements = new Map<string, StatementSync>();

  override prepare(...args: Parameters<DatabaseSync['prepare']>): StatementSync {
    const [sql, options] = args;
    if (options || typeof sql !== 'string' || sql.length > SQL_LENGTH) return super.prepare(...args);
    const kept = this.statements.get(sql);
    if (kept) {
      // Most recently used last: the first one is the one to drop.
      this.statements.delete(sql); this.statements.set(sql, kept);
      return kept;
    }
    const statement = super.prepare(sql);
    statement.iterate = ((...values: Parameters<StatementSync['iterate']>) => super.prepare(sql).iterate(...values)) as StatementSync['iterate'];
    for (const name of ['setReadBigInts', 'setReturnArrays', 'setAllowBareNamedParameters', 'setAllowUnknownNamedParameters'] as const)
      statement[name] = () => { throw new Error(`${name}: 재사용하는 SQL 문의 설정은 바꿀 수 없습니다. prepare(sql, options)를 사용하세요`); };
    this.statements.set(sql, statement);
    if (this.statements.size > STATEMENTS) this.statements.delete(this.statements.keys().next().value!);
    return statement;
  }

  override close() { this.statements.clear(); super.close(); }
  override [Symbol.dispose]() { this.statements.clear(); super[Symbol.dispose](); }
}
