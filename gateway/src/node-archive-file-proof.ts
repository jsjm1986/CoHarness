/** Verify retired attachment bytes outside the project writer transaction. */
import { createHash } from 'node:crypto'
import { constants,type BigIntStats } from 'node:fs'
import { lstat,open,realpath } from 'node:fs/promises'
import { basename,dirname,isAbsolute,join,parse,relative,resolve,sep } from 'node:path'

export interface PendingNodeArchiveFile {
  id:string
  archive_id:string
  local_path:string
  expected_bytes?:string|null
  expected_sha256?:string|null
}
export interface NodeArchiveFileProof {
  row:PendingNodeArchiveFile
  root:string
  location:ArchiveFileLocation|null
  file:ArchiveFileEvidence|null
}

/** A canonical name and the identity of the directory that contained it at inspection. */
export interface ArchiveFileLocation {
  readonly path:string
  readonly parent:string
  readonly workspace?:string
}

/** Filesystem and byte evidence for one regular attachment. */
export interface ArchiveFileEvidence {
  readonly object:string
  readonly changed:string
  readonly bytes:string
  readonly digest:string
}

/** @param entry - filesystem metadata. @returns the kernel directory identity used by the move capability. */
export function archiveDirectoryIdentity(entry:BigIntStats):string {
  if(!entry.isDirectory() || entry.ino===0n)throw new Error('Archive cleanup requires a real directory with an identity.')
  return `${entry.dev}/${entry.ino}`
}

function objectVersion(s:BigIntStats):string {
  return [s.dev,s.ino,s.birthtimeNs,s.size,s.mtimeNs].join('/')
}

/** @param path - attachment name from the cleanup queue. @param root - current published workspace, when applicable.
 * @returns the verified directory and leaf name, allowing macOS system aliases for predecessor paths.
 */
export async function locateArchiveFile(path:string,root?:string):Promise<ArchiveFileLocation> {
  if(!isAbsolute(path)||resolve(path)!==path||path===parse(path).root||
    process.platform==='win32' && path.slice(parse(path).root.length).includes(':'))throw new Error('Archive cleanup requires an absolute file path.')
  let workspace:string|undefined
  if(root!==undefined){
    const suffix=relative(root,path)
    if(!isAbsolute(root)||!suffix||isAbsolute(suffix)||suffix==='..'||suffix.startsWith('..'+sep)||await realpath(root)!==root)
      throw new Error('Archive attachment is outside its current workspace.')
    workspace=archiveDirectoryIdentity(await lstat(root,{bigint:true}))
  }
  const parent=dirname(path)
  const canonical=await realpath(parent)
  const systemAlias=process.platform==='darwin'&&root===undefined&&/^\/(?:tmp|var|etc)(?:\/|$)/u.test(parent)&&canonical===`/private${parent}`
  if(canonical!==parent&&!systemAlias)throw new Error('Archive cleanup refused a symbolic-link parent.')
  return {path:join(canonical,basename(path)),parent:archiveDirectoryIdentity(await lstat(canonical,{bigint:true})),workspace}
}

/**
 * @param path - canonical attachment path.
 * @param progress - optional transaction check while hashing a file.
 * @returns stable file identity and bytes, or null for an absent name.
 */
export async function readArchiveFileEvidence(path: string, progress?: () => Promise<void> | undefined): Promise<ArchiveFileEvidence | null> {
  const named=await lstat(path,{bigint:true}).catch((error:unknown)=>{
    if((error as NodeJS.ErrnoException).code==='ENOENT')return null
    throw error
  })
  if(!named)return null
  if(!named.isFile()||named.ino===0n)throw new Error('Archive cleanup requires a regular file with an identity.')
  const file=await open(path,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW|constants.O_NONBLOCK))
  try{
    const before=await file.stat({bigint:true})
    const object=objectVersion(before),changed=String(before.ctimeNs)
    if(!before.isFile()||object!==objectVersion(named)||before.ctimeNs!==named.ctimeNs)throw new Error('Archive attachment changed before it could be opened.')
    const hash=createHash('sha256')
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      hash.update(chunk as Buffer)
      const check = progress?.()
      if (check) await check
    }
    const after=await file.stat({bigint:true})
    if(object!==objectVersion(after)||changed!==String(after.ctimeNs))throw new Error('Archive attachment changed while it was read.')
    return {object,changed,bytes:String(before.size),digest:hash.digest('hex')}
  }finally{await file.close()}
}

/** @param row - exact queued receipt. @param root - the published project workspace.
 * @returns repeatable path and byte evidence for the short final cleanup transaction.
 */
export async function verifyNodeArchiveFile(row:PendingNodeArchiveFile,root:string):Promise<NodeArchiveFileProof>{
  const proof:NodeArchiveFileProof={row,root,location:null,file:null}
  if(!row.expected_sha256||!row.expected_bytes)return proof
  try{
    proof.location=await locateArchiveFile(row.local_path,root)
    const file=await readArchiveFileEvidence(proof.location.path)
    if(file?.digest===row.expected_sha256&&file.bytes===row.expected_bytes)proof.file=file
  }catch{proof.location=null} // A read or ancestry failure leaves this receipt unverified.
  return proof
}

/** @param proof - completed source-side content check. @param row - freshly claimed database receipt. @param root - current workspace.
 * @returns a deletion verdict for the same object; missing or replaced ancestors are retried.
 */
export async function confirmNodeArchiveFile(proof:NodeArchiveFileProof|undefined,row:PendingNodeArchiveFile,root:string):Promise<'missing'|'match'|'unverified'>{
  if(!proof?.location || root!==proof.root || row.id!==proof.row.id || row.archive_id!==proof.row.archive_id ||
    row.local_path!==proof.row.local_path || row.expected_bytes!==proof.row.expected_bytes || row.expected_sha256!==proof.row.expected_sha256)return 'unverified'
  try{
    const location=await locateArchiveFile(row.local_path,root)
    if(location.parent!==proof.location.parent||location.path!==proof.location.path||location.workspace!==proof.location.workspace)return 'unverified'
  }catch{return 'unverified'} // A missing or inaccessible project directory does not confirm deletion.
  try{
    return await archiveFileVersionMatches(row.local_path,proof.file)?'match':'unverified'
  }catch(error){return (error as NodeJS.ErrnoException).code==='ENOENT'?'missing':'unverified'}
}

/** @param path - the source name about to move. @param evidence - byte proof collected while reading that entry.
 * @returns whether the name still refers to that unchanged regular file. A missing entry rejects with ENOENT.
 */
export async function archiveFileVersionMatches(path:string,evidence:ArchiveFileEvidence|null):Promise<boolean>{
  const actual=await lstat(path,{bigint:true})
  return actual.isFile()&&evidence!==null&&objectVersion(actual)===evidence.object&&String(actual.ctimeNs)===evidence.changed
}
