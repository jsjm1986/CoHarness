/** Store one validated publication atomically in the private directory database. */
import {sqliteOperation,type NodeSqlite} from './node-sqlite-driver.ts'
import type { PersonalWorkspaceSnapshot } from './workspace-catalog-publication.ts'
import { createHash } from 'node:crypto'
import type { PersonalIndexOwner, PersonalIndexRequest, PersonalIndexPage, PersonalIndexReceipt } from './personal-index.ts'

/** @param db - filesystem-attested SQLite handle. @returns handlers retaining its reviewed prepared statements. */
export function openPersonalIndex(db:NodeSqlite){
db.exec('PRAGMA journal_mode=WAL')
db.exec('PRAGMA synchronous=FULL')
const version = (db.prepare('PRAGMA user_version').get() as {user_version:number}).user_version
if (version !== 0 && version !== 1) throw new Error('Unsupported personal directory schema')
if (version === 0) sqliteOperation(db,true,() => {
  db.exec(`CREATE TABLE publications (owner TEXT PRIMARY KEY,generation INTEGER NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,has_conversations INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE workspaces (owner TEXT NOT NULL,id TEXT NOT NULL,search_text TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(owner,id)) WITHOUT ROWID;
    CREATE TABLE conversations (owner TEXT NOT NULL,id TEXT NOT NULL,updated REAL NOT NULL,search_text TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(owner,id)) WITHOUT ROWID;
    CREATE INDEX recent_conversations ON conversations(owner,updated DESC,id);
    CREATE TABLE members(owner TEXT NOT NULL,workspace TEXT NOT NULL,session TEXT NOT NULL,PRIMARY KEY(owner,workspace,session)) WITHOUT ROWID`)
  db.exec('PRAGMA user_version=1')
})()

// Peer checks start from a few Session IDs. Existing v1 databases use the opposite key order for workspace listings.
db.exec('CREATE INDEX IF NOT EXISTS members_by_session ON members(owner,session,workspace)')

const ownerId = (owner: PersonalIndexOwner) => JSON.stringify([owner.organizationId,owner.nodeId,owner.runtimeId,owner.userId])
const putWorkspace = db.prepare(`INSERT INTO workspaces VALUES(?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET
  search_text=excluded.search_text,value=excluded.value WHERE workspaces.value<>excluded.value`)
const putConversation = db.prepare(`INSERT INTO conversations VALUES(?,?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET
  updated=excluded.updated,search_text=excluded.search_text,value=excluded.value WHERE conversations.value<>excluded.value`)
const readMembers = db.prepare('SELECT session FROM members WHERE owner=? AND workspace=?')
const addMember = db.prepare('INSERT INTO members VALUES(?,?,?)')
const removeMember = db.prepare('DELETE FROM members WHERE owner=? AND workspace=? AND session=?')
const removeWorkspace = db.prepare('DELETE FROM workspaces WHERE owner=? AND id=?')
const removeMembership = db.prepare('DELETE FROM members WHERE owner=? AND workspace=?')
const removeConversation = db.prepare('DELETE FROM conversations WHERE owner=? AND id=?')
const current = db.prepare('SELECT generation,revision,digest,has_conversations FROM publications WHERE owner=?')
const receipt = db.prepare(`INSERT INTO publications VALUES(?,?,?,?,?) ON CONFLICT(owner) DO UPDATE SET
  generation=excluded.generation,revision=excluded.revision,digest=excluded.digest,has_conversations=excluded.has_conversations`)

function writeWorkspace(owner: string, row: PersonalWorkspaceSnapshot['items'][number]) {
  putWorkspace.run(owner,row.workspaceId,[row.workspaceId,row.title,row.path].join(' ').toLowerCase(),JSON.stringify({...row,sessionIds:[]}))
  const missing = new Set(row.sessionIds)
  for (const { session } of readMembers.all(owner,row.workspaceId) as {session:string}[]) {
    if (!missing.delete(session)) removeMember.run(owner,row.workspaceId,session)
  }
  for (const session of missing) addMember.run(owner,row.workspaceId,session)
}
function writeConversation(owner: string, row: NonNullable<PersonalWorkspaceSnapshot['conversations']>[number]) {
  putConversation.run(owner,row.sessionId,row.updatedAt,[row.sessionId,row.title,row.cwd].join(' ').toLowerCase(),JSON.stringify(row))
}
const publish = sqliteOperation(db,true,(request: Extract<PersonalIndexRequest,{op:'publish'|'patch'}>) => {
  const owner = ownerId(request.owner), generation = request.input.generation
  const stored = current.get(owner) as (PersonalIndexReceipt & {has_conversations:number}) | undefined
  const data = request.op === 'patch' ? request.input.delta : request.input.snapshot
  const revision = data.revision
  const digest = createHash('sha256').update(JSON.stringify(data)).digest('hex')
  if ('kind' in data) {
    if (stored?.generation === generation && stored.revision === revision && stored.digest === digest) return stored
    if (!stored || stored.has_conversations !== 1 || stored.generation !== generation || revision !== stored.revision + 1
      || data.base !== 'v1:' + generation + ':' + stored.revision + ':node:' + stored.digest) return null
    for (const id of data.items?.drop ?? []) { removeWorkspace.run(owner,id); removeMembership.run(owner,id) }
    for (const row of data.items?.put ?? []) writeWorkspace(owner,row)
    for (const id of data.conversations?.drop ?? []) removeConversation.run(owner,id)
    for (const row of data.conversations?.put ?? []) writeConversation(owner,row)
    // Directory pages use ID or activity order. Membership is a set in this SQLite projection.
    receipt.run(owner,generation,revision,digest,1)
  } else {
    if (stored && (generation < stored.generation || generation === stored.generation && revision <= stored.revision)) {
      if (generation === stored.generation && revision === stored.revision && digest !== stored.digest) throw new Error('Conflicting directory revision')
      return stored
    }
    const workspaceIds = data.items.map(row => row.workspaceId)
    const conversationIds = (data.conversations ?? []).map(row => row.sessionId)
    if (new Set(workspaceIds).size !== workspaceIds.length || new Set(conversationIds).size !== conversationIds.length) {
      throw new Error('Duplicate personal directory row')
    }
    const retained = JSON.stringify(workspaceIds)
    db.prepare('DELETE FROM workspaces WHERE owner=? AND id NOT IN (SELECT value FROM json_each(?))').run(owner,retained)
    db.prepare('DELETE FROM members WHERE owner=? AND workspace NOT IN (SELECT value FROM json_each(?))').run(owner,retained)
    db.prepare('DELETE FROM conversations WHERE owner=? AND id NOT IN (SELECT value FROM json_each(?))').run(owner,JSON.stringify(conversationIds))
    for (const row of data.items) writeWorkspace(owner,row)
    for (const row of data.conversations ?? []) writeConversation(owner,row)
    receipt.run(owner,generation,revision,digest,Number(data.conversations !== undefined))
  }
  return { generation,revision,digest }
})

const page = sqliteOperation(db,false,(request: Extract<PersonalIndexRequest,{op:'page'}>): PersonalIndexPage | null => {
  const owner = ownerId(request.owner), { kind, query, afterTime, afterId, limit, workspaceId } = request.input
  const source = current.get(owner) as { generation: number; revision: number; has_conversations: number } | undefined
  if (!source) return null
  const rows = kind === 'workspaces'
    ? db.prepare('SELECT value FROM workspaces WHERE owner=? AND id>? AND instr(search_text,?)>0 AND (? IS NULL OR id=?) ORDER BY id LIMIT ?')
      .all(owner,afterId,query.toLowerCase(),workspaceId,workspaceId,limit)
    : db.prepare(`SELECT c.value FROM conversations c WHERE c.owner=? AND instr(c.search_text,?)>0
        AND (? IS NULL OR c.updated<? OR (c.updated=? AND c.id>?))
        AND (? IS NULL OR EXISTS(SELECT 1 FROM members m WHERE m.owner=c.owner AND m.workspace=? AND m.session=c.id))
        ORDER BY c.updated DESC,c.id LIMIT ?`).all(owner,query.toLowerCase(),afterTime,afterTime,afterTime,afterId,workspaceId,workspaceId,limit)
  return { generation: source.generation, revision: source.revision, indexed: kind === 'workspaces' || source.has_conversations === 1,
    rows: rows.map(row => JSON.parse((row as { value: string }).value)) }
})

  return (input:Exclude<PersonalIndexRequest,{op:'close'}>)=>(input.op==='publish'||input.op==='patch')?publish(input):input.op==='page'?page(input):
    input.op==='memberships'?db.prepare(`WITH ids AS (SELECT value AS id FROM json_each(?)),
      grouped AS MATERIALIZED (SELECT session,MIN(workspace) workspace,COUNT(*) n FROM members
        WHERE owner=? AND session IN (SELECT id FROM ids) GROUP BY session)
      SELECT c.id session,g.workspace,json_extract(c.value,'$.cwd') cwd,json_extract(c.value,'$.sshTarget') sshTarget FROM conversations c LEFT JOIN grouped g ON g.session=c.id
      WHERE c.owner=? AND c.id IN (SELECT id FROM ids) AND COALESCE(g.n,0)<=1`)
      .all(JSON.stringify(input.ids),ownerId(input.owner),ownerId(input.owner)):
    !!db.prepare(`SELECT 1 FROM conversations c JOIN publications p ON p.owner=c.owner WHERE c.owner=? AND c.id=? AND p.has_conversations=1`).get(ownerId(input.owner),input.sessionId)
}
