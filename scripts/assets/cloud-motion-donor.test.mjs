/**
 * 空动作包的服装从同角色其它服装借用动作。
 *
 * 上游动作包按角色发布，个别角色的整代基础包是空的（例如 v1 冬弥只有空包），
 * 这套服装在生成端没有任何候选动作、成片只能站桩。
 * 覆盖：供体挑选规则、目录侧的清单借用（含线上手工补全过的供体）、物化侧的文件复制。
 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Logger } from 'tslog'
import { resolveStoryCloudAssets } from '../../out-host/host/assets/cloudAssets.js'
import { pickMotionDonor } from '../../out-host/host/assets/shared.js'
import { ResourceCatalog } from '../../out-host/host/resources/resourceCatalog.js'

const SSE_MOTION = {
  format: 'sse-motion',
  version: 1,
  name: 'w-normal-nod01',
  sampleRate: 60,
  startTime: 0,
  stopTime: 1,
  loopTime: false,
  fade: { in: 0.25, out: 0.3 },
  curves: [
    {
      binding: { resolved: { target: 'Parameter', id: 'ParamAngleX' } },
      kind: 'constant',
      value: 0.1
    }
  ]
}

const motionEntry = (file) => ({ File: `motions/${file}`, FadeInTime: 0.5, FadeOutTime: 0.5 })

function modelEntry(overrides) {
  return {
    id: '12touya_normal',
    characterId: 12,
    name: '青柳冬弥',
    shortName: '冬弥',
    bundle: 'live2d/model/12touya_normal',
    motionBundles: ['live2d/motion/12touya_motion_base'],
    path: 'cloud/12touya_normal/12touya_normal_3.0_f_t03/12touya_normal_3.0_f_t03.model3.json',
    motions: [],
    facials: [],
    defaultMotion: '',
    defaultFacial: '',
    ...overrides
  }
}

function cloudSnapshot(models) {
  return {
    format: 'msst.cloud-catalog/1',
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    region: 'jp',
    sources: { indexUrl: '', libraryRoot: '', assetBase: '', soundtrack: '' },
    models,
    backgrounds: [],
    bgm: []
  }
}

/** 写出一份「核心文件齐全」的已物化模型目录；model3Name 必须与目录里登记的路径文件名一致。 */
function writeMaterializedModel(dir, model3Name, model3, files = {}) {
  fs.mkdirSync(path.join(dir, 'motions'), { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content)
  }
  fs.writeFileSync(
    path.join(dir, '.motion-bundles.json'),
    JSON.stringify({ version: 1, bundles: ['live2d/motion/12touya_motion_base'] })
  )
  fs.writeFileSync(path.join(dir, model3Name), JSON.stringify(model3))
}

const DONOR_JSON = '12touya_normal_3.0_f_t03.model3.json'
const TARGET_JSON = '12touya_unit_3.0_f_t05.model3.json'

test('pickMotionDonor prefers the same generation, then the default outfit, and never picks an empty pack', () => {
  const src = (id, motions, extra = {}) => ({ id, characterId: 12, motions, ...extra })
  const sub = (id, motions, extra = {}) => ({ id, characterId: null, motions, ...extra })

  assert.equal(
    pickMotionDonor(src('12touya_unit', []), [
      src('v2_12touya_casual', ['m-adult05-nod']),
      src('12touya_normal', ['m-adult-nod01'], { isDefault: true })
    ]).id,
    '12touya_normal',
    '同世代优先于跨世代'
  )
  assert.equal(
    pickMotionDonor(src('12touya_unit', []), [
      src('12touya_sports', ['m-c']),
      src('12touya_normal', ['m-a'], { isDefault: true })
    ]).id,
    '12touya_normal',
    '同世代里默认服装优先'
  )
  assert.equal(
    pickMotionDonor(src('12touya_unit', []), [
      src('v2_12touya_casual', ['m-adult05-nod']),
      src('12touya_sports02', [])
    ]).id,
    'v2_12touya_casual',
    '空包不能当供体；同代没有时可跨世代借用'
  )
  assert.equal(pickMotionDonor(src('12touya_unit', []), [src('12touya_normal', [])]), null)
  assert.equal(pickMotionDonor(src('12touya_unit', []), []), null)
  assert.equal(
    pickMotionDonor(sub('sub_akitochild', []), [src('12touya_normal', ['m-a'])]),
    null,
    '配角不能借主角色的动作（骨架参数不同）'
  )
  assert.equal(
    pickMotionDonor(sub('sub_rilley', []), [sub('sub_rilleyyoung', ['m-a'])]).id,
    'sub_rilleyyoung',
    '同系配角变体可以互借动作'
  )
  assert.equal(
    pickMotionDonor(sub('sub_arata02', []), [sub('sub_arata', ['m-a']), sub('sub_emu', ['m-b'])])
      .id,
    'sub_arata',
    '同词干优先，不跨人物借用'
  )
  assert.equal(
    pickMotionDonor(sub('sub_emu', []), [sub('sub_dayo', ['m-a'])]),
    null,
    '非人骨架不能当供体'
  )
  assert.equal(
    pickMotionDonor(src('12touya_unit', []), [
      src('12touya_normal_back', ['m-a']),
      src('12touya_black', ['m-b']),
      src('12touya_sports', ['m-c'])
    ]).id,
    '12touya_sports',
    '背面与剪影模型不能当供体'
  )
  assert.equal(
    pickMotionDonor(src('12touya_unit', []), [src('12touya_unit', ['m-a'])]),
    null,
    '不会选到自己'
  )
})

test('ResourceCatalog lends the motion list of a patched same-character outfit to an empty-pack outfit', () => {
  const resourcesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msst-motion-donor-cat-'))
  const logger = new Logger({ minLevel: 6 })

  // 供体已物化（模拟线上手工补全过的 12touya_normal）：目录登记为空，但本地 model3.json 里有动作。
  const donorDir = path.join(
    resourcesDir,
    'models',
    'cloud',
    '12touya_normal',
    '12touya_normal_3.0_f_t03'
  )
  writeMaterializedModel(
    donorDir,
    DONOR_JSON,
    {
      FileReferences: {
        Motions: {
          'm-adult-nod01': [motionEntry('m-adult-nod01.motion3.json')],
          face_smile_01: [motionEntry('face_smile_01.motion3.json')]
        }
      }
    },
    {
      'motions/m-adult-nod01.motion3.json': '{"Curves":[]}',
      'motions/face_smile_01.motion3.json': '{"Curves":[]}'
    }
  )

  const cloud = cloudSnapshot([
    modelEntry({ isDefault: true }),
    modelEntry({
      id: '12touya_unit',
      bundle: 'live2d/model/12touya_unit',
      path: 'cloud/12touya_unit/12touya_unit_3.0_f_t05/12touya_unit_3.0_f_t05.model3.json'
    }),
    modelEntry({
      id: '11akito_unit',
      characterId: 11,
      name: '东云彰人',
      shortName: '彰人',
      bundle: 'live2d/model/11akito_unit',
      motionBundles: ['live2d/motion/11akito_motion_base'],
      path: 'cloud/11akito_unit/11akito_unit_3.0_f_t04/11akito_unit_3.0_f_t04.model3.json',
      motions: ['m-adult-nod01'],
      facials: ['face_serious_01'],
      defaultMotion: 'm-adult-nod01',
      defaultFacial: 'face_serious_01'
    })
  ])

  const catalog = new ResourceCatalog(logger, { paths: { resources: resourcesDir } }, () => cloud)
  const byCloudId = Object.fromEntries(catalog.get().models.map((model) => [model.cloudId, model]))

  assert.deepEqual(byCloudId['12touya_unit'].motions, ['m-adult-nod01'], '借用供体本地真实动作')
  assert.deepEqual(byCloudId['12touya_unit'].facials, ['face_smile_01'])
  assert.equal(byCloudId['12touya_unit'].defaultMotion, 'm-adult-nod01')
  assert.equal(byCloudId['12touya_unit'].motionDonor, '12touya_normal')
  assert.equal(byCloudId['12touya_normal'].motionDonor, undefined, '自己有动作的模型不借用')
  assert.equal(byCloudId['11akito_unit'].motionDonor, undefined, '别的角色不会被当成供体')
  assert.deepEqual(byCloudId['11akito_unit'].motions, ['m-adult-nod01'])
})

test('resolveStoryCloudAssets copies donor motion files into an already materialized empty-pack outfit without any download', async () => {
  const resourcesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msst-motion-donor-files-'))
  const logger = new Logger({ minLevel: 6 })
  const messages = []
  const ctx = {
    // 故意指向不可达的资源站：这次借用必须完全走本地文件。
    settings: {
      region: 'jp',
      indexBase: 'http://127.0.0.1:9/models/',
      libraryBase: 'http://127.0.0.1:9/library/',
      assetBase: 'http://127.0.0.1:9',
      cacheDir: path.join(resourcesDir, 'cache'),
      concurrency: 1,
      timeoutMs: 500,
      retries: 0,
      cloudOnly: true
    },
    resourcesDir,
    logger: {
      info: (message) => messages.push(String(message)),
      warn: (message) => messages.push(String(message)),
      error: (message) => messages.push(String(message))
    }
  }

  const core = {
    Moc: 'Touya.moc3',
    Physics: 'Touya.physics3.json',
    Textures: ['Touya.2048']
  }
  const coreFiles = {
    'Touya.moc3': 'moc',
    'Touya.physics3.json': '{}',
    'Touya.2048': 'tex'
  }
  const donorDir = path.join(
    resourcesDir,
    'models',
    'cloud',
    '12touya_normal',
    '12touya_normal_3.0_f_t03'
  )
  writeMaterializedModel(
    donorDir,
    DONOR_JSON,
    {
      FileReferences: {
        ...core,
        Motions: {
          'm-adult-nod01': [motionEntry('m-adult-nod01.motion3.json')],
          face_smile_01: [motionEntry('face_smile_01.motion3.json')]
        }
      }
    },
    {
      ...coreFiles,
      'motions/m-adult-nod01.motion3.json': '{"Curves":[{"Id":"ParamAngleX"}]}',
      'motions/face_smile_01.motion3.json': '{"Curves":[{"Id":"ParamEyeLSmile"}]}'
    }
  )
  // 目标服装已物化但动作包为空（线上 12touya_unit 的现状）。
  const targetDir = path.join(
    resourcesDir,
    'models',
    'cloud',
    '12touya_unit',
    '12touya_unit_3.0_f_t05'
  )
  writeMaterializedModel(
    targetDir,
    TARGET_JSON,
    { FileReferences: { ...core, Motions: {} } },
    coreFiles
  )
  const targetJson = path.join(targetDir, TARGET_JSON)

  const catalog = cloudSnapshot([
    modelEntry({ isDefault: true }),
    modelEntry({
      id: '12touya_unit',
      bundle: 'live2d/model/12touya_unit',
      path: 'cloud/12touya_unit/12touya_unit_3.0_f_t05/12touya_unit_3.0_f_t05.model3.json'
    })
  ])
  ctx.catalog = catalog
  const story = {
    models: [{ id: 1, model: catalog.models[1].path }],
    images: [],
    snippets: []
  }

  const first = await resolveStoryCloudAssets(story, ctx)
  assert.deepEqual(first.missing, [])
  assert.equal(story.models[0].model, catalog.models[1].path, '故事里的模型路径保持不变')

  const index = JSON.parse(fs.readFileSync(targetJson, 'utf-8')).FileReferences.Motions
  assert.deepEqual(Object.keys(index).sort(), ['face_smile_01', 'm-adult-nod01'])
  assert.equal(
    fs.readFileSync(path.join(targetDir, 'motions', 'm-adult-nod01.motion3.json'), 'utf-8'),
    '{"Curves":[{"Id":"ParamAngleX"}]}',
    '动作文件逐字节复制到目标服装目录'
  )
  assert.ok(fs.existsSync(path.join(targetDir, 'motions', 'face_smile_01.motion3.json')))
  assert.equal(
    JSON.parse(fs.readFileSync(targetJson, 'utf-8')).FileReferences.Moc,
    'Touya.moc3',
    '原有核心引用不被改写'
  )
  assert.ok(
    messages.some((message) => message.includes('借用 1 动作 / 1 表情')),
    messages.join('\n')
  )

  // 借用完成后再物化一次是空操作：不重复复制、日志里不再出现借用记录。
  const messageCount = messages.length
  const second = await resolveStoryCloudAssets(story, ctx)
  assert.deepEqual(second.missing, [])
  assert.equal(messages.length, messageCount, '不重复借用')

  const resourceCatalog = new ResourceCatalog(
    logger,
    { paths: { resources: resourcesDir } },
    () => catalog
  )
  const target = resourceCatalog.get().models.find((model) => model.cloudId === '12touya_unit')
  assert.deepEqual(target.motions, ['m-adult-nod01'], '物化后目录以目标服装本地动作为准')
})

test('resolveStoryCloudAssets materializes a not-yet-cached donor from the catalog, then lends its motions', async () => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const send = (value) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (url.pathname.endsWith('/_ripper.json')) {
      if (url.pathname.includes('/live2d/motion/01ichika_motion_base/')) {
        send({ files: [{ path: 'motion/w-normal-nod01.sse-motion.json' }] })
        return
      }
      if (url.pathname.includes('/live2d/motion/')) {
        send({ files: [] })
        return
      }
      const id = url.pathname.split('/').slice(-2, -1)[0]
      send({ files: [{ path: `${id}.model3.json` }] })
      return
    }
    if (url.pathname.endsWith('.sse-motion.json')) {
      send(SSE_MOTION)
      return
    }
    if (url.pathname.endsWith('.model3.json')) {
      send({ FileReferences: {} })
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`

  const resourcesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msst-motion-donor-net-'))
  const messages = []
  const ctx = {
    settings: {
      region: 'jp',
      indexBase: `${base}/models/`,
      libraryBase: `${base}/library/`,
      assetBase: base,
      cacheDir: path.join(resourcesDir, 'cache'),
      concurrency: 1,
      timeoutMs: 5_000,
      retries: 0,
      cloudOnly: true
    },
    resourcesDir,
    logger: {
      info: (message) => messages.push(String(message)),
      warn: (message) => messages.push(String(message)),
      error: (message) => messages.push(String(message))
    }
  }

  const ichika = (overrides) =>
    modelEntry({
      id: '01ichika_normal',
      characterId: 1,
      name: '星乃一歌',
      shortName: '一歌',
      bundle: 'live2d/model/01ichika_normal',
      motionBundles: ['live2d/motion/01ichika_motion_base'],
      path: 'cloud/01ichika_normal/01ichika_normal/01ichika_normal.model3.json',
      ...overrides
    })
  const catalog = cloudSnapshot([
    ichika({ isDefault: true, motions: ['w-normal-nod01'], defaultMotion: 'w-normal-nod01' }),
    ichika({
      id: '01ichika_school',
      bundle: 'live2d/model/01ichika_school',
      motionBundles: ['live2d/motion/01ichika_school_motion_base'],
      path: 'cloud/01ichika_school/01ichika_school/01ichika_school.model3.json'
    })
  ])
  ctx.catalog = catalog
  catalog.sources.libraryRoot = `${base}/library/`
  catalog.sources.indexUrl = `${base}/models/jp/models.json`

  try {
    const story = { models: [{ id: 1, model: catalog.models[1].path }], images: [], snippets: [] }
    const result = await resolveStoryCloudAssets(story, ctx)
    assert.deepEqual(result.missing, [], messages.join('\n'))

    const targetJson = path.join(resourcesDir, 'models', ...catalog.models[1].path.split('/'))
    const index = JSON.parse(fs.readFileSync(targetJson, 'utf-8')).FileReferences.Motions
    assert.deepEqual(Object.keys(index), ['w-normal-nod01'])
    assert.ok(
      fs.existsSync(path.join(path.dirname(targetJson), 'motions', 'w-normal-nod01.motion3.json'))
    )
    assert.ok(
      fs.existsSync(path.join(resourcesDir, 'models', ...catalog.models[0].path.split('/'))),
      '供体被一并物化'
    )
    assert.ok(
      messages.some((message) => message.includes('借用 1 动作 / 0 表情')),
      messages.join('\n')
    )
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('an outfit with its own motions never borrows, even when the same-character donor cannot be materialized', async () => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const send = (value) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    // 默认服装（潜在供体）故意全部 404：有自带动作的服装绝不能因为它而物化失败。
    if (url.pathname.includes('/01ichika_normal/')) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    if (url.pathname.endsWith('/_ripper.json')) {
      if (url.pathname.includes('/live2d/motion/')) {
        send({ files: [{ path: 'motion/w-normal-nod01.sse-motion.json' }] })
        return
      }
      const id = url.pathname.split('/').slice(-2, -1)[0]
      send({ files: [{ path: `${id}.model3.json` }] })
      return
    }
    if (url.pathname.endsWith('.sse-motion.json')) {
      send(SSE_MOTION)
      return
    }
    if (url.pathname.endsWith('.model3.json')) {
      send({ FileReferences: {} })
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`

  const resourcesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msst-motion-own-'))
  const messages = []
  const ctx = {
    settings: {
      region: 'jp',
      indexBase: `${base}/models/`,
      libraryBase: `${base}/library/`,
      assetBase: base,
      cacheDir: path.join(resourcesDir, 'cache'),
      concurrency: 1,
      timeoutMs: 5_000,
      retries: 0,
      cloudOnly: true
    },
    resourcesDir,
    logger: {
      info: (message) => messages.push(String(message)),
      warn: (message) => messages.push(String(message)),
      error: (message) => messages.push(String(message))
    }
  }
  const ichika = (overrides) =>
    modelEntry({
      id: '01ichika_normal',
      characterId: 1,
      name: '星乃一歌',
      shortName: '一歌',
      bundle: 'live2d/model/01ichika_normal',
      motionBundles: ['live2d/motion/01ichika_motion_base'],
      path: 'cloud/01ichika_normal/01ichika_normal/01ichika_normal.model3.json',
      motions: ['w-normal-nod01'],
      defaultMotion: 'w-normal-nod01',
      ...overrides
    })
  const catalog = cloudSnapshot([
    ichika({ isDefault: true }),
    ichika({
      id: '01ichika_school',
      bundle: 'live2d/model/01ichika_school',
      motionBundles: ['live2d/motion/01ichika_school_motion_base'],
      path: 'cloud/01ichika_school/01ichika_school/01ichika_school.model3.json'
    })
  ])
  ctx.catalog = catalog
  catalog.sources.libraryRoot = `${base}/library/`

  try {
    const story = { models: [{ id: 1, model: catalog.models[1].path }], images: [], snippets: [] }
    const result = await resolveStoryCloudAssets(story, ctx)
    assert.deepEqual(result.missing, [], messages.join('\n'))
    assert.equal(result.models, 1)
    const targetJson = path.join(resourcesDir, 'models', ...catalog.models[1].path.split('/'))
    assert.deepEqual(
      Object.keys(JSON.parse(fs.readFileSync(targetJson, 'utf-8')).FileReferences.Motions),
      ['w-normal-nod01']
    )
    assert.ok(!messages.some((message) => message.includes('借用')), messages.join('\n'))
    assert.ok(
      !fs.existsSync(path.join(resourcesDir, 'models', ...catalog.models[0].path.split('/'))),
      '不会去物化潜在供体'
    )
  } finally {
    server.close()
    await once(server, 'close')
  }
})
