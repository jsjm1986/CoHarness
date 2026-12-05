/** Filesystem observations that determine whether a UUID can be adopted or published. */

import { fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ANONYMOUS_USER_ID_FILE_NAME, getOrCreateAnonymousUserId } from '../src/index.ts'

vi.mock('node:fs', { spy: true })

const created = 'ffffffff-0000-4000-8000-000000000000'
const existing = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-userid-guard-'))
  onTestFinished(() => {
    vi.resetAllMocks()
    rmSync(home, { recursive: true, force: true })
  })
  return {
    home,
    file: join(home, ANONYMOUS_USER_ID_FILE_NAME),
    options: { env: { DSH_HOME: home }, randomUUID: () => created },
  }
}

it('uses a process-local id when the opened file identity cannot be verified', () => {
  const { home, file, options } = fixture()
  writeFileSync(file, `${existing}\n`)
  const other = join(home, 'other-file')
  writeFileSync(other, '')
  vi.mocked(fstatSync).mockReturnValueOnce(statSync(other, { bigint: true }))

  expect(getOrCreateAnonymousUserId(options)).toBe(created)
  expect(vi.mocked(readFileSync)).not.toHaveBeenCalled()
  expect(readFileSync(file, 'utf8')).toBe(`${existing}\n`)
})

it('leaves a corrupt file untouched when its identity cannot be reverified', () => {
  const { home, file, options } = fixture()
  const corrupt = 'not-a-uuid\n'
  writeFileSync(file, corrupt)
  const observed = statSync(file, { bigint: true })
  const other = join(home, 'other-file')
  writeFileSync(other, '')
  vi.mocked(lstatSync)
    .mockReturnValueOnce(observed)
    .mockReturnValueOnce(observed)
    .mockReturnValueOnce(statSync(other, { bigint: true }))

  expect(getOrCreateAnonymousUserId(options)).toBe(created)
  expect(readFileSync(file, 'utf8')).toBe(corrupt)
  expect(readdirSync(home).sort()).toEqual([ANONYMOUS_USER_ID_FILE_NAME, 'other-file'])
})

it('adopts the complete UUID committed by another publisher before a failed link', () => {
  const { home, file, options } = fixture()
  vi.mocked(linkSync).mockImplementationOnce(() => {
    writeFileSync(file, `${existing}\n`)
    throw Object.assign(new Error('Identity already published'), { code: 'EEXIST' })
  })

  expect(getOrCreateAnonymousUserId(options)).toBe(existing)
  expect(readFileSync(file, 'utf8')).toBe(`${existing}\n`)
  expect(readdirSync(home)).toEqual([ANONYMOUS_USER_ID_FILE_NAME])
})

it('uses the generated UUID and removes the temporary file when publication fails without a winner', () => {
  const { home, options } = fixture()
  vi.mocked(linkSync).mockImplementationOnce(() => {
    throw Object.assign(new Error('Publication unavailable'), { code: 'EIO' })
  })

  expect(getOrCreateAnonymousUserId(options)).toBe(created)
  expect(readdirSync(home)).toEqual([])
})

it('uses a process-local id when the persisted path is not a regular file', () => {
  const { file, options } = fixture()
  mkdirSync(file)

  expect(getOrCreateAnonymousUserId(options)).toBe(created)
})

it('uses a process-local id when the persisted file cannot be inspected', () => {
  const { file, options } = fixture()
  writeFileSync(file, `${existing}\n`)
  vi.mocked(lstatSync).mockImplementationOnce(() => { throw new Error('inspection refused') })

  expect(getOrCreateAnonymousUserId(options)).toBe(created)
})
