/** Test-only loader for fixed SQLite fixtures. */

import { readFileSync } from 'node:fs'

export type TestSqlName =
  | 'add-unexpected-column'
  | 'count-events'
  | 'count-ignorable-events'
  | 'count-packed-events'
  | 'count-physical-types'
  | 'create-loose-schema'
  | 'create-spaced-schema'
  | 'create-unrelated-table'
  | 'delete-event'
  | 'delete-persistence-state'
  | 'delete-session-events'
  | 'empty-store-id'
  | 'insert-corrupt-event'
  | 'measure-write-traffic'
  | 'migrate-update-session-version'
  | 'migrate-session-v6'
  | 'replace-events-with-nonstrict-table'
  | 'select-last-event'
  | 'select-event-rowids'
  | 'select-event-rows'
  | 'select-session-version'
  | 'select-user-version'
  | 'set-application-id-12345'
  | 'set-user-version-15'
  | 'set-user-version-16'
  | 'set-user-version-17'
  | 'set-user-version-18'
  | 'set-user-version-21'
  | 'update-invalid-session-metadata'
  | 'upstream-schema-v3'
  | 'upstream-segment-v3'

/** Load one fixed test SQL resource. */
export function testSql(name: TestSqlName): string {
  return readFileSync(new URL(`./resources/sql/${name}.sql`, import.meta.url), 'utf8')
}
