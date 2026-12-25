/** Changes to committed instructions retain source identities and distinguish complete replacements from deltas. */
import { expect, it } from 'vitest'
import { assembleSystemAdmission } from '../src/section-admission.ts'

const policy = { name: 'policy', order: 0, text: 'Read only.' }
const guide = { name: 'guide', order: 1, text: 'Use the index.' }
const empty = { name: 'optional', order: 2, text: '' }
const persona = { name: 'persona', order: 0, text: 'Assist with planning.', complete: true }
const state = { sections: [policy, guide], complete: false, needsRebuild: false }
const full = { ...state, sections: [persona], complete: true }

it('attributes additions and order changes directly and emits default notices for replaced and cleared text', () => {
  const restored = { ...state, sections: [...state.sections, empty] }
  const next = assembleSystemAdmission(restored, [
    { ...policy, text: 'Write drafts.' }, { ...guide, text: '' }, { ...empty, text: 'New.' },
    { name: 'extra', order: 3, text: 'Last.' }, { name: 'blank', order: 4, text: '' },
  ])
  expect(next).toMatchObject({
    kind: 'append', messages: [{
      content: [
        { text: 'The following replaces the earlier instructions from policy.' }, { text: 'Write drafts.' },
        { text: 'The earlier instructions from guide no longer apply.' }, { text: '' }, { text: 'New.' }, { text: 'Last.' },
      ],
      source: { sections: [
        { name: 'policy', contentIndex: 1, noticeIndex: [0] }, { name: 'guide', contentIndex: 3, noticeIndex: [2] },
        { name: 'optional', contentIndex: 4 }, { name: 'extra', contentIndex: 5 },
      ] },
    }],
  })
  expect(assembleSystemAdmission(state, [policy, { ...guide, order: 4 }])).toMatchObject({
    messages: [{ content: [{ text: guide.text }], source: { sections: [{ name: 'guide', order: 4, contentIndex: 0 }] } }],
  })
})

it('emits complete and partial replacements with the matching supersession message', () => {
  const changed = { ...persona, text: 'Review plans.' }
  expect(assembleSystemAdmission(full, [changed])).toMatchObject({
    messages: [{
      content: [
        { text: 'From this point onward, the following complete system prompt replaces all earlier system-prompt sections.' },
        { text: changed.text },
      ],
      source: { reset: true, complete: true, sections: [{ name: 'persona', contentIndex: 1 }] },
    }],
  })
  expect(assembleSystemAdmission(full, [policy, empty])).toMatchObject({
    messages: [{
      content: [
        { text: 'From this point onward, the following system-prompt sections replace all earlier system-prompt sections.' },
        { text: policy.text }, { text: 'The earlier instructions from persona no longer apply.' },
      ],
      source: { reset: true, sections: [{ name: 'policy', contentIndex: 1 }, { name: 'persona', state: 'retired' }] },
    }],
  })
  expect(assembleSystemAdmission(full, [{ ...persona, text: '' }])).toMatchObject({
    messages: [{ content: [{ text: 'From this point onward, none of the earlier system-prompt sections apply.' }, { text: '' }] }],
  })
  expect(assembleSystemAdmission({ ...state, sections: [] }, [persona])).toMatchObject({
    messages: [{ content: [{ text: persona.text }] }],
  })
})

it('rebuilds effective instructions without earlier notices and preserves attributed empty sections', () => {
  const rebuild = { ...state, needsRebuild: true }
  expect(assembleSystemAdmission(rebuild, [{ ...policy, text: '' }, empty])).toMatchObject({
    kind: 'rebuild',
    message: { content: [{ text: '' }], source: { reset: true, sections: [{ name: 'policy', contentIndex: 0 }] } },
  })
  expect(assembleSystemAdmission(rebuild, [persona])).toMatchObject({
    kind: 'rebuild',
    message: { content: [{ text: persona.text }], source: { reset: true, complete: true } },
  })
})
