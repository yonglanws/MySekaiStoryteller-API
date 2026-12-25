import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyDirectionDensityPatch,
  buildDirectionDensityPrompt
} from '../../out-host/host/ai/staged.js'

const dialogue = {
  lines: [
    { id: 'l1', speaker: '瑞希', content: '今天也一起练吧。', emotion: '开心' },
    { id: 'l2', speaker: '绘名', content: '嗯，先从哪首开始？', emotion: '平静' },
    { id: 'l3', speaker: '瑞希', content: '我想先试前奏。', emotion: '平静' }
  ]
}

const plan = {
  cast: [
    { modelId: 1, name: '瑞希', fullName: '瑞希', path: '', role: '' },
    { modelId: 2, name: '绘名', fullName: '绘名', path: '', role: '' }
  ],
  event: '排练'
}

const view = {
  modelById: (id) => ({
    id,
    path: '',
    motions: [],
    facials: [],
    defaultMotion: '',
    defaultFacial: ''
  }),
  promptMotions: (model) =>
    model.id === 1 ? ['w-normal-nod01', 'w-normal-smile01'] : ['e-normal-sigh01'],
  exampleMotion: () => 'w-normal-nod01',
  canonicalAnimation: (modelId, kind, name) => {
    if (kind !== 'motion') return null
    const table = {
      1: { 'w-normal-nod01': 'w-normal-nod01', nod: 'w-normal-nod01', smile: 'w-normal-smile01' },
      2: { 'e-normal-sigh01': 'e-normal-sigh01', sigh: 'e-normal-sigh01' }
    }
    return table[modelId]?.[name] ?? null
  }
}

test('density prompt only lists the missing lines and their cast motion names', () => {
  const messages = buildDirectionDensityPrompt(view, plan, dialogue, ['l2', 'l3'])
  assert.match(messages.user, /共 2 句/)
  assert.match(messages.user, /l2 绘名/)
  assert.match(messages.user, /l3 瑞希/)
  assert.doesNotMatch(messages.user, /l1 瑞希/)
  assert.match(messages.user, /e-normal-sigh01/)
  assert.match(messages.system, /只输出/)
})

test('density patch merges motions without touching existing direction', () => {
  const direction = {
    lines: [
      { id: 'l1', motion: 'w-normal-smile01', facial: 'face_smile_01' },
      { id: 'l2', facial: 'face_normal_01' }
    ]
  }
  const merged = applyDirectionDensityPatch(
    direction,
    {
      lines: [
        { id: 'l2', motion: 'sigh' },
        { id: 'l3', motion: 'nod' },
        { id: 'l1', motion: 'nod' }
      ]
    },
    view,
    plan,
    dialogue
  )
  const byId = new Map(merged.lines.map((entry) => [entry.id, entry]))
  // l1 已有动作：保持不变（不被补演覆盖）
  assert.equal(byId.get('l1').motion, 'w-normal-smile01')
  assert.equal(byId.get('l1').facial, 'face_smile_01')
  // l2 补上动作并保留原表情
  assert.equal(byId.get('l2').motion, 'e-normal-sigh01')
  assert.equal(byId.get('l2').facial, 'face_normal_01')
  // l3 之前没有条目：新增
  assert.equal(byId.get('l3').motion, 'w-normal-nod01')
})

test('density patch ignores invalid motion names and unrelated ids', () => {
  const direction = { lines: [{ id: 'l2', facial: 'face_normal_01' }] }
  const merged = applyDirectionDensityPatch(
    direction,
    {
      lines: [
        { id: 'l9', motion: 'nod' },
        { id: 'l2', motion: 'not-a-motion' }
      ]
    },
    view,
    plan,
    dialogue
  )
  assert.equal(merged.lines.length, 1)
  assert.equal(merged.lines[0].motion, undefined)
})

test('density patch returns the original direction when nothing is patched', () => {
  const direction = { lines: [{ id: 'l1', motion: 'w-normal-smile01' }] }
  const merged = applyDirectionDensityPatch(direction, { lines: [] }, view, plan, dialogue)
  assert.equal(merged, direction)
})
