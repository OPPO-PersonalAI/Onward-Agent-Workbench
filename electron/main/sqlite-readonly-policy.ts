/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure classifier determining whether a user-supplied SQL string is strictly
 * a single read-only SQLite query.
 *
 * Used by `executeProjectSqlite` so read-only queries (`SELECT`, `EXPLAIN`,
 * read-only `WITH ... SELECT`, read-only `PRAGMA` inspection) open the
 * database with `{ readonly: true }`, avoiding `SQLITE_READONLY` / locking
 * failures on read-only network shares (SMB/NFS) while keeping write/DDL
 * statements open in read-write mode.
 */

const MUTATING_SQL_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'CREATE',
  'ALTER',
  'DROP',
  'VACUUM',
  'REINDEX',
  'ATTACH',
  'DETACH',
  'ANALYZE',
  'BEGIN',
  'COMMIT',
  'END',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE'
])

/**
 * SQLite pragmas that are strictly read-only even when invoked with a parenthesized
 * argument (e.g. `PRAGMA table_info(users)`).
 */
const ALWAYS_READONLY_PRAGMAS = new Set([
  'TABLE_INFO',
  'TABLE_XINFO',
  'TABLE_LIST',
  'INDEX_LIST',
  'INDEX_INFO',
  'INDEX_XINFO',
  'FOREIGN_KEY_LIST',
  'FOREIGN_KEY_CHECK',
  'DATABASE_LIST',
  'COMPILE_OPTIONS',
  'COLLATION_LIST',
  'FUNCTION_LIST',
  'MODULE_LIST',
  'PRAGMA_LIST',
  'INTEGRITY_CHECK',
  'QUICK_CHECK',
  'DATA_VERSION',
  'FREELIST_COUNT',
  'PAGE_COUNT',
  'PAGE_SIZE',
  'MAX_PAGE_COUNT',
  'SCHEMA_VERSION',
  'ENCODING'
])

/**
 * Pragmas that can mutate database state even without `=` (for example
 * `PRAGMA optimize`, `PRAGMA shrink_memory`, `PRAGMA incremental_vacuum`,
 * `PRAGMA wal_checkpoint`).
 */
const MUTATING_BARE_PRAGMAS = new Set([
  'OPTIMIZE',
  'SHRINK_MEMORY',
  'INCREMENTAL_VACUUM',
  'WAL_CHECKPOINT',
  'ANALYSIS_LIMIT'
])

/**
 * Strip SQL comments (`-- ...` and `/* ... *\/`) and replace quoted literal /
 * identifier contents with spaces so keyword & delimiter checks are immune to
 * comments and quoted strings.
 */
function stripCommentsAndLiterals(sql: string): string {
  const out: string[] = []
  let i = 0
  const len = sql.length

  while (i < len) {
    const ch = sql[i]
    const next = i + 1 < len ? sql[i + 1] : ''

    // Single-line comment: -- ... \n
    if (ch === '-' && next === '-') {
      i += 2
      while (i < len && sql[i] !== '\n') i += 1
      out.push(' ')
      continue
    }

    // Block comment: /* ... */
    if (ch === '/' && next === '*') {
      i += 2
      while (i + 1 < len && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1
      i = i + 1 < len ? i + 2 : len
      out.push(' ')
      continue
    }

    // Quoted string or identifier: '...', "...", `...`
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      i += 1
      while (i < len) {
        if (sql[i] === quote) {
          if (i + 1 < len && sql[i + 1] === quote) {
            i += 2
            continue
          }
          i += 1
          break
        }
        i += 1
      }
      out.push(' ')
      continue
    }

    // Bracket-quoted identifier: [...]
    if (ch === '[') {
      i += 1
      while (i < len && sql[i] !== ']') i += 1
      if (i < len) i += 1
      out.push(' ')
      continue
    }

    out.push(ch)
    i += 1
  }

  return out.join('')
}

/**
 * Return `true` only when `sql` is provably a single strictly read-only SQLite
 * statement. Multi-statement SQL, unknown commands, and write/DDL statements
 * conservatively return `false`.
 */
export function isReadOnlySqliteStatement(sql: string): boolean {
  if (!sql || typeof sql !== 'string') return false

  const sanitized = stripCommentsAndLiterals(sql).trim()
  if (!sanitized) return false

  // Reject multi-statement SQL: allow at most a single trailing semicolon.
  const firstSemi = sanitized.indexOf(';')
  if (firstSemi !== -1) {
    const afterSemi = sanitized.slice(firstSemi + 1).trim()
    if (afterSemi.length > 0) return false
  }

  const singleStmt = (firstSemi === -1 ? sanitized : sanitized.slice(0, firstSemi)).trim()
  if (!singleStmt) return false

  const firstWordMatch = /^([A-Za-z_]+)/.exec(singleStmt)
  if (!firstWordMatch) return false
  const firstKeyword = firstWordMatch[1].toUpperCase()

  if (firstKeyword === 'SELECT' || firstKeyword === 'VALUES' || firstKeyword === 'EXPLAIN') {
    return true
  }

  if (firstKeyword === 'WITH') {
    const tokens: string[] = singleStmt.toUpperCase().match(/[A-Za-z_]+/g) ?? []
    for (const token of tokens) {
      if (MUTATING_SQL_KEYWORDS.has(token)) return false
    }
    return tokens.includes('SELECT') || tokens.includes('VALUES')
  }

  if (firstKeyword === 'PRAGMA') {
    if (singleStmt.includes('=')) return false
    // Match `PRAGMA [schema.]pragma_name[(...)]`
    const pragmaRest = singleStmt.slice(firstWordMatch[0].length).trim()
    const pragmaMatch = /^(?:[A-Za-z_][\w$]*\s*\.\s*)?([A-Za-z_][\w$]*)(.*)$/.exec(pragmaRest)
    if (!pragmaMatch) return false
    const pragmaName = pragmaMatch[1].toUpperCase()
    const trailing = pragmaMatch[2].trim()
    if (MUTATING_BARE_PRAGMAS.has(pragmaName)) return false
    if (ALWAYS_READONLY_PRAGMAS.has(pragmaName)) return true
    // Bare getter with no argument list (e.g. `PRAGMA journal_mode`, `PRAGMA user_version`).
    return trailing.length === 0
  }

  return false
}
