/**
 * pjsk-scenario 转换器的模型完整性回归。
 *
 * 官方剧本里存在只有台词、没有动作的说话者（观众、旁白、广播等）。
 * 这类 Talk 的 modelId 也必须进入 story.models，否则渲染端在预加载后
 * 解析片段时会报 "Model with id N not found"。整个导出流程此前无法在
 * 单元测试里发现这个问题，因为转换器只把“出现在动作/布局里的模型”
 * 记进了 usedModels。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../..')
const converter = path.join(here, 'pjsk-scenario.mjs')
const nodeRequire = createRequire(import.meta.url)

function loadStorySchema() {
  const cache = new Map()
  function loadTs(file) {
    const resolved = path.resolve(file)
    if (cache.has(resolved)) return cache.get(resolved).exports
    const code = ts.transpileModule(fs.readFileSync(resolved, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true
      },
      fileName: resolved
    }).outputText
    const exports = {}
    const mod = { exports }
    cache.set(resolved, mod)
    vm.runInNewContext(`(function (exports, require, module) {\n${code}\n})`, {
      console,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object
    })(
      exports,
      (spec) => {
        if (spec.startsWith('.')) {
          const target = path.resolve(path.dirname(resolved), spec)
          return loadTs(fs.existsSync(target) ? target : `${target}.ts`)
        }
        return nodeRequire(spec)
      },
      mod
    )
    return mod.exports
  }
  return loadTs(path.join(root, 'src/common/types/Story.ts')).StorySchema
}

function withTempDir(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msst-scenario-'))
  try {
    return run(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

test('talk-only speaker is declared in story.models', () => {
  withTempDir((dir) => {
    const scenario = {
      ScenarioId: 'synthetic_talk_only',
      AppearCharacters: [{ Character2dId: 296 }],
      FirstLayout: [],
      FirstBgm: 'bgm00000',
      FirstBackground: 'bg_test',
      FirstCharacterLayoutMode: 0,
      Snippets: [
        { Index: 0, Action: 1, ProgressBehavior: 1, ReferenceIndex: 0, Delay: 0 },
        { Index: 1, Action: 1, ProgressBehavior: 1, ReferenceIndex: 1, Delay: 0 }
      ],
      TalkData: [
        {
          WindowDisplayName: '观众',
          Body: 'わあ……！',
          TalkCharacters: [{ Character2dId: 296 }],
          Motions: []
        },
        {
          WindowDisplayName: '一歌',
          Body: 'ありがとう！',
          TalkCharacters: [{ Character2dId: 297 }],
          Motions: [
            {
              Character2dId: 297,
              MotionName: 'w-normal01-smile',
              FacialName: 'face_smile_01'
            }
          ]
        }
      ],
      LayoutData: [],
      SpecialEffectData: [],
      SoundData: [],
      ScenarioSnippetCharacterLayoutModes: []
    }
    const config = {
      title: 'synthetic',
      models: {
        1: {
          name: '观众',
          path: '01ichika_normal/01ichika_normal_3.0_f_t04/01ichika_normal.model3.json'
        },
        2: { name: '一歌', path: '02saki_normal/02saki_normal_3.0_f_t07/02saki_normal.model3.json' }
      },
      characterModels: {
        296: { default: 1 },
        297: { default: 2 }
      }
    }
    const scenarioPath = path.join(dir, 'scenario.json')
    const configPath = path.join(dir, 'models.json')
    const outPath = path.join(dir, 'story.json')
    writeJson(scenarioPath, scenario)
    writeJson(configPath, config)

    execFileSync(process.execPath, [
      converter,
      '--scenario',
      scenarioPath,
      '--config',
      configPath,
      '--out',
      outPath
    ])

    const story = JSON.parse(fs.readFileSync(outPath, 'utf8'))
    const talks = story.snippets.filter((snippet) => snippet.type === 'Talk')
    assert.equal(talks.length, 2)
    assert.equal(talks[0].data.modelId, 1)
    assert.deepEqual(
      story.models.map((model) => model.id),
      [1, 2],
      'talk-only speaker model must be declared'
    )

    const declared = new Set(story.models.map((model) => model.id))
    for (const snippet of story.snippets) {
      if (Number.isFinite(snippet.data?.modelId)) {
        assert.ok(declared.has(snippet.data.modelId), `model ${snippet.data.modelId} missing`)
      }
    }
  })
})

test('Action 0 tail delay is a separate Wait after the final fade, not merged into BlackOut', () => {
  withTempDir((dir) => {
    const scenario = {
      ScenarioId: 'synthetic_ending_tail',
      FirstLayout: [],
      FirstBgm: 'bgm00000',
      FirstBackground: 'bg_end',
      FirstCharacterLayoutMode: 0,
      TalkData: [],
      LayoutData: [],
      SpecialEffectData: [{ EffectType: 2, Duration: 25 }],
      SoundData: [],
      ScenarioSnippetCharacterLayoutModes: [],
      Snippets: [
        { Index: 0, Action: 6, ProgressBehavior: 1, ReferenceIndex: 0, Delay: 0 },
        { Index: 1, Action: 0, ProgressBehavior: 0, ReferenceIndex: 0, Delay: 4 }
      ]
    }
    const config = { title: 'ending', models: {}, characterModels: {} }
    const scenarioPath = path.join(dir, 'scenario.json')
    const configPath = path.join(dir, 'models.json')
    const outPath = path.join(dir, 'story.json')
    writeJson(scenarioPath, scenario)
    writeJson(configPath, config)
    execFileSync(process.execPath, [
      converter,
      '--scenario',
      scenarioPath,
      '--config',
      configPath,
      '--out',
      outPath
    ])
    const story = JSON.parse(fs.readFileSync(outPath, 'utf8'))
    const fade = story.snippets.find((snippet) => snippet.type === 'BlackOut')
    const wait = story.snippets.find((snippet) => snippet.type === 'Wait')
    assert.equal(fade.data.duration, 25000)
    assert.equal(wait.data.duration, 4000)
    assert.ok(
      story.snippets.indexOf(wait) > story.snippets.indexOf(fade),
      'wait must follow the final fade'
    )
  })
})

test('pjsk-scenario maps all 45 SpecialEffect types, Layout depth/shake/over/under/costume, Talk flags, and Sound modes validly', () => {
  const StorySchema = loadStorySchema()
  withTempDir((dir) => {
    const scenario = {
      ScenarioId: 'synthetic_full_parity',
      FirstBackground: 'bg_first',
      FirstBgm: 'bgm00001',
      FirstCharacterLayoutMode: 3, // Three
      TalkData: [
        {
          WindowDisplayName: '一歌',
          Body: '第一句超长中文台词测试折行宽度是否已经升级到三十个汉字单位并且带有收窗标志。',
          TalkCharacters: [{ Character2dId: 1 }],
          Motions: [
            { Character2dId: 1, MotionName: 'w-normal-nod01', FacialName: 'face_smile_01' }
          ],
          WhenFinishCloseWindow: 1,
          RequirePlayEffect: 1
        }
      ],
      LayoutData: [
        // Appear at LeftOver with Depth=Back
        {
          Type: 2,
          Character2dId: 1,
          CostumeType: 'casual_summer',
          SideFrom: 2,
          SideFromOffsetX: 0,
          SideTo: 1,
          SideToOffsetX: 12,
          MoveSpeedType: 0,
          DepthType: 2,
          MotionName: 'w-normal-default',
          FacialName: 'face_normal'
        },
        // Move to RightOver
        {
          Type: 1,
          Character2dId: 1,
          CostumeType: 'casual_summer',
          SideFrom: 1,
          SideFromOffsetX: 0,
          SideTo: 6,
          SideToOffsetX: 0,
          MoveSpeedType: 1
        },
        // ShakeX + ShakeY
        { Type: 4, Character2dId: 1, MoveSpeedType: 0 },
        { Type: 5, Character2dId: 1, MoveSpeedType: 2 },
        // LayoutDepth Front + Clear from LeftUnder
        { Type: 6, Character2dId: 1, DepthType: 1 },
        {
          Type: 3,
          Character2dId: 1,
          SideFrom: 8,
          SideFromOffsetX: 0,
          SideTo: 10,
          SideToOffsetX: 0,
          MoveSpeedType: 0
        }
      ],
      SpecialEffectData: [
        { EffectType: 0, Duration: 0, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 1, Duration: 0.5, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 2, Duration: 0.5, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 3, Duration: 0.4, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 4, Duration: 0.4, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 5, Duration: 1.0, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 6, Duration: 0.8, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 7, Duration: 0.3, StringVal: 'bg_second', StringValSub: '', IntVal: 0 },
        { EffectType: 8, Duration: 0, StringVal: 'Telop banner', StringValSub: '', IntVal: 0 },
        { EffectType: 9, Duration: 0.2, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 10, Duration: 0.2, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 11, Duration: 0, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 12, Duration: 0, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 13, Duration: 0, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 14, Duration: 0, StringVal: '', StringValSub: '', IntVal: 0 },
        {
          EffectType: 15,
          Duration: 0.1,
          StringVal: 'ef_sakura',
          StringValSub: 'bundle_sakura',
          IntVal: 0
        },
        { EffectType: 16, Duration: 0.1, StringVal: 'ef_sakura', StringValSub: '', IntVal: 0 },
        { EffectType: 17, Duration: 0, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 18, Duration: 2.0, StringVal: 'School Rooftop', StringValSub: '', IntVal: 0 },
        { EffectType: 19, Duration: 1.5, StringVal: 'mv_intro.mp4', StringValSub: '', IntVal: 0 },
        { EffectType: 20, Duration: 0.7, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 21, Duration: 0.7, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 22, Duration: 0, StringVal: 'hologram', StringValSub: '', IntVal: 1 },
        { EffectType: 22, Duration: 0, StringVal: 'blur', StringValSub: '2.5', IntVal: 1 },
        { EffectType: 22, Duration: 0, StringVal: 'none', StringValSub: '', IntVal: 0 },
        { EffectType: 23, Duration: 0, StringVal: 'Stay/Leave', StringValSub: '', IntVal: 0 },
        {
          EffectType: 24,
          Duration: 2.0,
          StringVal: 'Quiet night.',
          StringValSub: 'vo_01',
          IntVal: 0
        },
        { EffectType: 25, Duration: 0, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 26, Duration: 0, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 27, Duration: 0.3, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 28, Duration: 0.3, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 29, Duration: 0.5, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 30, Duration: 0.5, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 38, Duration: 0.4, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 39, Duration: 0.4, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 40, Duration: 0.8, StringVal: '', StringValSub: '', IntVal: 0 },
        { EffectType: 41, Duration: 0.8, StringVal: '', StringValSub: '', IntVal: 0 },
        {
          EffectType: 42,
          Duration: 0.6,
          StringVal: '120, -40',
          StringValSub: 'OutQuad',
          IntVal: 0
        },
        { EffectType: 43, Duration: 0.6, StringVal: '1.25', StringValSub: 'OutQuad', IntVal: 0 },
        { EffectType: 44, Duration: 0.3, StringVal: 'true', StringValSub: '', IntVal: 0 },
        {
          EffectType: 45,
          Duration: 1.0,
          StringVal: 'zoom：1.8,blur:0.6,dist:2',
          StringValSub: 'OutQuad',
          IntVal: 0
        }
      ],
      SoundData: [
        { PlayMode: 4, Bgm: '', Se: '', Volume: 0, Duration: 0.5 },
        { PlayMode: 0, Bgm: '', Se: 'se_step', Volume: 0.8, Duration: 0.35 },
        { PlayMode: 2, Bgm: '', Se: 'se_rain', Volume: 0.6, Duration: 0.5 },
        { PlayMode: 3, Bgm: '', Se: 'se_rain', Volume: 0, Duration: 0.4 }
      ],
      ScenarioSnippetCharacterLayoutModes: [],
      Snippets: [
        ...Array.from({ length: 6 }, (_, i) => ({
          Index: i,
          Action: 2,
          ProgressBehavior: 0,
          ReferenceIndex: i,
          Delay: 0
        })),
        { Index: 6, Action: 1, ProgressBehavior: 1, ReferenceIndex: 0, Delay: 0.1 },
        ...Array.from({ length: 41 }, (_, i) => ({
          Index: 7 + i,
          Action: 6,
          ProgressBehavior: 1,
          ReferenceIndex: i,
          Delay: 0
        })),
        ...Array.from({ length: 4 }, (_, i) => ({
          Index: 48 + i,
          Action: 7,
          ProgressBehavior: 0,
          ReferenceIndex: i,
          Delay: 0.1
        }))
      ]
    }
    const config = {
      title: 'parity',
      models: { 1: { name: '一歌', path: '01ichika/model.model3.json' } },
      characterModels: { 1: { default: 1 } }
    }
    const scenarioPath = path.join(dir, 'scenario.json')
    const configPath = path.join(dir, 'models.json')
    const outPath = path.join(dir, 'story.json')
    writeJson(scenarioPath, scenario)
    writeJson(configPath, config)

    execFileSync(process.execPath, [
      converter,
      '--scenario',
      scenarioPath,
      '--config',
      configPath,
      '--out',
      outPath
    ])

    const story = JSON.parse(fs.readFileSync(outPath, 'utf8'))
    const validated = StorySchema.parse(story)
    const types = new Set(validated.snippets.map((s) => s.type))

    for (const expectedType of [
      'ChangeLayoutMode',
      'CostumeChange',
      'LayoutAppear',
      'Move',
      'CharacterShake',
      'LayoutDepth',
      'LayoutClear',
      'Talk',
      'ShakeScreen',
      'ShakeWindow',
      'StopShakeScreen',
      'StopShakeWindow',
      'ChangeBackgroundImage',
      'Telop',
      'PlaceInfo',
      'FlashbackIn',
      'FlashbackOut',
      'SepiaIn',
      'SepiaOut',
      'SekaiIn',
      'SekaiOut',
      'AttachCharacterShader',
      'PlayScenarioEffect',
      'StopScenarioEffect',
      'SimpleSelectable',
      'FullScreenText',
      'Movie',
      'BlurIn',
      'BlurOut',
      'CameraMove',
      'CameraZoom',
      'BackgroundBlur',
      'DollyZoom',
      'BgmVolume',
      'PlaySe',
      'StopSe'
    ]) {
      assert.ok(types.has(expectedType), `missing snippet type ${expectedType}`)
    }

    const appear = validated.snippets.find((s) => s.type === 'LayoutAppear')
    assert.equal(appear.data.from.side, 'LeftOver')
    const move = validated.snippets.find((s) => s.type === 'Move')
    assert.equal(move.data.to.side, 'RightOver')
    const clear = validated.snippets.find((s) => s.type === 'LayoutClear')
    assert.equal(clear.data.from.under, true)
    assert.equal(clear.data.to.under, true)

    const talk = validated.snippets.find((s) => s.type === 'Talk')
    assert.equal(talk.data.closeWindowOnFinish, true)
    assert.equal(talk.data.effect, 'Internal')
    assert.equal(talk.progressBehavior, 'WaitFinished')
    assert.ok(talk.data.content.split('\n')[0].length === 30, 'line wraps at 30 CJK units')

    const bgmVol = validated.snippets.find((s) => s.type === 'BgmVolume')
    assert.equal(bgmVol.data.volume, 0)
    const oneShotSe = validated.snippets.find((s) => s.type === 'PlaySe' && !s.data.loop)
    assert.ok(Math.abs(oneShotSe.delay - 0.45) < 1e-6, 'deferred Duration offsets PlaySe delay')
    const dolly = validated.snippets.find((s) => s.type === 'DollyZoom')
    assert.equal(dolly.data.zoom, 1.8)
    const sekaiV2 = validated.snippets.find((s) => s.type === 'SekaiIn' && s.data.variant === 'v2')
    assert.ok(sekaiV2)
    const blurShader = validated.snippets.find(
      (s) => s.type === 'AttachCharacterShader' && s.data.shader === 'blur'
    )
    assert.equal(blurShader.data.level, 2.5)
  })
})

test('layout transition barriers, split Duo->Center clear coalescing, thinking cut hoisting, and emotion continuity in crying scenes', async () => {
  const { CatalogView } = await import('../../out-host/host/ai/prompt.js')
  const { validateAndFixStory } = await import('../../out-host/host/ai/validate.js')
  const { enforceOfficialStoryInvariants, lintOfficialStory } =
    await import('../../out-host/host/ai/officialLinter.js')
  const { composeStory, normalizeDirection, normalizeStaging, stabilizeEmotions } =
    await import('../../out-host/host/ai/staged.js')

  const view = new CatalogView({
    models: [
      {
        id: 1,
        name: '晓山瑞希',
        shortName: '瑞希',
        path: '20mizuki_normal/20mizuki_normal.model3.json',
        motions: ['w-normal-default01', 'w-normal-sad01', 'w-normal-sigh01', 'w-normal-trouble01'],
        facials: [
          'face_normal_01',
          'face_sad_01',
          'face_sad_06',
          'face_cry_02',
          'face_closeeye_01',
          'face_surprise_01'
        ],
        defaultMotion: 'w-normal-default01',
        defaultFacial: 'face_normal_01'
      },
      {
        id: 2,
        name: '东云绘名',
        shortName: '绘名',
        path: '19ena_normal/19ena_normal.model3.json',
        motions: [
          'w-normal-default01',
          'w-normal-sad01',
          'w-normal-trouble01',
          'w-normal-shakehead01'
        ],
        facials: [
          'face_normal_01',
          'face_sad_04',
          'face_cry_02',
          'face_cry_03',
          'face_shock_01',
          'face_surprise_01'
        ],
        defaultMotion: 'w-normal-default01',
        defaultFacial: 'face_normal_01'
      }
    ],
    images: ['bg_corridor.jpg'],
    imageDetails: [{ file: 'bg_corridor.jpg', name: '连廊', description: '学校连廊' }],
    voices: [],
    bgm: ['bgm00016.mp3'],
    bgmDetails: [{ file: 'bgm00016.mp3', name: '悲伤', description: '悲伤配乐' }]
  })

  // 1) BUG A1 & A2 & BUG B on v5-style malformed story
  const badV5Like = {
    models: [
      { id: 1, model: view.models[0].path },
      { id: 2, model: view.models[1].path }
    ],
    images: [{ id: 1, image: 'bg_corridor.jpg' }],
    snippets: [
      {
        type: 'ChangeLayoutMode',
        wait: false,
        progressBehavior: 'Now',
        delay: 0,
        data: { mode: 'Normal' }
      },
      {
        type: 'ChangeBackgroundImage',
        wait: false,
        progressBehavior: 'Now',
        delay: 0,
        data: { imageId: 1 }
      },
      {
        type: 'LayoutAppear',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          modelId: 1,
          from: { side: 'Left', offset: 0 },
          to: { side: 'Left', offset: 0 },
          motion: '',
          facial: 'face_sad_01'
        }
      },
      {
        type: 'LayoutAppear',
        wait: false,
        progressBehavior: 'Now',
        delay: 0,
        data: {
          modelId: 2,
          from: { side: 'Right', offset: 0 },
          to: { side: 'Right', offset: 0 },
          motion: '',
          facial: 'face_sad_04'
        }
      },
      {
        type: 'Talk',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          speaker: '瑞希',
          content: '……对不起，绘名。',
          emotion: '伤心',
          modelId: 1,
          actions: [
            { at: 0, modelId: 1, motion: 'w-normal-sad01', facial: 'face_cry_02' },
            { at: 0, modelId: 2, facial: 'face_cry_02' }
          ]
        }
      },
      {
        type: 'Talk',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          speaker: '绘名',
          content: '为什么是你在道歉啊——',
          emotion: '惊讶',
          modelId: 2,
          closeWindowOnFinish: true,
          actions: [{ at: 0, modelId: 2, facial: 'face_sad_04' }]
        }
      },
      // Reversed barriers: first LayoutClear is Now (premature fade at Talk start!), second is WaitFinished
      {
        type: 'LayoutClear',
        wait: false,
        progressBehavior: 'Now',
        delay: 0,
        data: {
          modelId: 1,
          from: { side: 'Left', offset: 0 },
          to: { side: 'Left', offset: 0 },
          moveSpeed: 'Fast'
        }
      },
      {
        type: 'LayoutClear',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          modelId: 2,
          from: { side: 'Right', offset: 0 },
          to: { side: 'Right', offset: 0 },
          moveSpeed: 'Fast'
        }
      },
      {
        type: 'LayoutAppear',
        wait: false,
        progressBehavior: 'Now',
        delay: 0,
        data: {
          modelId: 1,
          from: { side: 'Center', offset: 0 },
          to: { side: 'Center', offset: 0 },
          motion: 'w-normal-sigh01',
          facial: 'face_closeeye_01'
        }
      },
      // BUG B: emotion dropped back to 平静 in crying/sad sequence
      {
        type: 'Talk',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          speaker: '瑞希',
          content: '没关系的。我都知道。',
          emotion: '平静',
          modelId: 1,
          actions: [{ at: 0, modelId: 1, facial: 'face_closeeye_01' }]
        }
      },
      {
        type: 'Talk',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          speaker: '瑞希',
          content: '可窗户纸一旦破了，我就再也没办法安心笑出来了。',
          emotion: '平静',
          modelId: 1,
          actions: [{ at: 0, modelId: 1, facial: 'face_sad_06' }]
        }
      },
      {
        type: 'Talk',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          speaker: '瑞希',
          content: '……真的，很抱歉。',
          emotion: '伤心',
          modelId: 1,
          closeWindowOnFinish: true,
          actions: [{ at: 0, modelId: 1, facial: 'face_sad_01' }]
        }
      },
      {
        type: 'LayoutClear',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: { modelId: 1, from: { side: 'Center', offset: 0 }, to: { side: 'Center', offset: 0 } }
      },
      {
        type: 'LayoutAppear',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          modelId: 1,
          from: { side: 'Left', offset: 0 },
          to: { side: 'Left', offset: 0 },
          motion: '',
          facial: 'face_sad_06'
        }
      },
      {
        type: 'LayoutAppear',
        wait: false,
        progressBehavior: 'Now',
        delay: 0,
        data: {
          modelId: 2,
          from: { side: 'Right', offset: 0 },
          to: { side: 'Right', offset: 0 },
          motion: '',
          facial: 'face_cry_03'
        }
      },
      {
        type: 'Talk',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          speaker: '瑞希',
          content: '……再见了，绘名。',
          emotion: '伤心',
          modelId: 1,
          closeWindowOnFinish: true,
          actions: [{ at: 0, modelId: 1, facial: 'face_closeeye_01' }]
        }
      },
      // Split Duo -> Center clear with PlaySe + Wait 700ms wedged between the two clears
      {
        type: 'LayoutClear',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          modelId: 1,
          from: { side: 'Left', offset: 0 },
          to: { side: 'Left', offset: 0 },
          moveSpeed: 'Fast'
        }
      },
      {
        type: 'PlaySe',
        wait: false,
        progressBehavior: 'Now',
        delay: 0,
        data: { file: 'se_run_men_002_1.mp3', volume: 1 }
      },
      {
        type: 'Wait',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: { duration: 700 }
      },
      {
        type: 'LayoutClear',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          modelId: 2,
          from: { side: 'Right', offset: 0 },
          to: { side: 'Right', offset: 0 },
          moveSpeed: 'Fast'
        }
      },
      {
        type: 'LayoutAppear',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          modelId: 2,
          from: { side: 'Center', offset: 0 },
          to: { side: 'Center', offset: 0 },
          motion: 'w-normal-trouble01',
          facial: 'face_shock_01'
        }
      },
      {
        type: 'Talk',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          speaker: '绘名',
          content: '……瑞希？',
          emotion: '惊讶',
          modelId: 2,
          closeWindowOnFinish: true,
          actions: [{ at: 0, modelId: 2, facial: 'face_shock_01' }]
        }
      },
      {
        type: 'LayoutClear',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: { modelId: 2, from: { side: 'Center', offset: 0 }, to: { side: 'Center', offset: 0 } }
      },
      {
        type: 'BlackOut',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: { duration: 600 }
      }
    ]
  }

  const preLint = lintOfficialStory(badV5Like, view)
  assert.equal(preLint.passed, false)
  assert.ok(preLint.issues.some((x) => x.includes('首条 LayoutClear')))
  assert.ok(preLint.issues.some((x) => x.includes('首条 LayoutAppear')))
  assert.ok(preLint.issues.some((x) => x.includes('中间夹杂 Wait/PlaySe')))
  assert.ok(preLint.issues.some((x) => x.includes('emotion="平静"')))

  const { story: fixed, lint } = validateAndFixStory(badV5Like, view, undefined, {
    emotionLabels: ['平静', '开心', '生气', '伤心', '害羞', '惊讶']
  })
  assert.equal(lint.passed, true, `unexpected post-fix lint issues: ${lint.issues.join('; ')}`)

  // First Duo->Center clears: #1 WaitFinished, #2 Now, then Center LayoutAppear WaitFinished
  const firstClearIdx = fixed.snippets.findIndex((s) => s.type === 'LayoutClear')
  assert.equal(fixed.snippets[firstClearIdx].wait, true)
  assert.equal(fixed.snippets[firstClearIdx].progressBehavior, 'WaitFinished')
  assert.equal(fixed.snippets[firstClearIdx + 1].type, 'LayoutClear')
  assert.equal(fixed.snippets[firstClearIdx + 1].wait, false)
  assert.equal(fixed.snippets[firstClearIdx + 1].progressBehavior, 'Now')
  assert.equal(fixed.snippets[firstClearIdx + 2].type, 'LayoutAppear')
  assert.equal(fixed.snippets[firstClearIdx + 2].wait, true)
  assert.equal(fixed.snippets[firstClearIdx + 2].progressBehavior, 'WaitFinished')

  // Split Duo->Center clears around PlaySe + Wait(700) coalesced: both LayoutClears together BEFORE PlaySe & Wait
  const seIdx = fixed.snippets.findIndex((s) => s.type === 'PlaySe')
  assert.equal(fixed.snippets[seIdx - 2].type, 'LayoutClear')
  assert.equal(fixed.snippets[seIdx - 2].progressBehavior, 'WaitFinished')
  assert.equal(fixed.snippets[seIdx - 1].type, 'LayoutClear')
  assert.equal(fixed.snippets[seIdx - 1].progressBehavior, 'Now')
  assert.equal(fixed.snippets[seIdx + 1].type, 'Wait')
  assert.equal(fixed.snippets[seIdx + 2].type, 'LayoutAppear')
  assert.equal(fixed.snippets[seIdx + 2].data.to.side, 'Center')
  assert.equal(fixed.snippets[seIdx + 2].progressBehavior, 'WaitFinished')

  // Emotion continuity: neither mid-sad line dropped to 平静
  const fixedTalks = fixed.snippets.filter((s) => s.type === 'Talk')
  const comfortTalk = fixedTalks.find((t) => t.data.content.includes('没关系的'))
  const paperTalk = fixedTalks.find((t) => t.data.content.includes('窗户纸'))
  assert.equal(comfortTalk.data.emotion, '伤心')
  assert.equal(paperTalk.data.emotion, '伤心')

  // 2) Thinking mode cut in Duo (windowDisplayMode='Thinking' & staged delayed thinking stageGroup)
  const thinkingRaw = {
    models: [
      { id: 1, model: view.models[0].path },
      { id: 2, model: view.models[1].path }
    ],
    images: [{ id: 1, image: 'bg_corridor.jpg' }],
    snippets: [
      { type: 'ChangeLayoutMode', wait: false, delay: 0, data: { mode: 'Normal' } },
      { type: 'ChangeBackgroundImage', wait: false, delay: 0, data: { imageId: 1 } },
      {
        type: 'LayoutAppear',
        wait: true,
        delay: 0,
        data: {
          modelId: 1,
          from: { side: 'Left', offset: 0 },
          to: { side: 'Left', offset: 0 },
          facial: 'face_normal_01'
        }
      },
      {
        type: 'LayoutAppear',
        wait: false,
        delay: 0,
        data: {
          modelId: 2,
          from: { side: 'Right', offset: 0 },
          to: { side: 'Right', offset: 0 },
          facial: 'face_normal_01'
        }
      },
      {
        type: 'Talk',
        wait: true,
        delay: 0,
        data: {
          speaker: '绘名',
          content: '瑞希，你听我说。',
          modelId: 2,
          closeWindowOnFinish: true
        }
      },
      {
        type: 'Talk',
        wait: true,
        delay: 0,
        data: {
          speaker: '瑞希',
          content: '（……难道被看穿了吗）',
          modelId: 1,
          windowDisplayMode: 'Thinking',
          actions: [{ at: 0, modelId: 2, facial: 'face_sad_04' }]
        }
      },
      {
        type: 'Talk',
        wait: true,
        delay: 0,
        data: { speaker: '绘名', content: '别逃避了。', modelId: 2, closeWindowOnFinish: true }
      },
      { type: 'BlackOut', wait: true, delay: 0, data: { duration: 600 } }
    ]
  }
  const { story: thinkingFixed } = validateAndFixStory(thinkingRaw, view)
  const thinkingIdx = thinkingFixed.snippets.findIndex(
    (s) => s.type === 'Talk' && s.data.content.includes('看穿')
  )
  assert.equal(thinkingFixed.snippets[thinkingIdx - 3].type, 'LayoutClear')
  assert.equal(thinkingFixed.snippets[thinkingIdx - 3].progressBehavior, 'WaitFinished')
  assert.equal(thinkingFixed.snippets[thinkingIdx - 2].type, 'LayoutClear')
  assert.equal(thinkingFixed.snippets[thinkingIdx - 2].progressBehavior, 'Now')
  assert.equal(thinkingFixed.snippets[thinkingIdx - 1].type, 'LayoutAppear')
  assert.equal(thinkingFixed.snippets[thinkingIdx - 1].data.to.side, 'Center')
  assert.equal(thinkingFixed.snippets[thinkingIdx - 1].progressBehavior, 'WaitFinished')

  // 3) Staged pipeline: composeStory never overlaps LayoutAppear(Center) with LayoutClear, hoists delayed thinking cut, and stabilizes calm islands
  const plan = {
    title: '测试',
    event: '天台哭戏',
    logline: '',
    outline: [],
    cast: [
      { modelId: 1, name: '瑞希', fullName: '晓山瑞希', path: view.models[0].path, role: '' },
      { modelId: 2, name: '绘名', fullName: '东云绘名', path: view.models[1].path, role: '' }
    ],
    background: 'bg_corridor.jpg'
  }
  const dialogue = {
    title: '测试',
    lines: [
      { id: 'l1', speaker: '瑞希', content: '对不起……', emotion: '伤心' },
      { id: 'l2', speaker: '瑞希', content: '（……其实我好害怕。）', emotion: '伤心' },
      { id: 'l3', speaker: '瑞希', content: '（……我真没用。）', emotion: '伤心' },
      { id: 'l4', speaker: '瑞希', content: '没关系的，我都懂。', emotion: '平静' },
      { id: 'l5', speaker: '瑞希', content: '因为大家太温柔了。', emotion: '平静' },
      { id: 'l6', speaker: '绘名', content: '别这样说啊！', emotion: '伤心' }
    ]
  }
  const stableEmo = stabilizeEmotions(
    dialogue,
    new Map(dialogue.lines.map((l) => [l.id, l.emotion])),
    ['平静', '伤心']
  )
  assert.equal(stableEmo.get('l4'), '伤心')
  assert.equal(stableEmo.get('l5'), '伤心')

  // Delayed stageGroup on l3 instead of l2 must be hoisted to l2 (line 1 of thinking run)
  const staging = normalizeStaging(
    {
      scenes: [
        { id: 's1', fromLineId: 'l1', background: 'bg_corridor.jpg', activeCast: ['瑞希', '绘名'] }
      ],
      events: [{ lineId: 'l3', stageGroup: { activeCast: ['瑞希'] } }]
    },
    view,
    plan,
    dialogue
  )
  const direction = normalizeDirection(
    {
      background: 'bg_corridor.jpg',
      lines: dialogue.lines.map((l) => ({ id: l.id, facial: 'face_sad_01' }))
    },
    view,
    plan,
    dialogue
  )
  const composed = composeStory(view, plan, dialogue, direction, staging)
  const l2Idx = composed.snippets.findIndex(
    (s) => s.type === 'Talk' && s.data.content.includes('好害怕')
  )
  assert.equal(composed.snippets[l2Idx - 3].type, 'LayoutClear')
  assert.equal(composed.snippets[l2Idx - 3].progressBehavior, 'WaitFinished')
  assert.equal(composed.snippets[l2Idx - 2].type, 'LayoutClear')
  assert.equal(composed.snippets[l2Idx - 2].progressBehavior, 'Now')
  assert.equal(composed.snippets[l2Idx - 1].type, 'LayoutAppear')
  assert.equal(composed.snippets[l2Idx - 1].data.to.side, 'Center')
  assert.equal(composed.snippets[l2Idx - 1].progressBehavior, 'WaitFinished')
  // Duo restored before spoken l4
  const l4Idx = composed.snippets.findIndex(
    (s) => s.type === 'Talk' && s.data.content.includes('没关系的')
  )
  assert.equal(composed.snippets[l4Idx - 3].type, 'LayoutClear')
  assert.equal(composed.snippets[l4Idx - 2].type, 'LayoutAppear')
  assert.equal(composed.snippets[l4Idx - 2].progressBehavior, 'WaitFinished')
  assert.equal(composed.snippets[l4Idx - 1].type, 'LayoutAppear')
  assert.equal(composed.snippets[l4Idx - 1].progressBehavior, 'Now')

  const compLint = enforceOfficialStoryInvariants(composed, view)
  assert.equal(compLint.passed, true, `unexpected issues: ${compLint.issues.join('; ')}`)
})

test('Round 7 pacing, opening BGM fallback, trailing Motion suppression before LayoutClear, and listener tense-smile guard', async () => {
  const { CatalogView } = await import('../../out-host/host/ai/prompt.js')
  const {
    buildDialogueLengthPrompt,
    buildDialoguePrompt,
    composeStory,
    normalizeDirection,
    normalizeStaging
  } = await import('../../out-host/host/ai/staged.js')

  const view = new CatalogView({
    models: [
      {
        id: 1,
        name: '晓山瑞希',
        shortName: '瑞希',
        path: '20mizuki_normal/20mizuki_normal.model3.json',
        motions: [
          'w-normal-default01',
          'w-normal-nod01',
          'w-normal-sad01',
          'w-normal-sigh01',
          'w-normal-glad01',
          'w-adult-delicious01',
          'w-normal-sleep01'
        ],
        facials: [
          'face_normal_01',
          'face_smile_01',
          'face_sad_01',
          'face_sad_02',
          'face_trouble_01',
          'face_angry_01'
        ],
        defaultMotion: 'w-normal-default01',
        defaultFacial: 'face_normal_01'
      },
      {
        id: 2,
        name: '东云绘名',
        shortName: '绘名',
        path: '19ena_normal/19ena_normal.model3.json',
        motions: [
          'w-normal-default01',
          'w-normal-nod01',
          'w-normal-sad01',
          'w-normal-trouble01',
          'w-normal-angry01'
        ],
        facials: [
          'face_normal_01',
          'face_smile_01',
          'face_sad_01',
          'face_trouble_01',
          'face_angry_01',
          'face_serious_01'
        ],
        defaultMotion: 'w-normal-default01',
        defaultFacial: 'face_normal_01'
      }
    ],
    images: ['bg_rooftop.jpg'],
    imageDetails: [{ file: 'bg_rooftop.jpg', name: '天台·黄昏', description: '学校天台' }],
    voices: [],
    bgm: ['bg1.mp3', 'bgm00297.mp3'],
    bgmDetails: [
      { file: 'bg1.mp3', name: '日常轻音乐', description: '轻缓居家，适合日常闲聊、温馨轻松' },
      {
        file: 'bgm00297.mp3',
        name: 'event_thorns_2024',
        description: '情绪低沉、克制，适合冲突后的告白告别压抑对话'
      }
    ]
  })

  const plan = {
    title: '天台对峙',
    event: '追逐到天台后的争执与告白',
    logline: '瑞希逃跑被绘名追上',
    outline: ['走廊追逐', '天台对峙'],
    cast: [
      { modelId: 1, name: '瑞希', fullName: '晓山瑞希', path: view.models[0].path, role: '逃避' },
      { modelId: 2, name: '绘名', fullName: '东云绘名', path: view.models[1].path, role: '追问' }
    ],
    background: 'bg_rooftop.jpg'
  }

  // 1) Pacing calibration: targetMinutes=3 -> ~28~36 lines (not 48+), and dialogue-expand never inflates past budget
  const dlgPrompt3 = buildDialoguePrompt(view, plan, {
    scene: '天台对峙',
    personas: [],
    targetMinutes: 3
  })
  assert.match(dlgPrompt3.user, /目标约 30 句/)
  assert.match(dlgPrompt3.user, /28~36 句/)
  const expandPrompt = buildDialogueLengthPrompt(
    view,
    plan,
    { scene: '天台对峙', personas: [], targetMinutes: 3 },
    { title: '天台对峙', lines: [] },
    31,
    42,
    750
  )
  assert.doesNotMatch(expandPrompt.user, /42~48 句/)
  assert.match(expandPrompt.user, /32~36 句/)

  // 2) scene0 missing/long-silence BGM picks fitting dramatic BGM; short <=4-line cold open preserves silence
  const lines = [
    { id: 'l1', speaker: '绘名', content: '瑞希！等一下，你跑什么啊！', emotion: '生气' },
    { id: 'l2', speaker: '瑞希', content: '……绘名？怎么跑这么急呀～', emotion: '开心' },
    { id: 'l3', speaker: '瑞希', content: '今天风好大，我们下去吧！', emotion: '开心' },
    { id: 'l4', speaker: '绘名', content: '别开玩笑了！', emotion: '生气' },
    {
      id: 'l5',
      speaker: '瑞希',
      content: '（……胃里一阵阵往上翻。）',
      emotion: '伤心',
      windowDisplayMode: 'Thinking'
    },
    { id: 'l6', speaker: '绘名', content: '……你还在发抖。', emotion: '伤心' },
    { id: 'l7', speaker: '瑞希', content: '对不起，绘名……', emotion: '伤心' },
    { id: 'l8', speaker: '绘名', content: '……别再一个人躲着了。', emotion: '伤心' }
  ]
  const dialogue = { title: '天台对峙', lines }
  const noOpenBgmStaging = normalizeStaging(
    {
      scenes: [
        {
          id: 's1',
          fromLineId: 'l1',
          background: 'bg_rooftop.jpg',
          activeCast: ['瑞希', '绘名'],
          bgm: 'silence'
        }
      ],
      events: [
        {
          lineId: 'l5',
          stageGroup: { activeCast: ['瑞希'] },
          silentReaction: { modelId: 1, motion: 'w-normal-sigh01' }
        },
        { lineId: 'l6', stageGroup: { activeCast: ['瑞希', '绘名'] } },
        { lineId: 'l8', bgmCut: { action: 'play', file: 'bgm00297.mp3' } }
      ]
    },
    view,
    plan,
    dialogue
  )
  assert.equal(
    noOpenBgmStaging.scenes[0].bgm,
    'bgm00297.mp3',
    'tense drama scene0 fills fitting dramatic opening BGM instead of long silence'
  )

  const coldOpenStaging = normalizeStaging(
    {
      scenes: [
        {
          id: 's1',
          fromLineId: 'l1',
          background: 'bg_rooftop.jpg',
          activeCast: ['瑞希', '绘名'],
          bgm: 'silence'
        }
      ],
      events: [{ lineId: 'l3', bgmCut: { action: 'play', file: 'bgm00297.mp3' } }]
    },
    view,
    plan,
    dialogue
  )
  assert.equal(
    coldOpenStaging.scenes[0].bgm,
    'silence',
    'intentional 2-line cold open entering BGM at l3 is preserved'
  )

  // 3) Trailing standalone Motion before LayoutClear is suppressed, w-adult-delicious01 is blocked on non-food lines,
  //    and angry listener Ena never flips to face_smile_01 when Mizuki puts on fake cheer (l2)
  const dir = normalizeDirection(
    {
      background: 'bg_rooftop.jpg',
      lines: [
        { id: 'l1', motion: 'w-normal-angry01', facial: 'face_angry_01' },
        {
          id: 'l2',
          motion: 'w-normal-glad01',
          facial: 'face_smile_01',
          listener: { modelId: 2, facial: 'face_smile_01' }
        },
        { id: 'l3', motion: 'w-adult-delicious01', facial: 'face_smile_01' },
        { id: 'l4', motion: 'w-normal-angry01', facial: 'face_angry_01' },
        { id: 'l5', motion: 'w-normal-sad01', facial: 'face_sad_01', silentMotion: true },
        { id: 'l6', facial: 'face_sad_01' },
        { id: 'l7', motion: 'w-normal-sigh01', facial: 'face_sad_02' },
        { id: 'l8', motion: 'w-normal-nod01', facial: 'face_sad_01' }
      ]
    },
    view,
    plan,
    dialogue
  )
  const story = composeStory(view, plan, dialogue, dir, noOpenBgmStaging)
  assert.equal(story.snippets[0].type, 'ChangeBgm')
  assert.equal(story.snippets[0].data.file, 'bgm00297.mp3')

  // Check no standalone Motion immediately precedes a LayoutClear of the same modelId
  for (let i = 0; i < story.snippets.length - 1; i++) {
    const curr = story.snippets[i]
    const next = story.snippets[i + 1]
    if (curr.type === 'Motion' && next.type === 'LayoutClear') {
      assert.notEqual(
        curr.data.modelId,
        next.data.modelId,
        `standalone Motion at snippets[${i}] must not immediately precede LayoutClear of same modelId`
      )
    }
  }

  // Check l2 listener Ena did not get face_smile_01 after her angry l1
  const l2Talk = story.snippets.find(
    (s) => s.type === 'Talk' && s.data.content.includes('跑这么急')
  )
  const enaListenerAct = (l2Talk.data.actions ?? []).find((a) => a.modelId === 2)
  if (enaListenerAct?.facial) {
    assert.notEqual(enaListenerAct.facial, 'face_smile_01', 'angry listener must not flip to smile')
  }

  // Check w-adult-delicious01 was stripped/replaced on non-food rooftop wind line
  const serialized = JSON.stringify(story.snippets)
  assert.equal(
    serialized.includes('w-adult-delicious01'),
    false,
    'non-food line must never emit delicious motion'
  )
})

test('ResourceCatalog scans local audio/se + audio/se/cloud when cloudCatalog=false and remaps missing SEs by category', async () => {
  const { ResourceCatalog } = await import('../../out-host/host/resources/resourceCatalog.js')
  const { CatalogView } = await import('../../out-host/host/ai/prompt.js')
  const { validateAndFixStory } = await import('../../out-host/host/ai/validate.js')
  const tmpRes = fs.mkdtempSync(path.join(os.tmpdir(), 'msst-local-se-'))
  try {
    fs.mkdirSync(path.join(tmpRes, 'audio', 'se', 'cloud'), { recursive: true })
    for (const f of ['se00053_b.mp3', 'se_run_women_002_1.mp3']) {
      fs.writeFileSync(path.join(tmpRes, 'audio', 'se', f), '')
    }
    for (const f of [
      'se_run_women_001_1.mp3',
      'se00028_b.mp3',
      'se00097.mp3',
      'se00055_b.mp3',
      'se_walk_women_001_1.mp3'
    ]) {
      fs.writeFileSync(path.join(tmpRes, 'audio', 'se', 'cloud', f), '')
    }
    const noop = { info: () => undefined, warn: () => undefined, error: () => undefined }
    const rc = new ResourceCatalog(noop, { paths: { resources: tmpRes } }, null)
    const data = rc.get()
    const view = new CatalogView({
      ...data,
      models: [
        {
          id: 1,
          name: '晓山瑞希',
          shortName: '瑞希',
          path: '20mizuki_normal/20mizuki_normal.model3.json',
          motions: ['w-normal-default01', 'w-normal-nod01'],
          facials: ['face_normal_01'],
          defaultMotion: 'w-normal-default01',
          defaultFacial: 'face_normal_01'
        }
      ],
      images: ['bg_room.jpg'],
      imageDetails: [{ file: 'bg_room.jpg', name: '教室', description: '教室' }]
    })
    assert.equal(view.canonicalSe('se_run_women_001_1.mp3'), 'cloud/se_run_women_001_1.mp3')
    assert.equal(view.canonicalSe('se00028_b.mp3'), 'cloud/se00028_b.mp3')
    assert.equal(view.canonicalSe('se00097.mp3'), 'cloud/se00097.mp3')
    assert.equal(view.canonicalSe('se00055_b.mp3'), 'cloud/se00055_b.mp3')
    assert.equal(view.canonicalSe('se00053_b.mp3'), 'se00053_b.mp3')

    const seTestStory = {
      models: [{ id: 1, model: view.models[0].path }],
      images: [{ id: 1, image: 'bg_room.jpg' }],
      snippets: [
        {
          type: 'ChangeLayoutMode',
          wait: false,
          progressBehavior: 'Now',
          delay: 0,
          data: { mode: 'Normal' }
        },
        {
          type: 'ChangeBackgroundImage',
          wait: false,
          progressBehavior: 'Now',
          delay: 0,
          data: { imageId: 1 }
        },
        {
          type: 'PlaySe',
          wait: false,
          progressBehavior: 'Now',
          delay: 0,
          data: { file: 'se_run_women_001_1.mp3', volume: 0.9 }
        },
        {
          type: 'PlaySe',
          wait: false,
          progressBehavior: 'Now',
          delay: 0,
          data: { file: 'se00037.mp3', volume: 0.9 }
        },
        {
          type: 'PlaySe',
          wait: false,
          progressBehavior: 'Now',
          delay: 0,
          data: { file: 'se00028_b.mp3', volume: 0.9 }
        },
        {
          type: 'PlaySe',
          wait: false,
          progressBehavior: 'Now',
          delay: 0,
          data: { file: 'se00097.mp3', volume: 0.9 }
        },
        {
          type: 'PlaySe',
          wait: false,
          progressBehavior: 'Now',
          delay: 0,
          data: { file: 'se00055_b.mp3', volume: 0.9 }
        },
        {
          type: 'PlaySe',
          wait: false,
          progressBehavior: 'Now',
          delay: 0,
          data: { file: 'se00004_b.mp3', volume: 0.9 }
        },
        {
          type: 'LayoutAppear',
          wait: true,
          progressBehavior: 'WaitFinished',
          delay: 0,
          data: {
            modelId: 1,
            from: { side: 'Center', offset: 0 },
            to: { side: 'Center', offset: 0 },
            facial: 'face_normal_01'
          }
        },
        {
          type: 'Talk',
          wait: true,
          progressBehavior: 'WaitFinished',
          delay: 0,
          data: {
            speaker: '瑞希',
            content: '大家好。',
            emotion: '平静',
            modelId: 1,
            closeWindowOnFinish: true,
            actions: [{ at: 0, modelId: 1, facial: 'face_normal_01' }]
          }
        },
        {
          type: 'LayoutClear',
          wait: true,
          progressBehavior: 'WaitFinished',
          delay: 0,
          data: {
            modelId: 1,
            from: { side: 'Center', offset: 0 },
            to: { side: 'Center', offset: 0 }
          }
        },
        {
          type: 'BlackOut',
          wait: true,
          progressBehavior: 'WaitFinished',
          delay: 0,
          data: { duration: 600 }
        }
      ]
    }
    const { story: fixedSe } = validateAndFixStory(seTestStory, view)
    const seFiles = fixedSe.snippets.filter((s) => s.type === 'PlaySe').map((s) => s.data.file)
    const allowedLocalFiles = new Set(view.seDetails.map((d) => d.file))
    assert.equal(seFiles[0], 'cloud/se_run_women_001_1.mp3')
    assert.equal(seFiles[2], 'cloud/se00028_b.mp3')
    assert.equal(seFiles[3], 'cloud/se00097.mp3')
    assert.equal(seFiles[4], 'cloud/se00055_b.mp3')
    assert.ok(
      seFiles.every((f) => allowedLocalFiles.has(f)),
      `every emitted SE must exist locally, got ${JSON.stringify(seFiles)}`
    )
  } finally {
    fs.rmSync(tmpRes, { recursive: true, force: true })
  }
})
