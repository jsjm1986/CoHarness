/** Shared configuration values and timer lifetimes in vendored Cordis services. */
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { Binary, Time, base64ToArrayBuffer, camelize, clone, hyphenate, pick, remove } from '@deepseek-ai/cosmokit'
import Schema from '@deepseek-ai/schemastery'
import { expect, it, vi } from 'vitest'

it('reads a selected property once and preserves enumerable fields for JSON output', () => {
  const marker = Symbol('marker')
  const read = vi.fn(() => 'report')
  const source = { get title() { return read() }, empty: undefined, [marker]: 7 }
  const selected = pick(source, new Set<keyof typeof source>(['title', 'empty', marker]))
  expect(read).toHaveBeenCalledTimes(1)
  expect(Reflect.ownKeys(selected)).toEqual(['title', marker])
  expect(selected[marker]).toBe(7)
  expect(JSON.stringify(selected)).toBe('{"title":"report"}')
  expect(Object.hasOwn(pick(source, ['empty'], true), 'empty')).toBe(true)
  expect(pick(source)).toEqual(source)
})

it('keeps selected column labels as ordinary writable data fields', () => {
  const fields = ['constructor', 'toString', '__proto__']
  const row = Object.fromEntries(fields.map(key => [key, 'column']))
  const selected = pick(row, fields)
  expect(Object.keys(selected)).toEqual(fields)
  expect(JSON.stringify(selected)).toBe(JSON.stringify(row))
  for (const key of fields) {
    expect(Object.getOwnPropertyDescriptor(selected, key)).toEqual({
      value: 'column', enumerable: true, writable: true, configurable: true,
    })
  }
})

it('agrees on dash-separated camelCase and camelCase hyphenate at runtime and in string literal types', () => {
  const camel: camelize<'two-parts-and'> = 'twoPartsAnd'
  const hyphen: hyphenate<'httpServerRequest'> = 'http-server-request'
  expect(camelize('two-parts-and')).toBe(camel)
  expect(hyphenate('httpServerRequest')).toBe(hyphen)
})

it('removes one NaN sample while retaining the first-match rules for zero and object identity', () => {
  const samples = [3, NaN, 4, NaN, -0, 0]
  expect(remove(samples, NaN)).toBe(true)
  expect(samples).toEqual([3, 4, NaN, -0, 0])
  expect(remove(samples, NaN)).toBe(true)
  expect(remove(samples, NaN)).toBe(false)
  expect(remove(samples, 0)).toBe(true)
  expect(samples).toEqual([3, 4, 0])
  const item = { id: 'reading' }, pending = [item]
  expect(remove(pending, { ...item })).toBe(false)
  expect(remove(pending, item)).toBe(true)
  expect(pending).toEqual([])
})

it('schedules zero-length reminders at the current instant and preserves absolute dates', () => {
  const now = new Date('2026-12-12T10:30:00.250Z')
  vi.useFakeTimers({ now })
  try {
    for (const offset of ['0s', '0m', '0hours0.0seconds']) {
      expect(Time.parseTime(offset)).toBe(0)
      expect(Time.parseDate(offset)).toEqual(now)
    }
    expect(Time.parseDate('1m30s').valueOf()).toBe(now.valueOf() + 90_000)
    expect(Time.parseDate('2026-12-15T01:00:00Z')).toEqual(new Date('2026-12-15T01:00:00Z'))
    expect(Time.parseTime('unrecognized')).toBe(0)
    expect(Time.parseDate('unrecognized').valueOf()).toBeNaN()
  } finally {
    vi.useRealTimers()
  }
})

it('decodes a binary configuration into the same ArrayBuffer with and without Node Buffer', () => {
  const bytes = Uint8Array.of(0x60, 0x01, 0xfe, 0x80, 0x00, 0x7f).subarray(1, 5)
  const encoded = Binary.toBase64(bytes)
  const node = base64ToArrayBuffer(encoded)
  const read = Schema.arrayBuffer('base64')
  const withoutBuffer = () => {
    vi.stubGlobal('Buffer', undefined)
    try {
      return [base64ToArrayBuffer(encoded), Binary.fromBase64(encoded), read(encoded)]
    } finally {
      vi.unstubAllGlobals()
    }
  }
  for (const data of [node, ...withoutBuffer()]) {
    expect(data).toBeInstanceOf(ArrayBuffer)
    const buffer = data as ArrayBuffer
    expect(buffer.byteLength).toBe(4)
    expect(new DataView(buffer).getUint16(0)).toBe(0x01fe)
    expect(Binary.toBase64(buffer)).toBe(encoded)
  }
})

it('gives each configuration its own editable typed-array default with the selected elements', () => {
  const samples = Uint16Array.of(9, 257, 65535, 8).subarray(1, 3)
  const config = Schema.object({ samples: Schema.any<Uint16Array>().default(samples) })
  const first = config({}), second = config({})
  expect(first.samples).toBeInstanceOf(Uint16Array)
  expect(first.samples.length).toBe(2)
  first.samples.set([42])
  expect([...first.samples]).toEqual([42, 65535])
  expect([...second.samples]).toEqual([257, 65535])
  expect(samples[0]).toBe(257)
})

it('clones the visible binary range and preserves DataView access and repeated references', () => {
  const packet = Uint8Array.of(0x7f, 0x04, 0x80, 0xfe)
  const header = new DataView(packet.buffer, 1, 2)
  const copy = clone({ header, alias: header, payload: packet.subarray(1, 3) })
  expect(copy.header).toBeInstanceOf(DataView)
  expect(copy.header).toBe(copy.alias)
  expect(copy.header.byteLength).toBe(2)
  expect(copy.header.getUint16(0)).toBe(0x0480)
  copy.header.setUint16(0, 0x0102)
  expect(copy.alias.getUint16(0)).toBe(0x0102)
  expect(header.getUint16(0)).toBe(0x0480)
  expect(copy.payload).toBeInstanceOf(Uint8Array)
  expect(copy.payload.subarray(1)[0]).toBe(0x80)
  copy.payload[0] = 0
  expect(packet[1]).toBe(4)
})

it('retains Node Buffer methods and isolates writes to a copied segment', () => {
  const payload = Buffer.from([9, 4, 1, 9]).subarray(1, 3)
  const copy = clone(payload)
  expect(Buffer.isBuffer(copy)).toBe(true)
  expect(copy.readUInt16BE()).toBe(1025)
  copy.writeUInt16BE(100)
  expect(payload.readUInt16BE()).toBe(1025)
})

it('keeps feature badges local to the derived fields in a shared settings form', () => {
  const endpoint = Schema.string().description('Server address')
  const retired = endpoint.deprecated()
  const beta = endpoint.experimental()
  const form = Schema.object({ current: endpoint, retired, beta, retiringBeta: beta.deprecated() })
  const restored = new Schema(JSON.parse(JSON.stringify(form)) as Schema)
  expect(restored.dict?.current?.meta.badges).toBeUndefined()
  expect(restored.dict?.retired?.meta.badges).toEqual([{ text: 'deprecated', type: 'danger' }])
  expect(restored.dict?.beta?.meta.badges).toEqual([{ text: 'experimental', type: 'warning' }])
  expect(restored.dict?.retiringBeta?.meta.badges?.map(badge => badge.text)).toEqual(['experimental', 'deprecated'])
})

it('localizes two settings forms independently when they share a field', () => {
  const label = Schema.string().description('Label')
  const form = Schema.object({ primary: label, alternate: label }).description('Settings')
  const french = form.i18n({ fr: { $desc: 'Réglages', primary: 'Nom', alternate: 'Alias' } })
  const chinese = form.i18n({ zh: { primary: '名称' } })
  expect(form.meta.description).toBe('Settings')
  expect(label.meta.description).toBe('Label')
  expect(french.meta.description).toEqual({ '': 'Settings', fr: 'Réglages' })
  expect(french.dict?.primary?.meta.description).toEqual({ '': 'Label', fr: 'Nom' })
  expect(french.dict?.alternate?.meta.description).toEqual({ '': 'Label', fr: 'Alias' })
  expect(chinese.dict?.primary?.meta.description).toEqual({ '': 'Label', zh: '名称' })
})

it('ignores a throttled refresh after explicit disposal or shutdown of its Cordis owner', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(Timer)
    vi.useFakeTimers()
    const refresh = vi.fn()
    const closed = ctx.throttle(refresh, 50)
    closed.dispose()
    closed('disposed')
    const active = ctx.throttle(refresh, 50)
    active('initial')
    active('pending')
    await ctx.fiber.dispose()
    vi.advanceTimersByTime(100)
    active('after shutdown')
    expect(refresh.mock.calls).toEqual([['initial']])
  } finally {
    vi.useRealTimers()
    await ctx.fiber.dispose()
  }
})

it('preserves leading-only throttle and latest trailing refresh until disposal', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(Timer)
    vi.useFakeTimers()
    const events: string[] = []
    const refresh = (name: string) => { events.push(name) }
    const leading = ctx.throttle(refresh, 50, true)
    const trailing = ctx.throttle(refresh, 50)
    const debounced = ctx.debounce(refresh, 50)
    leading('start')
    leading('suppressed')
    trailing('first')
    trailing('superseded')
    trailing('latest')
    debounced('obsolete')
    debounced('debounced')
    vi.advanceTimersByTime(50)
    leading('next')
    leading.dispose()
    debounced.dispose()
    debounced('closed')
    vi.advanceTimersByTime(50)
    leading('closed')
    expect(events).toEqual(['start', 'first', 'latest', 'debounced', 'next'])
  } finally {
    vi.useRealTimers()
    await ctx.fiber.dispose()
  }
})
