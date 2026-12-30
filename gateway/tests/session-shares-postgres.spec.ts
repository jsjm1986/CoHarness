/** PostgreSQL regression tests for sharing and governance. */
import { registerVisitor } from './link-visitor.ts'
import { ArtifactShares } from '../src/artifact-shares.ts'
import { artifactView } from '../src/artifact-view.ts'
import { FileDownloads, type ArtifactReceipt } from '../src/file-downloads.ts'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Duplex } from 'node:stream'
import { resolve } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { RuntimeId } from '../src/runtime-catalog.ts'
import type { PostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import { PostgresMaintenanceService } from '../src/postgres/maintenance-service.ts'
import { createPostgresPool, runMigrations, transaction } from '../src/postgres/database.ts'
import { postgresTestDatabaseUrl, provisionPostgresTestDatabase } from './postgres-test-database.mjs'

const databaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const describePg = databaseUrl === undefined ? describe.skip : describe

describePg('PostgreSQL session shares', () => {
  let database: Awaited<ReturnType<typeof provisionPostgresTestDatabase>> | undefined
  let pool: Pool | undefined
  const owners: Array<{
    organizationId: string
    runtimeId: RuntimeId
    userId: string
    publicId: number
    label: string
    context: PostgresRuntimeContext
    otherId: string
    otherPublicId: number
    projectId: string
    projectPublicId: number
    projectRuntimeId: RuntimeId
  }> = []
  beforeAll(async () => {
    database = await provisionPostgresTestDatabase(databaseUrl!)
    pool = createPostgresPool(database.url, { max: 2 })
    await runMigrations(pool, resolve(import.meta.dirname, '../deploy/postgres/migrations'))
    for (const organizationIndex of [0, 1]) {
      const slug = randomUUID()
      const organizationId = (
        await pool.query<{ id: string }>(
          "INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Session ownership') RETURNING id",
          [slug],
        )
      ).rows[0]!.id
      const user = (
        await pool.query<{ id: string; public_id: string }>(
          "INSERT INTO harness.users(organization_id,username,display_name,home_path) VALUES($1,'owner','Owner','/tmp/session-owner') RETURNING id,public_id",
          [organizationId],
        )
      ).rows[0]!
      const other = (
        await pool.query<{ id: string; public_id: string }>(
          "INSERT INTO harness.users(organization_id,username,display_name,home_path) VALUES($1,'participant','Participant','/tmp/participant') RETURNING id,public_id",
          [organizationId],
        )
      ).rows[0]!
      await pool.query(
        "INSERT INTO harness.memberships(organization_id,user_id,role,status) VALUES($1,$2,'member','active'),($1,$3,'member','active')",
        [organizationId, user.id, other.id],
      )
      await pool.query(
        "INSERT INTO harness.password_credentials(user_id,password_hash,must_change_password) VALUES($1,'fixture',false),($2,'fixture',false)",
        [user.id, other.id],
      )
      for (const computerIndex of organizationIndex === 0 ? [0, 1] : [0]) {
        const label = `organization-${organizationIndex}-computer-${computerIndex}`
        const nodeId = (
          await pool.query<{ id: string }>(
            'INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,$2) RETURNING id',
            [organizationId, label],
          )
        ).rows[0]!.id
        await pool.query(
          "INSERT INTO harness.node_user_accounts(organization_id,node_id,user_id,home_path) VALUES($1,$2,$3,'/tmp/session-owner')",
          [organizationId, nodeId, user.id],
        )
        await pool.query(
          'INSERT INTO harness.computer_use_permissions(organization_id,node_id,user_id,enabled) VALUES($1,$2,$3,true)',
          [organizationId, nodeId, user.id],
        )
        const runtimeId = (
          await pool.query<{ runtime_id: RuntimeId }>(
            `INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port,storage_layout)
          VALUES($1,$2,$3,$4,'isolated') RETURNING runtime_id`,
            [organizationId, user.id, nodeId, 48000 + computerIndex],
          )
        ).rows[0]!.runtime_id
        await pool.query(
          "INSERT INTO harness.node_user_accounts(organization_id,node_id,user_id,home_path) VALUES($1,$2,$3,'/tmp/participant')",
          [organizationId, nodeId, other.id],
        )
        await pool.query(
          'INSERT INTO harness.computer_use_permissions(organization_id,node_id,user_id,enabled) VALUES($1,$2,$3,true)',
          [organizationId, nodeId, other.id],
        )
        const project = (
          await pool.query<{ id: string; public_id: string }>(
            'INSERT INTO harness.projects(organization_id,name,created_by,owner_user_id) VALUES($1,$2,$3,$3) RETURNING id,public_id',
            [organizationId, label, user.id],
          )
        ).rows[0]!
        await pool.query(
          'INSERT INTO harness.project_mounts(organization_id,project_id,node_id,local_path,canonical_path) VALUES($1,$2,$3,$4,$4)',
          [organizationId, project.id, nodeId, `/tmp/project-${project.id}`],
        )
        await pool.query(
          "INSERT INTO harness.project_members(organization_id,project_id,user_id,access_mode) VALUES($1,$2,$3,'rw'),($1,$2,$4,'rw')",
          [organizationId, project.id, user.id, other.id],
        )
        const projectRuntimeId = (
          await pool.query<{ runtime_id: RuntimeId }>(
            'INSERT INTO harness.instances(organization_id,project_id,assigned_node_id,port) VALUES($1,$2,$3,$4) RETURNING runtime_id',
            [organizationId, project.id, nodeId, 49000 + computerIndex],
          )
        ).rows[0]!.runtime_id
        const context = { pool, organizationId, organizationSlug: slug, nodeId, nodeName: label }
        owners.push({
          organizationId,
          runtimeId,
          userId: user.id,
          publicId: Number(user.public_id),
          label,
          context,
          otherId: other.id,
          otherPublicId: Number(other.public_id),
          projectId: project.id,
          projectPublicId: Number(project.public_id),
          projectRuntimeId,
        })
      }
    }
  })
  afterAll(async () => {
    try { await pool?.end() } finally { await database?.drop() }
  })

  async function testCase(n = 0) {
    const o = owners[n]!
    const { PostgresSessionShareService } = await import('../src/session-shares.ts')
    const service = new PostgresSessionShareService(o.context)
    const user = {
      id: o.publicId,
      username: 'owner',
      displayName: 'Owner',
      role: 'user',
      status: 'active',
      mustChangePassword: false,
      homePath: '/tmp/session-owner',
      autoReviewEligible: false,
    } as const
    const peer = { ...user, id: o.otherPublicId, username: 'participant', displayName: 'Participant' }
    const input = {
      runtimeId: o.runtimeId,
      runtimeKind: 'user',
      sessionId: randomUUID(),
      audience: 'guest',
      mode: 'rw',
      ttlSeconds: 3600,
    } as const
    return { o, service, user, peer, input }
  }
  async function trackedDownloads(context: PostgresRuntimeContext) {
    const control = new PostgresMaintenanceService(context,30_000)
    const baseline = await control.currentWriteEpoch()
    const writes: string[] = []
    let active = 0
    const history = new FileDownloads(context,async operation => {
      active++
      try {
        const { verdict } = await control.writeGate(baseline)
        writes.push(verdict)
        if (verdict !== 'open') throw new Error('Download gate ' + verdict)
        return await operation()
      } finally {
        active--
      }
    })
    return { history,control,writes,active: () => active }
  }

  async function publishedDownload() {
    const { o,service,user,input } = await testCase()
    const { visitor,users } = await registerVisitor(o.context)
    const files = new ArtifactShares(o.context,1024)
    const ledger = await trackedDownloads(o.context)
    const policy = await service.getPolicy()
    const source = { scope:'personal',runtimeId:input.runtimeId,file:{ docId:'manual.bin' } }
    let bytes = 'one'
    const read = async () => new Response(bytes,{headers:{ 'content-disposition':"attachment; filename*=UTF-8''manual.bin" }})
    const link = await files.account(user,{ action:'create',source,audience:'guest',downloadable:true,ttlSeconds:3600 },policy,read)
    if (!('path' in link) || !link.path) throw new Error('Missing receipt')
    const credential = link.path.slice(3)
    const query = new URLSearchParams({ q:link.id })
    async function request() {
      const server = createServer()
      const chunks: Buffer[] = []
      const socket = new Duplex({
        read() { /* The test supplies one HTTP request. */ },
        write(data,_encoding,next) { chunks.push(Buffer.from(data)); next() },
      })
      const ready = new Promise<{ req: IncomingMessage; res: ServerResponse }>(resolve => {
        server.once('request',(req,res) => { resolve({ req,res }) })
      })
      server.emit('connection',socket)
      socket.push(`POST /a/${credential} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      const { req,res } = await ready
      const receipt: ArtifactReceipt = {}
      try {
        const allowed = await ledger.history.admit(req,res,new URL(req.url!, 'http://localhost'),
          { kind:visitor.kind,id:visitor.userId,username:visitor.username },'127.0.0.1',{ artifact:credential,receipt })
        expect(allowed).toBe(true)
      } catch (error) {
        socket.destroy()
        throw error
      }
      return { req,res,receipt,chunks,close:once(res,'close') }
    }
    return {
      ...ledger, context:o.context, request, users, visitor,
      async update(revision: number, value: string) {
        bytes = value
        await files.account(user,{ action:'update',source,id:link.id,revision },policy,read)
      },
      open: () => files.open(credential,visitor,null,true),
      list: async () => (await ledger.history.list(query)).items,
      other: async () => (await (await trackedDownloads(owners[2]!.context)).history.list(query)).items,
    }
  }

  it('tracks each download write until its SQL settles without counting the open response', async () => {
    const file = await publishedDownload()
    const pending = await file.request()
    const [row] = await file.list()
    try {
      await transaction(file.context.pool, async lock => {
        const held = await lock.query('SELECT id FROM harness.file_downloads WHERE organization_id=$1 AND id=$2 FOR UPDATE',
          [file.context.organizationId,row!.id])
        expect(held.rowCount).toBe(1)
        expect(file.writes).toEqual(['open'])
        expect(file.active()).toBe(0)
        artifactView(pending.req,pending.res,await file.open(),new URLSearchParams('download=1'),undefined,undefined,pending.receipt)
        await pending.close
        await expect.poll(() => file.writes.length).toBe(2)
        expect(file.active()).toBe(1)
      })
    } finally {
      if (!pending.res.writableEnded) pending.res.destroy()
    }
    await expect.poll(() => file.active()).toBe(0)
    expect(file.writes).toEqual(['open','open'])
    expect(await file.list()).toMatchObject([{ status:'sent',revisionAt:'sent' }])
  })

  it('blocks a late download completion and new admissions during maintenance', async () => {
    const file = await publishedDownload()
    const pending = await file.request()
    const selected = await file.open()
    await file.control.enterMaintenance(null,'download test')
    try {
      artifactView(pending.req,pending.res,selected,new URLSearchParams('download=1'),undefined,undefined,pending.receipt)
      await pending.close
      await expect.poll(async () => file.writes.length >= 2 || (await file.list())[0]?.status !== 'started').toBe(true)
      expect(file.writes).toEqual(['open','maintenance'])
      expect(await file.list()).toMatchObject([{ status:'started',revisionAt:'requested',scope:null }])
      await expect(file.request()).rejects.toThrow('Download gate maintenance')
      expect(file.active()).toBe(0)
      expect(await file.list()).toHaveLength(1)
    } finally {
      await file.control.exitMaintenance(null)
    }
  })

  it('records the bytes selected between admission and completion even when the link advances twice', async () => {
    const file = await publishedDownload()
    const first = await file.request()
    expect(await file.list()).toMatchObject([{ status:'started',revision:1,scope:null }])
    await file.update(1,'two')
    const selected = await file.open()
    expect(selected).toMatchObject({ revision:2,content:Buffer.from('two') })
    await file.update(2,'')
    const second = await file.request()
    const form = new URLSearchParams('download=1')
    artifactView(second.req,second.res,await file.open(),form,undefined,undefined,second.receipt)
    await second.close
    artifactView(first.req,first.res,selected,form,undefined,undefined,first.receipt)
    await first.close
    expect(Buffer.concat(first.chunks).toString()).toMatch(/\r\n\r\ntwo$/u)
    expect(Buffer.concat(second.chunks).toString()).toMatch(/content-length: 0/iu)
    expect((await file.users.directory(file.visitor.userId,null,'')).visits.map(row => row.revision)).toEqual([3,2])
    await expect.poll(async () => (await file.list()).map(row => row.status)).toEqual(['sent','sent'])
    expect(await file.list()).toMatchObject([
      { revision:3,revisionAt:'sent',resource:'manual.bin',scope:'personal' },
      { revision:2,revisionAt:'sent',resource:'manual.bin',scope:'personal' },
    ])
    expect(await file.other()).toEqual([])
  })

  it('keeps request revisions for incomplete transfers, denied access and legacy sent rows', async () => {
    const file = await publishedDownload()
    const failed = await file.request()
    const aborted = await file.request()
    const denied = await file.request()
    const pending = await file.request()
    await file.update(1,'two')
    failed.res.writeHead(204).end()
    aborted.res.destroy()
    artifactView(denied.req,denied.res,'passcode',new URLSearchParams('download=1'),undefined,undefined,denied.receipt)
    await Promise.all([failed.close,aborted.close,denied.close])
    await expect.poll(async () => (await file.list()).map(row => row.status)).toEqual(['started','denied','interrupted','failed'])
    const [row] = await file.list()
    pending.res.writeHead(403).end()
    await pending.close
    await expect.poll(async () => (await file.list())[0]?.status).toBe('denied')
    // A historical writer saved only the HTTP outcome after admission.
    await owners[0]!.context.pool.query(`UPDATE harness.file_downloads SET status='sent',http_status=200
      WHERE organization_id=$1 AND id=$2`,[owners[0]!.organizationId,row!.id])
    expect(await file.list()).toMatchObject(['sent','denied','interrupted','failed'].map(status => ({
      status,revision:1,scope:null,revisionAt:'requested',
    })))
  })

  it('records each delivery once, rejects disabled preflights and keeps document previews available', async () => {
    const { o, service, user } = await testCase()
    const { history: downloads } = await trackedDownloads(o.context)
    const viewer = { kind: 'internal', id: o.userId, username: user.username } as const
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      void downloads.admit(req, res, url, viewer, '127.0.0.1').then(allowed => {
        if (allowed) res.end('report')
      }).catch(() => res.writeHead(500).end())
    })
    server.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected TCP address')
      const path = `http://127.0.0.1:${address.port}/api/documents/content?id=report.pdf&token=private`
      const query = new URLSearchParams({ q: 'report.pdf' })
      expect((await fetch(path, { method: 'HEAD' })).status).toBe(200)
      expect(await (await fetch(path)).text()).toBe('report')
      await expect.poll(async () => (await downloads.list(query)).items).toMatchObject([
        { status: 'sent', httpStatus: 200, resource: 'report.pdf', username: viewer.username },
      ])
      await service.updatePolicy(user.id, { allowDownloads: false })
      expect((await fetch(path, { method: 'HEAD' })).status).toBe(403)
      expect((await fetch(path)).status).toBe(403)
      expect(await (await fetch(path + '&inline=1')).text()).toBe('report')
      const base = new URL(path).origin
      const review = base + '/admin/api/deployment/project-content-migrations/7/retirement?review=' + randomUUID()
      const archive = base + '/admin/api/archives/records/' + randomUUID() + '/export'
      expect((await fetch(review)).status).toBe(200)
      expect((await fetch(review + '&download=1')).status).toBe(403)
      expect((await fetch(archive)).status).toBe(403)
      const admin = await downloads.list(new URLSearchParams({ q: 'admin' }))
      expect(admin.items.map(row => [row.source, row.status])).toEqual([['session', 'denied'], ['document', 'denied']])
      const { items } = await downloads.list(query)
      expect(items.map(row => row.status)).toEqual(['denied', 'denied', 'sent'])
      expect(JSON.stringify(items)).not.toContain('private')
      expect((await (await trackedDownloads(owners[2]!.context)).history.list(query)).items).toEqual([])
    } finally {
      server.close()
      await service.updatePolicy(user.id, { allowDownloads: true })
    }
  })
  it('disables original downloads independently and never revives a withdrawn session or artifact', async () => {
    const { o, service, user, input } = await testCase()
    const { visitor } = await registerVisitor(o.context)
    const files = new ArtifactShares(o.context, 1024)
    const source = { scope: 'personal', runtimeId: o.runtimeId, file: { docId: 'data.csv' } }
    const create = { action: 'create', source, audience: 'guest', downloadable: true, ttlSeconds: 3600 }
    const read = async () => new Response('one,two', { headers: { 'content-disposition': "attachment; filename*=UTF-8''data.csv" } })
    const initial = await service.getPolicy()
    const link = await files.account(user, create, initial, read)
    if (!('path' in link) || !link.path) throw new Error('Missing receipt')
    const key = link.path.slice(3)
    const binary = await files.account(user, { ...create, source: { ...source, file: { docId: 'data.bin' } } }, initial,
      async () => new Response('bytes', { headers: { 'content-disposition': "attachment; filename*=UTF-8''data.bin" } }))
    if (!('path' in binary) || !binary.path) throw new Error('Missing binary receipt')
    const chat = await service.createShare(user, input)
    const guest = await service.redeemGuest(chat.token, { visitor })
    await service.updatePolicy(user.id, { allowDownloads: false })
    expect(await files.open(binary.path.slice(3), visitor, null, false)).toBe('unavailable')
    const counter = await o.context.pool.query('SELECT access_count FROM harness.artifact_shares WHERE id=$1', [binary.id])
    expect(Number(counter.rows[0].access_count)).toBe(0)
    expect(await files.open(key, visitor, null, true)).toBe('unavailable')
    expect(await files.open(key, visitor, null, false)).toMatchObject({ downloadable: false })
    await expect(files.account(user, create, initial, read)).rejects.toMatchObject({ status: 403 })
    expect(await service.authenticateGuestCookie(guest.cookieToken)).not.toBeNull()
    await service.updatePolicy(user.id, { enabled: false })
    expect(await files.open(key, visitor, null, false)).toBe('unavailable')
    expect(await service.authenticateGuestCookie(guest.cookieToken)).toBeNull()
    await service.updatePolicy(user.id, { enabled: true, allowDownloads: true })
    expect(await files.open(key, visitor, null, true)).toBe('unavailable')
    expect(await service.inspectToken(chat.token)).toMatchObject({ status: 'revoked' })
  })
  it('records a binary landing page without returning the file until download', async () => {
    const { o,service,user,input } = await testCase()
    const { visitor,users } = await registerVisitor(o.context)
    const files = new ArtifactShares(o.context,64)
    const policy = await service.getPolicy()
    for (const body of ['original','']) {
      const source = { scope:'personal',runtimeId:input.runtimeId,file:{ docId:'manual.bin' } }
      const receipt = await files.account(user,{ action:'create',source,audience:'guest',downloadable:true,ttlSeconds:3600 },
        policy,async () => new Response(body,{ headers:{ 'content-disposition':"attachment; filename*=UTF-8''manual.bin" } }))
      if (!('path' in receipt) || !receipt.path) throw new Error('Missing receipt')
      const token = receipt.path.slice(3)
      const page = await files.open(token,visitor,null,false)
      if (typeof page === 'string') throw new Error(page)
      expect(page).toMatchObject({ content:null,downloadable:true,revision:1 })
      expect(await files.open(token,visitor,null,false,page.watch)).toBe('unchanged')
      expect(await files.open(token,visitor,null,true)).toMatchObject({ content:Buffer.from(body),revision:1 })
      expect(await files.revoke(user,receipt.id)).toBe(true)
      expect(await files.open(token,visitor,null,true)).toBe('unavailable')
    }
    const history = await users.directory(visitor.userId,null,'')
    expect(history.visits.map(row => row.action).sort()).toEqual(['download','download','view','view'])
  })
  it('defers repeated transfers at capacity and admits only the actual downloaded size', async () => {
    const { o,service,user,input } = await testCase(2)
    const files = new ArtifactShares(o.context,64)
    const policy = await service.getPolicy()
    const source = { scope:'personal',runtimeId:input.runtimeId,file:{ docId:'report.txt' } }
    const methods: string[] = []
    let version = 1
    const read = async (size: number, method = 'GET', metadata: Record<string,string> = {}) => {
      methods.push(method)
      return new Response(method === 'HEAD' ? null : 'x'.repeat(size),{ headers:{
        'content-disposition':"attachment; filename*=UTF-8''report.txt",
        'x-dsh-document-identity':Buffer.from(JSON.stringify({
          incarnationId:'a'.repeat(64),revision:version,origin:'upload' })).toString('base64url'),
        ...metadata,
      } })
    }
    const publish = async (follow: boolean) => {
      const receipt = await files.account(user,{ action:'create',source,audience:'guest',downloadable:true,ttlSeconds:3600,follow },
        policy,() => read(follow ? 16 : 48))
      if (!('path' in receipt) || !receipt.path) throw new Error('Missing receipt')
      return receipt.id
    }
    const fixed: string[] = []
    for (let i = 0; i < 10; i++) fixed.push(await publish(false))
    const id = await publish(true)
    const sync = async (metadata: Record<string,string>, expected: string[]) => {
      methods.length = 0
      await files.sync(async (_actor,_location,_path,method) => read(48,method,method === 'HEAD' ? metadata : {}),new AbortController().signal)
      expect(methods).toEqual(expected)
      return (await o.context.pool.query(
        'SELECT revision,sync_issue,octet_length(content) AS size,xmin::text AS written FROM harness.artifact_shares WHERE id=$1',[id])).rows[0]
    }
    const full = { 'content-length':'48' }
    version++
    const first = await sync(full,['HEAD','GET'])
    expect(first).toMatchObject({ revision:1,size:16,sync_issue:'retry' })
    expect(await sync(full,['HEAD'])).toEqual(first)
    const unreliableHeaders: Record<string, string>[] = [{}, { 'content-length':'4e1' }, { ...full,'content-encoding':'gzip' },
      { ...full,'content-range':'bytes 0-47/64' }, { 'content-length':'1' }]
    for (const metadata of unreliableHeaders) {
      expect(await sync(metadata,['HEAD','GET'])).toEqual(first)
    }
    // A concurrent observer can clear the retry while the transfer is in progress.
    let cleared = 0
    await files.sync(async (_actor,_location,_path,method) => {
      if (method === 'GET') {
        const update = await o.context.pool.query("UPDATE harness.artifact_shares SET sync_issue=NULL WHERE id=$1 AND sync_issue='retry'",[id])
        cleared += update.rowCount ?? 0
      }
      return read(48,method)
    },new AbortController().signal)
    expect(cleared).toBe(1)
    expect(await sync(full,['HEAD'])).toMatchObject({ revision:1,size:16,sync_issue:'retry' })
    await files.sync(async () => {
      await o.context.pool.query("UPDATE harness.artifact_shares SET sync_issue=NULL WHERE id=$1",[id])
      return new Response(null,{ status:503 })
    },new AbortController().signal)
    expect(await sync(full,['HEAD'])).toMatchObject({ revision:1,size:16,sync_issue:'retry' })
    expect(await files.revoke(user,fixed.shift()!)).toBe(true)
    expect(await sync(full,['HEAD','GET'])).toMatchObject({ revision:2,size:48,sync_issue:null })
    expect(await sync(full,['HEAD'])).toMatchObject({ revision:2,size:48,sync_issue:null })
    for (const key of [...fixed,id]) expect(await files.revoke(user,key)).toBe(true)
  })
  it('continues past a locked retry and freezes a confirmed missing source during shutdown', async () => {
    const { o,service,user,input } = await testCase(2)
    if (!database) throw new Error('Missing private database')
    const policy = await service.getPolicy()
    const files = new ArtifactShares(o.context,64)
    const attachment = (version: number, method = 'GET') => new Response(method === 'HEAD' ? null : 'v' + version,{ headers:{
      'content-disposition':"attachment; filename*=UTF-8''source.txt",
      'x-dsh-document-identity':Buffer.from(JSON.stringify({
        incarnationId:'a'.repeat(64),revision:version,origin:'upload' })).toString('base64url'),
    } })
    const publish = async (docId: string) => {
      const source = { scope:'personal',runtimeId:input.runtimeId,file:{ docId } }
      const receipt = await files.account(user,{ action:'create',source,audience:'guest',downloadable:true,ttlSeconds:3600,follow:true },
        policy,async () => attachment(1))
      if (!('path' in receipt) || !receipt.path) throw new Error('Missing receipt')
      return { id:receipt.id,docId }
    }
    const pair = [await publish('a'),await publish('b')].sort((a,b) => a.id < b.id ? -1 : 1)
    const [first,second] = pair
    if (!first || !second) throw new Error('Missing test link')
    const state = async () => (await o.context.pool.query(
      'SELECT revision,sync_issue,follow_source IS NOT NULL AS following FROM harness.artifact_shares WHERE id=ANY($1) ORDER BY id',
      [pair.map(link => link.id)])).rows
    await o.context.pool.query("UPDATE harness.artifact_shares SET sync_issue='retry' WHERE id=$1",[first.id])
    const blocker = await o.context.pool.connect()
    const short = createPostgresPool(database.url,{ max:1,lock_timeout:150 })
    const queries = vi.spyOn(short,'query')
    const requests: string[] = []
    try {
      await blocker.query('BEGIN')
      await blocker.query('SELECT id FROM harness.artifact_shares WHERE id=$1 FOR UPDATE',[first.id])
      await new ArtifactShares({ ...o.context,pool:short },64).sync(async (_account,location,_path,method) => {
        if (!('docId' in location.file)) throw new Error('Missing document id')
        requests.push(method + ' ' + location.file.docId)
        return attachment(location.file.docId === first.docId ? 1 : 2,method)
      },new AbortController().signal)
      const interrupted = new AbortController()
      const supervised = new ArtifactShares({ ...o.context,pool:short },64)
      await expect(supervised.sync(async () => {
        interrupted.abort()
        return new Response(null,{ status:410 })
      },interrupted.signal)).rejects.toThrow('missing source (55P03)')
      const checked: string[] = []
      await expect(supervised.sync(async (_account,location,_path,method) => {
        if (!('docId' in location.file)) throw new Error('Missing document id')
        checked.push(method + ' ' + location.file.docId)
        if (location.file.docId === first.docId) await blocker.query('LOCK TABLE harness.artifact_shares IN ACCESS EXCLUSIVE MODE NOWAIT')
        const response = attachment(2,method)
        response.headers.set('content-length','2')
        return response
      },new AbortController().signal)).rejects.toThrow('capacity check (55P03)')
      expect(checked).toEqual(['HEAD ' + first.docId,'HEAD ' + second.docId])
      for (const status of [410,503]) {
        await blocker.query('ROLLBACK')
        await blocker.query('BEGIN')
        const attempted: string[] = []
        queries.mockClear()
        const interruptedWrite = supervised.sync(async (_account,location,_path,method) => {
          if (!('docId' in location.file)) throw new Error('Missing document id')
          attempted.push(method + ' ' + location.file.docId)
          await blocker.query('LOCK TABLE harness.artifact_shares IN ACCESS EXCLUSIVE MODE NOWAIT')
          return new Response(null,{ status })
        },new AbortController().signal)
        if (status === 410) {
          await expect(interruptedWrite).rejects.toThrow('missing source (55P03), batch stopped (55P03)')
        } else {
          await expect(interruptedWrite).rejects.toMatchObject({ code:'55P03' })
        }
        expect(attempted).toEqual(['HEAD ' + first.docId])
        const calls: readonly (readonly unknown[])[] = queries.mock.calls
        const writes = calls.flatMap(([sql,args]) =>
          typeof sql === 'string' && sql.includes('UPDATE harness.artifact_shares') && Array.isArray(args) && args[0] === first.id
            ? [args[4]] : [])
        expect(writes).toEqual(status === 410 ? ['missing','retry'] : ['retry'])
      }
    } finally {
      queries.mockRestore()
      try { await blocker.query('ROLLBACK') } finally { blocker.release(); await short.end() }
    }
    expect(requests).toEqual(['HEAD ' + first.docId,'HEAD ' + second.docId,'GET ' + second.docId])
    const published = { revision:2,sync_issue:null,following:true }
    expect(await state()).toEqual([{ revision:1,sync_issue:'retry',following:true },published])
    const stop = new AbortController()
    await files.sync(async () => {
      stop.abort()
      return new Response(null,{ status:410 })
    },stop.signal)
    expect(await state()).toEqual([{ revision:1,sync_issue:'missing',following:false },published])
    for (const link of pair) expect(await files.revoke(user,link.id)).toBe(true)
  })

  it('pins bytes, rejects stale updates and removes the published copy on withdrawal', async () => {
    const { o,service,user,input,peer } = await testCase()
    const files = new ArtifactShares(o.context,1024)
    const { visitor,users } = await registerVisitor(o.context)
    const policy = await service.getPolicy()
    const source = { scope:'personal',runtimeId:input.runtimeId,file:{ docId:'report.html' } }
    const create = { action:'create',source,audience:'guest',downloadable:false,ttlSeconds:3600 }
    let bytes = '<b>v1</b>'
    const read = async (path: string) => {
      expect(path).toBe('/api/documents/scope/content?id=report.html&scope=personal&dshNode=' + o.context.nodeId)
      return new Response(bytes,{headers:{ 'content-disposition':"attachment; filename*=UTF-8''report.html" }})
    }
    await expect(files.account(peer,create,policy,read)).rejects.toMatchObject({status:403})
    const link = await files.account(user,create,policy,read)
    if (!('path' in link) || !link.path) throw new Error('Missing receipt')
    const token = link.path.slice(3)
    bytes = '<b>v2</b>'
    expect(await files.open(token,visitor,null,false)).toMatchObject({content:Buffer.from('<b>v1</b>'),revision:1})
    expect(await files.open(token,visitor,null,true)).toBe('unavailable')
    const update = {action:'update',source,id:link.id,revision:1}
    await files.account(user,update,policy,read)
    await expect(files.account(user,update,policy,read)).rejects.toMatchObject({status:409})
    expect(await files.open(token,visitor,null,false)).toMatchObject({content:Buffer.from(bytes),revision:2})
    const directory = await users.directory(visitor.userId,null,'')
    expect(directory.visits.map(row => row.revision)).toEqual([2,1])
    expect(JSON.stringify(directory)).not.toContain(token)
    expect(await files.revoke(peer,link.id)).toBe(false)
    expect(await files.revoke(user,link.id)).toBe(true)
    expect(await files.open(token,visitor,null,false)).toBe('unavailable')
    expect((await o.context.pool.query('SELECT content FROM harness.artifact_shares WHERE id=$1',[link.id])).rows[0].content).toBeNull()
  })
  it.each(['personal','project'])('follows one %s link, pins its sibling and stops late writes', async kind => {
    const { o,service,user,peer } = await testCase()
    const { visitor,users } = await registerVisitor(o.context)
    const files = new ArtifactShares(o.context,1024)
    const document = kind === 'personal'
    const source = document ? {scope:'personal',runtimeId:o.runtimeId,file:{docId:'report.html'}}
      : {scope:'project:' + o.projectPublicId,runtimeId:o.projectRuntimeId,file:{sessionId:'chat',path:'work/report.html'}}
    const policy = await service.getPolicy()
    const create = { action:'create',source,audience:'guest',ttlSeconds:3600,downloadable:true }
    let version = 1, bytes = 'start', identity = 'a'.repeat(64), reads = 0
    const read = async (method = 'GET') => {
      if (method === 'GET') reads++
      const headers = new Headers({'content-disposition':"attachment; filename*=UTF-8''report.html"})
      if (document) headers.set('x-dsh-document-identity',Buffer.from(JSON.stringify({
        incarnationId:identity,revision:version,origin:'upload' })).toString('base64url'))
      else {
        headers.set('x-dsh-workspace-source',identity)
        headers.set('x-dsh-workspace-version',String(version).padStart(64,'0'))
      }
      return new Response(method === 'HEAD' ? null : bytes,{headers})
    }
    const signal = new AbortController().signal
    const publish = async (follow: boolean) => {
      const row = await files.account(user,{ ...create,follow },policy,() => read())
      if (!('path' in row) || !row.path) throw new Error('Missing publication receipt')
      return {id:row.id,token:row.path.slice(3)}
    }
    const probes: { id: number; location: unknown; method: string }[] = []
    const sync = () => files.sync(async (id,location,_path,method) => {
      probes.push({id,location,method})
      return read(method)
    },signal)
    const pin = await publish(false), live = await publish(true)
    const before = await files.open(live.token,visitor,null,false)
    if (typeof before === 'string') throw new Error(before)
    await sync()
    expect(probes).toEqual([{id:user.id,location:source,method:'HEAD'}])
    expect(reads).toBe(2)
    expect(await files.open(live.token,visitor,null,false,before.watch)).toBe('unchanged')
    expect((await users.directory(visitor.userId,null,'')).visits).toHaveLength(1)
    version++
    bytes = 'release'
    let otherNodeReads = 0
    await new ArtifactShares(owners[1]!.context,1024).sync(async () => {
      otherNodeReads++
      return new Response(null,{status:503})
    },signal)
    expect(otherNodeReads).toBe(0)
    await sync()
    expect(probes.slice(1)).toEqual(['HEAD','GET'].map(method => ({id:user.id,location:source,method})))
    expect(await files.open(live.token,visitor,null,false,before.watch)).toBe('changed')
    expect(await files.open(live.token,visitor,null,true)).toMatchObject({revision:2,content:Buffer.from('release')})
    expect(await files.open(pin.token,visitor,null,false)).toMatchObject({revision:1,content:Buffer.from('start')})
    version++
    await sync()
    expect(await files.open(live.token,visitor,null,false)).toMatchObject({revision:2})
    const freeze = {action:'freeze',id:live.id}
    await expect(files.account(peer,freeze,policy,() => read())).rejects.toMatchObject({status:409})
    version++
    bytes = 'private'
    await files.sync(async (_id,_location,_path,method) => {
      if (method === 'GET') await files.account(user,freeze,policy,() => { throw new Error('freeze reads no content') })
      return read(method)
    },signal)
    expect(await files.open(live.token,visitor,null,false)).toMatchObject({revision:2,following:false,content:Buffer.from('release')})
    const enable = {action:'update',source,id:live.id,revision:2,follow:true}
    await files.account(user,enable,policy,() => read())
    expect(await files.open(live.token,visitor,null,false)).toMatchObject({revision:3,following:true,content:Buffer.from('private')})
    await files.sync(async () => new Response(null,{status:503}),signal)
    expect(await files.open(live.token,visitor,null,false)).toMatchObject({revision:3,issue:'retry'})
    version++
    bytes = 'replacement'
    identity = 'b'.repeat(64)
    await sync()
    expect(await files.open(live.token,visitor,null,false)).toMatchObject({revision:3,following:false,issue:'missing',content:Buffer.from('private')})
    await files.account(user,{...enable,revision:3},policy,() => read())
    version++
    await files.sync(async (_id,_location,_path,method) => {
      if (method === 'GET') await files.revoke(user,live.id)
      return read(method)
    },signal)
    expect(await files.open(live.token,visitor,null,false)).toBe('unavailable')
    expect((await o.context.pool.query('SELECT content,follow_source FROM harness.artifact_shares WHERE id=$1',[live.id])).rows[0])
      .toEqual({content:null,follow_source:null})
    await files.revoke(user,pin.id)
  })

  it('expires visitor logins and published bytes while retaining activity for deleted content', async () => {
    const { o, service, user, input } = await testCase()
    const { users, visitor, token } = await registerVisitor(o.context)
    const files = new ArtifactShares(o.context, 1024)
    const source = { scope: 'personal', runtimeId: input.runtimeId, file: { docId: 'data.bin' } }
    const receipt = await files.account(user, {
      action: 'create', source, audience: 'guest', downloadable: true, ttlSeconds: 3600,
    }, await service.getPolicy(), async () => new Response('sample', {
      headers: { 'content-disposition': "attachment; filename*=UTF-8''data.bin" },
    }))
    if (!('path' in receipt) || !receipt.path) throw new Error('Missing receipt')
    const key = receipt.path.slice(3)
    expect(await files.open(key, visitor, null, true)).toMatchObject({ content: Buffer.from('sample') })
    await o.context.pool.query('UPDATE harness.artifact_shares SET expires_at=now() WHERE id=$1', [receipt.id])
    expect(await files.open(key, visitor, null, true)).toBe('unavailable')
    await files.purgeExpired()
    expect((await o.context.pool.query('SELECT content FROM harness.artifact_shares WHERE id=$1', [receipt.id])).rows[0].content).toBeNull()
    await o.context.pool.query('UPDATE harness.external_sessions SET expires_at=now() WHERE user_id=$1', [visitor.userId])
    await users.purgeExpired()
    expect(await users.resolve(undefined, token)).toBeUndefined()
    expect((await users.directory(visitor.userId, null, visitor.username)).visits)
      .toMatchObject([{ action: 'download', title: 'data.bin', username: visitor.username }])
  })
  it('explains expiry without a share cookie only to the login that entered this link', async () => {
    const { o, service, user, input } = await testCase()
    const { users, visitor, form } = await registerVisitor(o.context)
    const grant = await service.createShare(user, input)
    const sibling = await service.createShare(user, input)
    const id = grant.share.id
    const guest = await service.redeemGuest(grant.token, { visitor })
    expect(await service.denialReason(id, { login: visitor })).toBe('not-found')
    await o.context.pool.query('UPDATE harness.session_shares SET expires_at=now() WHERE id IN ($1,$2)', [id, sibling.share.id])
    expect(await service.denialReason(id, { login: visitor })).toBe('expired')
    expect(await service.denialReason(sibling.share.id, { login: visitor })).toBe('not-found')
    const stranger = await registerVisitor(o.context)
    expect(await service.denialReason(id, { login: stranger.visitor })).toBe('not-found')
    expect(await service.denialReason(id, { guestCookie: guest.cookieToken })).toBe('expired')
    expect(await service.authenticateGuestCookie(guest.cookieToken)).toBeNull()
    expect(await service.denialReason(id, {})).toBe('not-found')
    form.set('identity', 'login')
    const fresh = await users.signIn(form, '127.0.0.1')
    if (typeof fresh === 'string') throw new Error(fresh)
    const other = await users.resolve(undefined, fresh.token)
    expect(other?.userId).toBe(visitor.userId)
    expect(await service.denialReason(id, { login: other })).toBe('not-found')
    await service.revokeGuestCookie(guest.cookieToken)
    expect(await service.denialReason(id, { login: visitor })).toBe('not-found')
    expect((await users.directory(visitor.userId, null, '')).visits).toHaveLength(1)
  })
  it('binds collaboration to registration and rejects the old session after account reactivation', async () => {
    const { o,service,user,input } = await testCase()
    const { users,visitor,token,form } = await registerVisitor(o.context)
    const grant = await service.createShare(user,input)
    const guest = await service.redeemGuest(grant.token,{ visitor })
    await service.authenticateGuestCookie(guest.cookieToken)
    await service.authenticateShare({ shareId:grant.share.id,guestCookie:guest.cookieToken })
    expect((await service.listForSession(user,input.runtimeId,input.sessionId))[0]?.accessCount).toBe(1)
    await users.setEnabled(visitor.userId,false)
    expect(await service.denialReason(grant.share.id, { guestCookie: guest.cookieToken })).toBe('viewer-disabled')
    expect(await service.denialReason(grant.share.id, { guestCookie: 'mismatch' })).toBe('not-found')
    expect(await service.authenticateGuestCookie(guest.cookieToken)).toBeNull()
    await users.setEnabled(visitor.userId,true)
    expect(await users.resolve(undefined,token)).toBeUndefined()
    form.set('identity','login')
    const fresh = await users.signIn(form,'127.0.0.1')
    expect(fresh).toMatchObject({userId:visitor.userId,register:false})
    expect(await service.authenticateGuestCookie(guest.cookieToken)).toBeNull()
  })
  it('personal guest and project named share, normal revocation', async () => {
    const { o, service, user, peer, input } = await testCase()
    const a = await service.createShare(user, input)
    const { visitor } = await registerVisitor(o.context)
    const opened = await service.redeemGuest(a.token, { visitor })
    expect((await service.authenticateGuestCookie(opened.cookieToken))?.actorDisplayName).toBe('external/' + visitor.username)
    await service.revokeShare(user, a.share.id)
    expect(await service.authenticateGuestCookie(opened.cookieToken)).toBeNull()
    const b = await service.createShare(user, {
      ...input,
      runtimeId: o.projectRuntimeId,
      projectId: o.projectPublicId,
      runtimeKind: 'project',
      audience: 'user',
      targetUserId: peer.id,
    })
    expect((await service.redeemNamedUser(b.token, peer)).shareId).toBe(b.share.id)
    expect((await service.authenticateShare({ shareId: b.share.id, loggedInUser: peer }))?.actorUserId).toBe(peer.id)
    await service.revokeShare(user, b.share.id)
    expect(await service.denialReason(b.share.id, { account: peer.id })).toBe('revoked')
    expect(await service.denialReason(b.share.id, { account: user.id })).toBe('not-found')
    expect(await service.authenticateShare({ shareId: b.share.id, loggedInUser: peer })).toBeNull()
  })
  it.each([1, 100, 101])('revokes all %i grants without touching another session', async count => {
    const { service, user, input } = await testCase()
    const other = await service.createShare(user, { ...input, sessionId: randomUUID() })
    const first = await service.createShare(user, input)
    const visitor = await service.redeemGuest(first.token, { visitor: (await registerVisitor(owners[0]!.context)).visitor })
    for (let i = 1; i < count; i++) await service.createShare(user, input)
    expect(await service.listForSession(user, input.runtimeId, input.sessionId)).toHaveLength(Math.min(100, count))
    const ids = await service.revokeAllForSession(user, input.runtimeId, input.sessionId)
    expect(ids).toHaveLength(count)
    expect(ids).toContain(first.share.id)
    expect(await service.authenticateGuestCookie(visitor.cookieToken)).toBeNull()
    expect(await service.revokeAllForSession(user, input.runtimeId, input.sessionId)).toEqual([])
    expect((await service.listActiveSessionSummary(user, input.runtimeId)).sessions[input.sessionId]).toBeUndefined()
    expect((await service.inspectToken(other.token)).status).toBe('active')
  })
  it('initial admin policy change notifies other gateways', async () => {
    const { o, service, user, input } = await testCase(2)
    await pool!.query("UPDATE harness.memberships SET role='admin' WHERE user_id=$1", [o.userId])
    const grant = await service.createShare(user, input)
    const opened = await service.redeemGuest(grant.token, { visitor: (await registerVisitor(o.context)).visitor })
    const revision = async () =>
      Number(
        (await pool!.query('SELECT access_revision FROM harness.organizations WHERE id=$1', [o.organizationId])).rows[0]
          .access_revision,
      )
    const before = await revision()
    await service.updatePolicy(user.id, { allowGuestLinks: false })
    const after = await revision()
    expect(await service.authenticateGuestCookie(opened.cookieToken)).toBeNull()
    await service.updatePolicy(user.id, { allowPersonalShares: false })
    const later = await revision()
    expect(later).toBeGreaterThan(after)
    const notifications = await pool!.query(
      `SELECT payload FROM harness.outbox WHERE organization_id=$1 AND topic='access.invalidate'
         AND (payload->>'revision')::bigint=$2`, [o.organizationId, after],
    )
    expect(notifications.rows[0]?.payload.subjects).toContainEqual({ sharePolicy: true })
    expect(after).toBeGreaterThan(before)
  })
  it('read-only project member can see the count but has no revocable items', async () => {
    const { o, service, user, input, peer } = await testCase(1)
    await service.createShare(user, {
      ...input,
      runtimeId: o.projectRuntimeId,
      runtimeKind: 'project',
      projectId: o.projectPublicId,
    })
    await pool!.query("UPDATE harness.project_members SET access_mode='ro' WHERE user_id=$1 AND project_id=$2", [
      o.otherId,
      o.projectId,
    ])
    const count = (await service.listActiveSessionSummary(peer, o.projectRuntimeId)).sessions[input.sessionId]?.count
    const items = await service.listForSession(peer, o.projectRuntimeId, input.sessionId)
    expect((await service.listActiveSessionSummary(peer, o.projectRuntimeId)).sessions[input.sessionId]?.canRevokeAll).toBe(false)
    expect(count).toBe(1)
    expect(items.length).toBe(0)
  })
  it('independent policy fields survive two concurrent partial writes', async () => {
    const { o, service, user } = await testCase(0)
    await pool!.query("UPDATE harness.memberships SET role='admin' WHERE user_id=$1", [o.userId])
    const original = await service.updatePolicy(user.id, { allowGuestLinks: true, allowRwShares: true })
    await Promise.all([
      service.updatePolicy(user.id, { allowGuestLinks: false }),
      service.updatePolicy(user.id, { allowRwShares: false }),
    ])
    const policy = await service.getPolicy()
    await expect(service.updatePolicy(user.id, {
      expectedUpdatedAt: original.updatedAt!, allowGuestLinks: true,
    })).rejects.toMatchObject({ status: 409 })
    await expect(service.updatePolicy(user.id, { expectedUpdatedAt: null, enabled: false })).rejects.toMatchObject({ status: 409 })
    expect(await service.getPolicy()).toEqual(policy)
    await service.updatePolicy(user.id, { expectedUpdatedAt: policy.updatedAt!, allowGuestLinks: true, allowRwShares: true })
    expect([policy.allowGuestLinks, policy.allowRwShares]).toEqual([false, false])
  })
  it('read-write project member sees a grant they cannot revoke', async () => {
    const { o, service, user, input, peer } = await testCase(0)
    await pool!.query("UPDATE harness.memberships SET role='member' WHERE user_id=$1", [o.userId])
    const project = {
      ...input,
      runtimeId: o.projectRuntimeId,
      runtimeKind: 'project' as const,
      projectId: o.projectPublicId,
      audience: 'user' as const,
      mode: 'ro' as const,
      targetUserId: peer.id,
    }
    const shared = await service.createShare(user, project)
    const items = await service.listForSession(peer, o.projectRuntimeId, input.sessionId)
    await expect(service.revokeShare(peer, shared.share.id)).rejects.toMatchObject({ status: 403 })
    await expect(service.revokeAllForSession(peer, o.projectRuntimeId, input.sessionId)).rejects.toMatchObject({ status: 403 })
    expect(items[0]?.canRevoke).toBe(false)
    expect((await service.listForSession(user, o.projectRuntimeId, input.sessionId))[0]?.canRevoke).toBe(true)
    expect(items).toHaveLength(1)
    const own = await service.createShare(peer, { ...project, targetUserId: user.id })
    const summary = await service.listActiveSessionSummary(peer, o.projectRuntimeId)
    expect(summary.sessions[input.sessionId]).toMatchObject({ count: 2, canRevokeAll: false })
    await expect(service.revokeAllForSession(peer, o.projectRuntimeId, input.sessionId)).rejects.toMatchObject({ status: 403 })
    expect((await service.inspectToken(own.token)).status).toBe('active')
    expect((await service.inspectToken(shared.token)).status).toBe('active')
    expect(await service.revokeAllForSession(user, o.projectRuntimeId, input.sessionId)).toHaveLength(2)
  })
})
