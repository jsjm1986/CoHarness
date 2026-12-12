/** Exact, version-ordered migration bytes from the installed Gateway release. */
import { createHash } from 'node:crypto'
import { readFile,readdir } from 'node:fs/promises'
import { join,resolve } from 'node:path'
import type { Queryable } from './postgres/database.ts'

/** PostgreSQL advisory lock shared by node content migration and release verification. */
export const NODE_CONTENT_MIGRATION_LOCK_KEY = 1397703491

/** @param directory - migration directory (defaults to the installed release). @returns ordered SQL and its digest. */
export async function nodeContentMigrations(directory=resolve(import.meta.dirname,'../deploy/node-content/migrations')) {
  const names = (await readdir(directory)).filter(name => /^\d{3}_[a-z0-9_]+\.sql$/u.test(name)).sort()
  if (names.length === 0 || names.some((name, i) => Number(name.slice(0,3)) !== i+1)) throw new Error('Invalid node content migration sequence.')
  return Promise.all(names.map(async name => {
    const sql = await readFile(join(directory,name),'utf8')
    return { version: Number(name.slice(0,3)), name, sql, checksum: createHash('sha256').update(sql).digest('hex') }
  }))
}

// The two shipped 014 files differ only in the first-line comment.
// Pin both digests so neither a new release nor a different recorded SQL
// body can inherit this exception.
function matchesContentChecksum(version: number, installed: string, packaged: string): boolean {
  return installed === packaged || (version === 14
    && installed === 'd33a9a81657f105d2749050208087b5c4229b1f8d10a41c253a6b7ee32e47156'
    && packaged === 'a8f1fbc4b7c1ebe1c9be9cb9b80eb034e8b13d610857ee8be88e5279bd281178')
}

/** @param database - already attested content database. @param files - checked release file list.
 * @returns count of verified installed migrations, in order.
 */
export async function checkedNodeContentVersions(database:Queryable, files:Awaited<ReturnType<typeof nodeContentMigrations>>): Promise<number>{
  const recorded=(await database.query<{version:number;name:string;checksum:string}>('SELECT version,name,checksum FROM node_content.schema_migrations ORDER BY version')).rows
  for (const [index, row] of recorded.entries()) {
    const file = files[index]
    if (file === undefined || row.version !== index + 1 || row.name !== file.name
      || !matchesContentChecksum(row.version, row.checksum, file.checksum)) {
      throw new Error('The node content migration checksums differ from the installed release.')
    }
  }
  return recorded.length
}
