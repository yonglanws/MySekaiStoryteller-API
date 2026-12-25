/**
 * 配角点名与素材检索：中文亲属/童年称呼不能被主角色劫持，
 * search_assets 必须能返回 model 类目并轮转合并多组关键词。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CatalogView } from '../../out-host/host/ai/prompt.js'
import { findModel } from '../../out-host/host/ai/agent/actingSemantics.js'
import { executeResearchTool } from '../../out-host/host/ai/agent/toolkitResearch.js'
import { filterByCast } from '../../out-host/host/ai/storyWriter.js'

const model = (id, name, extra = {}) => ({
  id,
  name,
  path: `cloud/${id}/${id}.model3.json`,
  motions: ['w-normal-default01'],
  facials: ['face_normal_01'],
  defaultMotion: 'w-normal-default01',
  defaultFacial: 'face_normal_01',
  ...extra
})

const models = [
  model(1, '星乃一歌', { characterId: 1, shortName: '一歌', isDefault: true }),
  model(18, '朝比奈真冬', { characterId: 18, shortName: '真冬', isDefault: true }),
  model(20, '晓山瑞希', { characterId: 20, shortName: '瑞希', isDefault: true }),
  model(1018, '朝比奈母', {
    characterId: null,
    shortName: '真冬母亲',
    isSubCharacter: true,
    aliases: ['真冬的母亲', '真冬妈妈', '真冬的妈妈', '朝比奈母']
  }),
  model(1020, '晓山优希', {
    characterId: null,
    shortName: '优希',
    isSubCharacter: true,
    aliases: ['瑞希姐姐', '瑞希的姐姐', '晓山由衣']
  }),
  model(1001, '幼年星乃一歌', {
    characterId: null,
    shortName: '幼年一歌',
    isSubCharacter: true,
    aliases: ['幼年一歌', '童年一歌', '小时候的一歌']
  }),
  model(1019, '古泷凪', {
    characterId: null,
    shortName: '凪',
    isSubCharacter: true,
    aliases: ['凪', 'nagi']
  })
]

const view = new CatalogView({
  models,
  images: [],
  imageDetails: [],
  bgmDetails: [],
  seDetails: [],
  cloudOnly: true
})

test('findModel resolves kinship and childhood aliases to sub characters, not the main character', () => {
  assert.equal(findModel(view, undefined, '真冬的母亲')?.id, 1018)
  assert.equal(findModel(view, undefined, '真冬妈妈')?.id, 1018)
  assert.equal(findModel(view, undefined, '瑞希姐姐')?.id, 1020)
  assert.equal(findModel(view, undefined, '幼年一歌')?.id, 1001)

  // 普通点名仍然落在主角色上
  assert.equal(findModel(view, undefined, '真冬')?.id, 18)
  assert.equal(findModel(view, undefined, '一歌')?.id, 1)
})

test('filterByCast keeps aliased sub characters instead of dropping them from the cast', () => {
  const filtered = filterByCast(view, ['真冬的母亲', '瑞希姐姐', '幼年一歌'])
  assert.deepEqual(
    filtered.models.map((entry) => entry.id).sort((a, b) => a - b),
    [1001, 1018, 1020]
  )
  assert.ok(
    !filtered.models.some((entry) => [1, 18, 20].includes(entry.id)),
    'the main characters must not replace the named sub characters'
  )

  const mainOnly = filterByCast(view, ['真冬'])
  assert.deepEqual(
    mainOnly.models.map((entry) => entry.id),
    [18]
  )
})

test('search_assets model kind returns sub characters with aliases', async () => {
  const ctx = {
    view,
    personas: [],
    ragRetriever: null,
    logger: { debug() {}, info() {}, warn() {} },
    state: {}
  }
  const raw = await executeResearchTool(ctx, 'search_assets', {
    kind: 'model',
    queries: ['真冬的母亲', '古泷凪'],
    limit: 8
  })
  const result = JSON.parse(raw)
  assert.ok(Array.isArray(result.models))
  const ids = result.models.map((entry) => entry.modelId)
  assert.ok(ids.includes(1018), '真冬的母亲 must be searchable')
  assert.ok(ids.includes(1019), '古泷凪 must be searchable')
  const mother = result.models.find((entry) => entry.modelId === 1018)
  assert.equal(mother.isSubCharacter, true)
  assert.ok(mother.aliases.includes('真冬的母亲'))
})

test('search_assets background rotation merges multiple queries instead of starving later ones', async () => {
  const backgroundView = {
    models: [],
    imagePromptChoices(limit, query) {
      const prefix = query.includes('教室') ? 'classroom' : query.includes('天台') ? 'rooftop' : ''
      if (!prefix) return []
      return Array.from({ length: limit }, (_, index) => ({
        file: `cloud/${prefix}${index}`,
        name: `${prefix}${index}`,
        timeOfDay: '白天',
        indoor: prefix === 'classroom' ? '室内' : '室外',
        description: ''
      }))
    }
  }
  const ctx = {
    view: backgroundView,
    personas: [],
    ragRetriever: null,
    logger: { debug() {}, info() {}, warn() {} },
    state: {}
  }
  const raw = await executeResearchTool(ctx, 'search_assets', {
    kind: 'background',
    queries: ['教室', '天台'],
    limit: 4
  })
  const result = JSON.parse(raw)
  const files = result.backgrounds.map((entry) => entry.file)
  assert.equal(files.length, 4)
  assert.ok(
    files.some((file) => file.includes('classroom')),
    'first query must be represented'
  )
  assert.ok(
    files.some((file) => file.includes('rooftop')),
    'later query must not be starved'
  )
})
