/** Directory-grant projection only writes an explicitly verified, existing retained home. */
import { existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach,expect,it,vi } from 'vitest'
import { LinuxRuntimeDirectory } from '../src/linux-runtime-directory.ts'
import { writeRuntimeGrantsFile } from '../src/apply-grants.ts'
import { prepareRuntimeProfileDirectory } from '../src/user-data.ts'

const roots:string[]=[]
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true})})
function fixture(){const root=realpathSync(mkdtempSync(join(tmpdir(),'hgw-retained-grants-')));roots.push(root);return root}

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) }
})

it('leaves creation of a missing systemd home to account provisioning', () => {
  const root = fixture(), home = join(root, 'new-user', 'dsh')
  const missing = Object.assign(new Error('home pending'), { code: 'ENOENT' })
  const open = vi.spyOn(LinuxRuntimeDirectory, 'open').mockImplementation(() => { throw missing })
  try {
    expect(() => writeRuntimeGrantsFile(home, [], root, { systemd: true })).toThrow(missing)
    expect(open).toHaveBeenCalledExactlyOnceWith(home)
    expect(existsSync(join(root, 'new-user'))).toBe(false)
  } finally { open.mockRestore() }
})

it('keeps the previous complete grants when publishing the next file fails', () => {
  const home = fixture()
  const path = writeRuntimeGrantsFile(home, [{ path: home, mode: 'rw', label: 'Home' }])
  const previous = readFileSync(path, 'utf8')
  const failure = new Error('disk full')
  vi.mocked(writeFileSync).mockImplementationOnce(() => { throw failure })
  expect(() => writeRuntimeGrantsFile(home, [])).toThrow(failure)
  expect(readFileSync(path, 'utf8')).toBe(previous)
  expect(readdirSync(home)).toEqual(['directory-grants.json'])
  writeRuntimeGrantsFile(home, [])
  expect(readFileSync(path, 'utf8')).toBe('[]')
})

it('requires explicit retained authority and never provisions a missing retained directory',()=>{
  const root=fixture(),home=join(root,'retained'),managed=join(root,'managed')
  mkdirSync(home);mkdirSync(managed)
  expect(()=>writeRuntimeGrantsFile(home,[],managed)).toThrow('outside its managed root')
  const path=writeRuntimeGrantsFile(home,[{path:home,mode:'rw',label:'Home'}],managed,{existingHome:true})
  expect(JSON.parse(readFileSync(path,'utf8'))).toEqual([{path:home,mode:'rw',label:'Home'}])
  expect(()=>writeRuntimeGrantsFile(join(root,'missing'),[],managed,{existingHome:true})).toThrow()
  expect(existsSync(join(root,'missing'))).toBe(false)
  expect(existsSync(join(managed,'retained'))).toBe(false)
})

it.skipIf(process.platform==='win32')('rejects aliased homes and grant files without changing other data',()=>{
  const root=fixture(),home=join(root,'retained'),alias=join(root,'alias'),other=join(root,'other.json')
  mkdirSync(home);symlinkSync(home,alias);writeFileSync(other,'original')
  expect(()=>writeRuntimeGrantsFile(alias,[],undefined,{existingHome:true})).toThrow('existing canonical directory')
  symlinkSync(other,join(home,'directory-grants.json'))
  expect(()=>writeRuntimeGrantsFile(home,[],undefined,{existingHome:true})).toThrow('symbolic link')
  expect(readFileSync(other,'utf8')).toBe('original')
})

it('rejects multiply linked grant files before publishing their replacements',()=>{
  const root=fixture(),home=join(root,'retained'),other=join(root,'other.json')
  mkdirSync(home);writeFileSync(other,'original');linkSync(other,join(home,'directory-grants.json'))
  expect(()=>writeRuntimeGrantsFile(home,[],undefined,{existingHome:true})).toThrow('identity changed')
  expect(readFileSync(other,'utf8')).toBe('original')
})

it('materializes policy children only inside an existing retained profile root',()=>{
  const root=fixture(),home=join(root,'retained');mkdirSync(home)
  expect(prepareRuntimeProfileDirectory(home,'web',true)).toBe(join(home,'profiles','web','node_modules','@deepseek-ai'))
  expect(()=>prepareRuntimeProfileDirectory(join(root,'missing'),'web',true)).toThrow()
  expect(existsSync(join(root,'missing'))).toBe(false)
})
