---
name: database-write-safety
description: Use when writing, reviewing, or running SQL that changes data (UPDATE, DELETE, MERGE, backfill) or when tuning a slow query. Not for schema migrations — use database-migrations.
---

# SQL Safety and Tuning

Most production database incidents are not exotic. They are an `UPDATE` without a
`WHERE`, a `DELETE` that matched more rows than expected, or a "tuning" change
that made the query faster by quietly returning different rows. This skill is the
discipline that prevents all three.

## When to use

- Writing or reviewing `UPDATE`, `DELETE`, `MERGE`, or a data backfill.
- Running a one-off fix script against production data.
- Tuning a slow query: adding an index, rewriting a join, changing statistics.
- Reviewing a PR that contains hand-written SQL.

## When NOT to use

- Schema changes and online DDL — [`database-migrations`](../database-migrations).
- General application performance work (profiling, caching, hot paths in app code) — use the relevant application/performance skill for that stack. [`postgres-patterns`](../postgres-patterns) is for Postgres-specific query and schema patterns, not a general performance route.
- Designing tables from scratch — [`database-migrations`](../database-migrations) and the relevant stack skill.

## The write safety gate

Never emit or run a data-changing statement without all four:

1. **A `WHERE` clause** — or an explicit, stated reason the whole table is
   intended. An `UPDATE`/`DELETE` with no `WHERE` is almost always a bug; stop
   and ask. (`TRUNCATE` and `DROP TABLE` take no predicate at all — treat them
   as whole-table operations and apply the same gate.)
2. **Preview first, and never write unpreviewed.** Run the same predicate as
   `SELECT COUNT(*)` and sample a few rows; state how many rows will change
   before writing. If the count surprises, stop. If you cannot obtain the
   preview — no read access, unresolved dynamic SQL, unknown predicate inputs,
   or a `MERGE` branch you cannot count separately — stop and escalate instead
   of writing blind.
3. **A transaction with a way back.** Capture the expected count *inside* the
   transaction, under locks that hold the previewed set (see the race note
   below); a count taken before the transaction starts can already be stale.
   If a stored procedure runs inside a caller-owned transaction, it must not
   `COMMIT` or `ROLLBACK` that transaction; use a savepoint for its own work,
   signal errors to the caller, and document the transaction contract. In
   T-SQL scripts, prefer `SET XACT_ABORT ON`.
4. **Rowcount assertion, captured immediately** (`@@ROWCOUNT` is reset by the
   next statement, so save it into a variable at once, or use `OUTPUT` /
   `RETURNING`): expected vs actual, roll back on mismatch.

```sql
SET XACT_ABORT ON;
BEGIN TRAN;
-- Capture expected count inside the transaction, locking the previewed rows.
DECLARE @Expected int = (
  SELECT COUNT(*) FROM dbo.Orders WITH (UPDLOCK, HOLDLOCK)
  WHERE Status = 'pending' AND CreatedAt < '2026-01-01');
UPDATE dbo.Orders SET Status = 'archived'
WHERE Status = 'pending' AND CreatedAt < '2026-01-01';
DECLARE @Actual int = @@ROWCOUNT;
IF @Actual <> @Expected
BEGIN
  ROLLBACK TRAN;
  THROW 50001, 'Rowcount mismatch — rolled back', 1;
END;
COMMIT TRAN;
```

**The preview/write race.** A preview and a later write are two moments: rows
can be inserted, deleted, or updated in between, so the write can hit a
different set than the one previewed. Row locks on the previewed rows do not
fix this — they don't stop newly inserted rows from matching the predicate,
don't freeze columns the predicate reads in joined tables, and don't stop
predicate inputs (statuses, thresholds, lookup rows) from changing. When the
exact set matters, freeze it: capture the target keys (and the predicate
inputs they were chosen with) into a temp/staging table inside the
transaction, lock those keys in a consistent order, re-check that the
predicate and its inputs still hold for the captured keys, abort if they
changed, and write only the captured keys. Freeze the approved server/database identity with the preview and revalidate it before the write (and at the start of every batch): a context change (`USE`, reconnect, pooled session in another database) must abort, because captured keys can match rows in the wrong database. Don't rely on SQL Server
`REPEATABLE READ` for range protection either: it takes key-range locks only
with a suitable index, and they can escalate into deadlocks — prefer the
frozen key set, or `SERIALIZABLE` / `UPDLOCK, HOLDLOCK` with the index to
support it.

### More write rules

- **Soft delete for business data**: prefer `IsDeleted`/`DeletedAt` over physical
  `DELETE` — but a flag alone is not a design. Plan filtered unique indexes
  (`WHERE IsDeleted = 0`) so deleted rows don't block re-creation, decide what
  foreign keys and cascades mean for soft-deleted parents, make every query
  filter deleted rows (or a view/global query filter does), and define
  retention and eventual physical purge.
- **Idempotent, resumable backfills**: guard with the old value
  (`WHERE NewCol IS NULL`) so a re-run doesn't double-apply. Batch large
  writes (`TOP (5000)` / `LIMIT 5000`) with a deterministic order —
  `ORDER BY Id` — and checkpoint the last processed key; `TOP` without
  `ORDER BY` picks an arbitrary subset each run, so progress and restart
  points are meaningless. Committing between batches means committed batches
  can no longer be rolled back and a single expected-vs-actual total no
  longer protects the run: keep a durable progress table keyed by run ID
  recording each committed batch (key range / last key) in the same
  transaction as the batch, assert expected-vs-actual **per batch**, skip
  already-committed batches on restart, reconcile the final total against the
  preview, and have a compensation/undo plan for committed batches. If the
  whole script must roll back as one, keep one transaction instead of
  batching commits.
- **`MERGE`**: preview each branch (`WHEN MATCHED` / `NOT MATCHED BY TARGET` /
  `NOT MATCHED BY SOURCE`) with its own count and sample before running it,
  and lock the target appropriately — one total rowcount hides which branch
  inserted, updated, or deleted what.

## Tuning: measure, change one thing, prove equivalence

- **Plan first, without executing anything dangerous.** Start from the
  estimated plan (`SET SHOWPLAN_XML ON`, `EXPLAIN` without `ANALYZE`).
  Actual-plan tools execute the statement: Postgres `EXPLAIN ANALYZE` and SQL
  Server actual plans run the query, so never point them at an
  `UPDATE`/`DELETE`/DDL or a side-effecting function in production unless it
  runs inside a transaction you roll back and side effects (sequences,
  triggers, external calls) are understood. Look for scans on big tables, key
  lookups in a loop, sort/hash spills, and estimated-vs-actual row mismatches
  (stale statistics).
- **Index the predicate, not the table**: composite indexes in
  equality-then-range column order; `INCLUDE` the selected columns to kill
  lookups. A missing-index hint is a suggestion, not a prescription: check for
  an existing index that already covers the predicate (possibly with `INCLUDE`
  added) before creating a near-duplicate, and weigh write overhead. Don't
  rebuild indexes on a schedule by default: check statistics freshness first,
  and treat fragmentation as one signal among several — rebuild only when
  evidence (fragmentation plus page density plus measured reads) says it will
  help, preferably online where the edition allows.
- **Sargable predicates**: no functions on columns in `WHERE`
  (`WHERE YEAR(CreatedAt) = 2026` → a range on `CreatedAt`); match data types
  (implicit conversions kill index use); beware leading-wildcard `LIKE '%x%'`.
- **Join/CTE hygiene**: join on indexed keys; filter early. A CTE referenced
  more than once *may* be evaluated multiple times or spooled — it depends on
  the engine and plan, so check the actual plan instead of assuming;
  materialize into a temp table when the plan shows repeated expensive work.
  Prefer `EXISTS` over `IN` for existence checks, and mind `NULL` semantics:
  `NOT IN` with a `NULL` in the subquery returns no rows at all, while
  `NOT EXISTS` behaves as expected. Don't strip `DISTINCT`/`GROUP BY` to "fix"
  duplicates until you have proven the duplicates are unintended and the
  distinct/grouped semantics are not part of the required result.
- **Prove the result is identical**: before/after row counts plus a
  checksum/hash over the result. The hash must be order-insensitive **and
  multiplicity-aware**: combine per-row hashes with the row count and a sum
  (or compare sorted per-row hash lists), and verify that adding a duplicate
  row changes the result — a plain XOR or set-style hash cancels duplicates
  and can call different results equal. `EXCEPT` in both directions is not a
  substitute on its own: it de-duplicates, so it misses duplicate-count
  differences; pair it with counts per group if you use it.

## EF Core / LINQ specifics

- **N+1**: eager-load with `Include`, or project with `Select` into a DTO
  (usually better — only the columns you need). `AsSplitQuery` for multiple
  collection includes, but note it runs several SQL statements, so results can
  be inconsistent across them under concurrent writes; and always apply a
  deterministic `OrderBy` (with a unique tiebreaker) before `Skip`/`Take` —
  pagination without it can repeat or skip rows between pages.
- **Tracking**: `AsNoTracking()` for read-only queries; don't materialize whole
  tables to filter in memory (`ToList()` before `Where` is a red flag).
- **`ExecuteUpdate`/`ExecuteDelete`** bypass the change tracker: no
  concurrency-token checks unless you add the token to the predicate yourself,
  and interceptors/audit/soft-delete conventions that run in `SaveChanges` do
  not fire. Preview the count with the same predicate first, keep the
  preview/write race in mind (freeze keys or assert the affected count and
  roll back on mismatch), and include soft-delete/concurrency predicates
  explicitly.
- Inspect the generated SQL (`ToQueryString()`, logging) before claiming a
  query is fine.

## Red flags — stop and ask

- `UPDATE`/`DELETE` without `WHERE`, or `TRUNCATE`/`DROP` in a routine script.
- A preview count nobody can explain, or no way to preview at all.
- "Just run it in prod, it's small" with no transaction and no rowcount check.
- A tuning change with no before/after measurement, or a different result set
  after "optimization".

## Interaction with other skills

- [`database-migrations`](../database-migrations) — schema changes, online DDL,
  backfill-as-migration patterns. This skill covers the data statements inside
  them.
- [`postgres-patterns`](../postgres-patterns) — Postgres-specific query and
  schema patterns. General application performance work belongs to the
  relevant application/performance skill, not here.
## Scope, locks, and irreversible statements

- **Clarify ambiguous scope before anything else.** If the request doesn't pin down exactly which rows ("inactive users", "old orders", "clean up duplicates"), stop and ask for the definition — status values, cutoff date, tenant, exceptions — and restate the predicate you will use. Never guess a scope and then preview your own guess; a preview of the wrong set is still the wrong set. A tautological predicate (`WHERE 1 = 1`, `WHERE Id = Id`) is a whole-table write in disguise and gets the same gate as no `WHERE`.
- **Keep lock-holding transactions short, with a lock timeout.** Set a lock timeout (T-SQL `SET LOCK_TIMEOUT`, Postgres `lock_timeout`) so a blocked write fails fast instead of queueing behind — and blocking — production traffic. Do the preview and get approval *before* opening the transaction; never hold `UPDLOCK`/`HOLDLOCK` locks across user think time, a code review, or an external call. If the locked set is large, batch it (see backfills) rather than holding one long transaction.
- **`TRUNCATE`/`DROP` can be irreversible.** In several engines (e.g. MySQL) they cause an implicit commit and cannot be rolled back, whatever transaction you wrapped them in; DDL transactional behaviour varies by engine and statement. Treat them as irreversible unless you have verified otherwise for that engine: require a backup/snapshot (or a renamed-table holding period), explicit approval naming the table, and a restore plan before running.
- **Check transaction state before savepoint rollback.** In T-SQL, check `XACT_STATE()` in the error path: `-1` means the transaction is doomed and only a full rollback is possible, so a savepoint rollback will itself error; `1` allows savepoint rollback, `0` means no transaction is active.
- **Turn plan settings back off.** `SET SHOWPLAN_XML ON` suppresses execution for the rest of the session — always pair it with `SET SHOWPLAN_XML OFF` (and the same for `SHOWPLAN_TEXT`/`STATISTICS` settings) so a later statement in the session isn't silently not executed.
- **Equivalence proof, precisely.** A hash is only a fast screen, never the proof — and never use `CHECKSUM` for it (collisions are easy to hit). The proof is: group each result by *all* columns with `COUNT(*)`, then `EXCEPT` in both directions between the grouped results; both directions must be empty. Grouping first is what makes `EXCEPT` multiplicity-aware, so duplicate-count differences can't hide.
- **`ExecuteUpdate`/`ExecuteDelete`: freeze keys, count is not an alternative.** Materialize the target keys first (or run inside a transaction that locks them), then execute against those keys; asserting the affected count afterwards is an additional check, not a substitute — a matching count can still be the wrong rows.
- **Collation in equivalence checks.** Grouping/`EXCEPT` under a case-insensitive (or accent-insensitive) collation treats `'Active'` and `'active'` as equal, so a case/accent-only change passes as "identical". When case or accents matter, compare string columns under a binary/case-sensitive collation (T-SQL `COLLATE Latin1_General_BIN2`, or compare `CAST(col AS varbinary)`), and state which semantics the proof used.
- **Restore session settings afterwards.** `SET LOCK_TIMEOUT` (like `SHOWPLAN_XML`) is session-scoped: save the previous value and restore it in cleanup, or use a transaction-scoped equivalent (Postgres `SET LOCAL lock_timeout`), so pooled connections don't leak your settings into unrelated work.
- **Re-check predicate inputs at write time, everywhere.** Freezing keys is not enough if the predicate depended on joined/lookup values: capture those inputs, re-validate them inside the writing transaction (including for `ExecuteUpdate`/`ExecuteDelete`, where the re-check must be part of the executed predicate or a locked read in the same transaction), and abort on change.
- **Binary comparison details.** Use `CAST(col AS varbinary(max))` for long strings — a bare `varbinary` truncates at 30 bytes and can call different values equal.
- **Sample before you write, in the example too.** The preview step means count *and* a sample of actual rows (keys + before values) shown for approval before the transaction opens; a count alone never approves a write.
- **`MERGE` assertions are per branch.** Capture a separate count for each `WHEN` branch and assert each against its branch preview — `OUTPUT $action` alone is not enough, because two branches can both report `UPDATE` (e.g. `WHEN MATCHED` and `WHEN NOT MATCHED BY SOURCE`); distinguish branches with the captured keys or the branch conditions, not just the action; a single total can hide branches cancelling out.
