import { actingPersonaPrompt, inferUnitFromText, normalizePjskTerminology } from '../personas'
import type { CatalogView } from '../prompt'
import {
  mergeWaitDelayIntoData,
  normalizeDialogueLineBreaks,
  normalizeSnippetDelaySeconds,
  normalizeWaitDurationMs,
  WAIT_MAX_DURATION_MS
} from '../validate'
import {
  formatDialogueLineForPrompt,
  formatPairwiseAddressBlock,
  formatPromptAdherenceBlock,
  isRecord,
  mergePairwiseAddresses,
  num,
  resolveMemberPersona,
  str
} from './helpers'
import type {
  StagedCastPlan,
  StagedDirectorReviewHints,
  StagedDirectorReviewPatch,
  StagedDirectorReviewResult,
  StagedMessages,
  StagedPromptOptions
} from './types'

/**
 * 为 staged / 统一流水线合成后的成稿构造紧凑的【导演终审】提示词：
 * 传入压缩后的片段时间线、统计摘要与局部问题句演技推荐（onlyIssues），让模型以导演身份审视并输出少量精准外科修补（绝不破坏 ttsText）。
 */
export function buildDirectorReviewPrompt(
  view: CatalogView,
  plan: StagedCastPlan,
  story: { models: Array<{ id: number }>; snippets: Array<Record<string, unknown>> },
  options: StagedPromptOptions,
  reviewHints?: StagedDirectorReviewHints
): StagedMessages {
  const snippets = story.snippets
  let talkCount = 0
  let playSeCount = 0
  let bgmCount = 0
  let standaloneMotionCount = 0
  let moveCount = 0
  let waitCount = 0

  const compactTimeline: string[] = []
  for (let i = 0; i < snippets.length; i++) {
    const s = snippets[i]
    const kind = str(s.type)
    const d = isRecord(s.data) ? s.data : {}
    if (kind === 'PlaySe') {
      playSeCount += 1
      compactTimeline.push(`[${i}] PlaySe(${str(d.file)})`)
    } else if (kind === 'ChangeBgm') {
      bgmCount += 1
      compactTimeline.push(
        `[${i}] ChangeBgm(${d.stop === true ? 'STOP' : str(d.file)}, fade=${num(d.fadeMs, 600)})`
      )
    } else if (kind === 'Motion') {
      standaloneMotionCount += 1
      compactTimeline.push(
        `[${i}] Motion(m=${num(d.modelId, -1)}, ${str(d.motion)}/${str(d.facial)})`
      )
    } else if (kind === 'Move') {
      moveCount += 1
      const to = isRecord(d.to) ? d.to : {}
      compactTimeline.push(
        `[${i}] Move(m=${num(d.modelId, -1)}->${str(to.side)}, ${str(d.motion)}/${str(d.facial)})`
      )
    } else if (kind === 'Wait') {
      waitCount += 1
      compactTimeline.push(`[${i}] Wait(${num(d.duration, 500)}ms)`)
    } else if (kind === 'Talk') {
      talkCount += 1
      const acts = Array.isArray(d.actions)
        ? (d.actions as Array<Record<string, unknown>>)
            .map(
              (a) =>
                `m${num(a.modelId, -1)}:${str(a.motion)}/${str(a.facial)}${num(a.at, 0) > 0 ? `@${num(a.at, 0)}` : ''}`
            )
            .join(',')
        : ''
      const text = formatDialogueLineForPrompt(str(d.content)).slice(0, 46).replace(/\\$/, '')
      const emo = str(d.emotion)
      const delayTag = num(s.delay, 0) > 0 ? ` delay=${num(s.delay, 0)}` : ''
      compactTimeline.push(
        `[${i}] Talk(${str(d.speaker)}${emo ? `/${emo}` : ''}${delayTag}): ${text}${acts ? ` | ${acts}` : ''}`
      )
    } else if (kind === 'LayoutAppear') {
      const mStr = str(d.motion)
      const fStr = str(d.facial)
      const to = isRecord(d.to) ? str(d.to.side) : ''
      compactTimeline.push(
        `[${i}] LayoutAppear(m=${num(d.modelId, -1)}${to ? `@${to}` : ''}${mStr || fStr ? `, ${mStr}/${fStr}` : ''})`
      )
    } else if (
      kind === 'LayoutClear' ||
      kind === 'BlackOut' ||
      kind === 'BlackIn' ||
      kind === 'AmbientColor' ||
      kind === 'ShakeScreen' ||
      kind === 'CameraZoom'
    ) {
      compactTimeline.push(`[${i}] ${kind}`)
    }
  }

  const seChoices = view.seList(options.scene, 14)
  const reviewContextText = `${options.scene}\n${plan.event}\n${plan.logline}`
  const castMotionHints = plan.cast
    .map((m) => {
      const model = view.modelById(m.modelId)
      if (!model) return ''
      const motions = view.promptMotions(model).slice(0, 14)
      const facials = view.promptFacials(model).slice(0, 12)
      const persona = resolveMemberPersona(options.personas, m, view, reviewContextText)
      const actingBrief = actingPersonaPrompt(persona, 1200)
      return `- ${m.name}(modelId=${m.modelId}) 动作样本: ${motions.join(', ')} | 表情样本: ${facials.join(', ')}${
        actingBrief ? `\n  人设演技基调：\n  ${actingBrief.replace(/\n/g, '\n  ')}` : ''
      }`
    })
    .filter(Boolean)
    .join('\n')
  const reviewUnitHint = inferUnitFromText(reviewContextText)
  const reviewAddressBlock = formatPairwiseAddressBlock({
    ...plan,
    pairwiseAddress: mergePairwiseAddresses(
      options.personas,
      plan.cast.map((c) => c.name),
      plan.pairwiseAddress,
      {
        ...(reviewUnitHint ? { unitHint: reviewUnitHint } : {}),
        ...(reviewContextText ? { contextText: reviewContextText } : {})
      }
    )
  })
  const issueHintsBlock =
    reviewHints &&
    (reviewHints.telemetrySummary ||
      (reviewHints.reviewFocusPoints?.length ?? 0) > 0 ||
      (reviewHints.actingIssueHints?.length ?? 0) > 0)
      ? [
          '',
          '## 审校重点与问题句局部演技推荐（onlyIssues）',
          ...(reviewHints.telemetrySummary ? [reviewHints.telemetrySummary] : []),
          ...(reviewHints.reviewFocusPoints?.map((p) => `- 重点核查：${p}`) ?? []),
          ...(reviewHints.actingIssueHints?.map(
            (h) =>
              `- snippets[${h.snippetIndex}](${h.speaker}): ${h.issues.join('；')}` +
              (h.recommendedFacials.length > 0
                ? ` | 推荐表情[${h.recommendedFacials.join(', ')}]`
                : '') +
              (h.recommendedMotions.length > 0
                ? ` | 推荐动作[${h.recommendedMotions.join(', ')}]`
                : '')
          ) ?? [])
        ].join('\n')
      : ''

  const adherenceBlock = formatPromptAdherenceBlock(plan, Math.max(1, talkCount))
  return {
    system: [
      '你是 Project SEKAI 视觉小说的总导演（Director Review）。请以观众和导演视角审视已合成的剧本时间线，评估：',
      '1. 戏剧弧光与句长节奏（开场抓手、情绪转折、收尾余韵）',
      '2. 情绪连贯与人物口吻',
      '3. 音频设计（开场 BGM、高潮静音切停 ChangeBgm stop:true、PlaySe 物理/情绪音效）',
      '4. 舞台节奏（Wait 呼吸留白、独立 Motion 静默反应、原地单双人焦点淡入淡出切镜；日常/谈心保持 CameraZoom 与 CharacterShake 克制不滥用）',
      '5. 表情与动作自然度（重点排查：非打招呼/告别时误用 greeting/shakehand 大挥手、双人同时大挥手或同步大动作撞拍、生气时误用 blushed/fidget/armescape、疲惫/回房时误用 face_smile/plan、非哭泣拌嘴误用 face_cry；避免机械循环，也不要无故频繁乱动）',
      '6. 用户原始要求贴合度（情节点顺序、前情只作暗示不演成后续、知识边界/秘密没有被直白说破、不知情角色没有表现得像已知、称呼严格正确）',
      '插入 ChangeBgm 时，停曲必须写 {"file":"","stop":true,"fadeMs":600}；严禁把 STOP 当文件名写进 file，也不要给日常场景硬加镜头推拉。停曲只用于不超过 2 句对白的短暂高潮静默，之后必须用 ChangeBgm 接回曲目。',
      '插入或修改 Wait 时只写 data.duration（毫秒，最长 8000），snippet.delay 必须为 0；其它片段的 delay 单位为秒（<=10），严禁把毫秒数填进 delay。',
      '若发现具体薄弱处，请在 operations 中输出精准局部修补（最多 12 条）；若成稿已经精良，operations 可为空数组。严禁编造不在清单中的动作/表情/音效，严禁输出 markdown。',
      '若通过 update_talk 修改台词正文，多行换行统一使用 \\n，严禁用 / 或 " / " 表示换行。'
    ].join('\n'),
    user: `## 场景与大纲
场景：${options.scene}
标题：${plan.title || '（无）'}
梗概：${plan.logline || plan.event}${adherenceBlock}

## 成稿统计
共 ${snippets.length} 片段 / ${talkCount} 句 Talk | PlaySe=${playSeCount} | ChangeBgm=${bgmCount} | 独立 Motion=${standaloneMotionCount} | Move=${moveCount} | Wait=${waitCount}

## 角色演技基调与可用动作/表情参考
${castMotionHints}${reviewAddressBlock}${issueHintsBlock}

## 常用 PlaySe 参考
${seChoices}

## 紧凑时间线（[index]，多行台词以 \\n 表示换行）
${compactTimeline.join('\n')}

## 输出 JSON
{
  "dramaticArc": "简评戏剧弧光与结尾",
  "emotionalContinuityAndVoice": "简评情绪连贯与人物口吻",
  "audioAndSeDesign": "简评 BGM 与 PlaySe 音效",
  "stageRhythm": "简评 Wait/Motion/Move/切镜节奏",
  "actingNaturalness": "简评表情动作自然度与多样性",
  "concreteFixes": ["发现并修补的具体点1", "..."],
  "operations": [
    { "op": "insert_before", "index": 5, "snippet": { "type": "PlaySe", "wait": false, "delay": 0, "data": { "file": "se_run_women_001_1.mp3", "volume": 0.9 } } },
    { "op": "update_acting", "index": 12, "motion": "w-normal-sigh01", "facial": "face_sad_01" }
  ]
}
只输出一个合法 JSON 对象。`
  }
}

export function normalizeDirectorReviewResult(raw: unknown): StagedDirectorReviewResult | null {
  if (!isRecord(raw)) return null
  const dramaticArc = str(raw.dramaticArc).trim()
  const emotionalContinuityAndVoice = str(raw.emotionalContinuityAndVoice).trim()
  const audioAndSeDesign = str(raw.audioAndSeDesign).trim()
  const stageRhythm = str(raw.stageRhythm).trim()
  const actingNaturalness = str(raw.actingNaturalness).trim()
  if (
    !dramaticArc &&
    !emotionalContinuityAndVoice &&
    !audioAndSeDesign &&
    !stageRhythm &&
    !actingNaturalness
  ) {
    return null
  }
  const concreteFixes = Array.isArray(raw.concreteFixes)
    ? raw.concreteFixes
        .map((x) => str(x).trim())
        .filter(Boolean)
        .slice(0, 12)
    : []
  const allowedOps = new Set([
    'update_acting',
    'update_talk',
    'insert_before',
    'insert_after',
    'delete'
  ])
  const operations: StagedDirectorReviewPatch[] = []
  if (Array.isArray(raw.operations)) {
    for (const item of raw.operations.slice(0, 12)) {
      if (!isRecord(item)) continue
      const op = str(item.op).trim()
      const index = Math.floor(num(item.index, -1))
      if (!allowedOps.has(op) || index < 0) continue
      operations.push({
        op: op as StagedDirectorReviewPatch['op'],
        index,
        ...(typeof item.motion === 'string' ? { motion: item.motion } : {}),
        ...(typeof item.facial === 'string' ? { facial: item.facial } : {}),
        ...(typeof item.content === 'string' ? { content: item.content } : {}),
        ...(typeof item.emotion === 'string' ? { emotion: item.emotion } : {}),
        ...(typeof item.delay === 'number' && Number.isFinite(item.delay)
          ? { delay: item.delay }
          : {}),
        ...(typeof item.closeWindowOnFinish === 'boolean'
          ? { closeWindowOnFinish: item.closeWindowOnFinish }
          : {}),
        ...(isRecord(item.snippet) ? { snippet: item.snippet } : {})
      })
    }
  }
  return {
    dramaticArc,
    emotionalContinuityAndVoice,
    audioAndSeDesign,
    stageRhythm,
    actingNaturalness,
    concreteFixes,
    operations
  }
}

export interface DirectorReviewPatchOptions {
  /** 角色名 -> 整数 id：把终审模型写的 "司" / "13" 归一化成合法 modelId */
  models?: ReadonlyArray<{ id: number; name?: string; fullName?: string }>
  /** 严格舞台模式：跳过目标角色不在场或 modelId 无法解析的插入片段，避免整份修补被校验打回 */
  enforceStageVisibility?: boolean
}

/**
 * 将导演终审的局部外科修补应用到剧本副本（按原始下标降序执行，避免索引漂移；保留既有 ttsText 与 Irodori Emoji 不受破坏）。
 */
export function applyDirectorReviewPatches<T extends { snippets: Array<Record<string, unknown>> }>(
  story: T,
  review: StagedDirectorReviewResult,
  options: DirectorReviewPatchOptions = {}
): { story: T; appliedCount: number; skippedCount: number } {
  const cloned = structuredClone(story)
  const snippets = cloned.snippets
  const originalLen = snippets.length
  const deleted = new Set<number>()
  let appliedCount = 0
  let skippedCount = 0

  const modelIdByName = new Map<string, number>()
  for (const model of options.models ?? []) {
    if (!Number.isInteger(model.id)) continue
    for (const key of [model.name, model.fullName]) {
      const trimmed = String(key ?? '').trim()
      if (trimmed) modelIdByName.set(trimmed, model.id)
    }
  }
  const resolveModelId = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isInteger(value)) return value
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (!trimmed) return null
      if (/^-?\d+$/.test(trimmed)) return Number(trimmed)
      return modelIdByName.get(trimmed) ?? null
    }
    return null
  }

  // 预扫描每个原始下标前后在场角色；仅用于严格舞台模式下过滤「给不在场角色插入 Motion/Move」。
  const visibleBefore: Array<Set<number>> = []
  const visibleAfter: Array<Set<number>> = []
  if (options.enforceStageVisibility) {
    const visible = new Set<number>()
    for (let index = 0; index < originalLen; index++) {
      visibleBefore[index] = new Set(visible)
      const snippet = snippets[index]
      if (isRecord(snippet)) {
        const kind = str(snippet.type)
        const data = isRecord(snippet.data) ? snippet.data : {}
        const modelId = resolveModelId(data.modelId)
        if (kind === 'LayoutAppear' && modelId !== null) visible.add(modelId)
        else if (kind === 'LayoutClear' && modelId !== null) visible.delete(modelId)
      }
      visibleAfter[index] = new Set(visible)
    }
  }

  const phaseOf = (op: StagedDirectorReviewPatch['op']): number => {
    if (op === 'insert_after') return 0
    if (op === 'update_talk' || op === 'update_acting') return 1
    if (op === 'delete') return 2
    return 3
  }

  const ordered = review.operations
    .map((op, order) => ({ op, order }))
    .sort((a, b) => {
      if (a.op.index !== b.op.index) return b.op.index - a.op.index
      const pa = phaseOf(a.op.op)
      const pb = phaseOf(b.op.op)
      if (pa !== pb) return pa - pb
      return pa === 0 || pa === 3 ? b.order - a.order : a.order - b.order
    })

  // 允许插入的安全演出辅助片段（不破坏人物在场状态机）
  const safeInsertTypes = new Set([
    'PlaySe',
    'StopSe',
    'ChangeBgm',
    'Wait',
    'Motion',
    'Move',
    'ShakeScreen',
    'ShakeWindow',
    'CharacterShake',
    'AmbientColor',
    'HideTalk'
  ])

  // 终审模型有时把停曲写成 ChangeBgm(file:"STOP")；插入前统一改成官方的 file:"" + stop:true，
  // 否则会被后续校验当成无效文件名丢弃，停曲指令直接消失。
  // 同时拦截两类 delay 单位误写：Wait 的 snippet.delay 按秒计（500/600/700 会把停顿放大到
  // 500~700 秒），以及非 Wait 片段把毫秒写进 delay；统一归一化到安全范围。
  const normalizeInsertedSnippet = (snippet: Record<string, unknown>): Record<string, unknown> => {
    const cloned = structuredClone(snippet)
    const type = str(cloned.type)
    if (type === 'ChangeBgm' && isRecord(cloned.data)) {
      const data = cloned.data
      const file = str(data.file).trim()
      if (
        data.stop === true ||
        /^(?:stop|none|off|mute|silence|静音|停止|无声)$/i.test(file) ||
        file.toLowerCase().startsWith('bgm00000')
      ) {
        data.file = ''
        data.stop = true
      }
    }
    const rawDelay = num(cloned.delay, 0)
    if (type === 'Wait') {
      if (!isRecord(cloned.data)) cloned.data = {}
      const data = cloned.data as Record<string, unknown>
      const rawDuration = num(data.duration, 0)
      if (rawDuration > 0) data.duration = normalizeWaitDurationMs(rawDuration)
      if (rawDelay > 0) {
        mergeWaitDelayIntoData(data, rawDelay, WAIT_MAX_DURATION_MS)
      }
      cloned.delay = 0
    } else {
      cloned.delay = normalizeSnippetDelaySeconds(rawDelay, 10)
    }
    if (isRecord(cloned.data) && 'modelId' in cloned.data) {
      const normalized = resolveModelId(cloned.data.modelId)
      if (normalized !== null) cloned.data.modelId = normalized
    }
    return cloned
  }

  for (const { op } of ordered) {
    const idx = op.index
    if (idx < 0 || idx >= originalLen || deleted.has(idx)) continue
    const target = snippets[idx]
    if (!isRecord(target)) continue

    if (op.op === 'delete') {
      // 安全保护：导演终审不允许误删核心在场/台词结构，仅允许删冗余 ChangeBgm/Wait/PlaySe/Motion
      const tType = str(target.type)
      if (['ChangeBgm', 'Wait', 'PlaySe', 'Motion'].includes(tType)) {
        snippets.splice(idx, 1)
        deleted.add(idx)
        appliedCount += 1
      }
      continue
    }

    if (op.op === 'insert_before' || op.op === 'insert_after') {
      if (!op.snippet || !safeInsertTypes.has(str(op.snippet.type))) continue
      const insertAt = op.op === 'insert_before' ? idx : idx + 1
      const inserted = normalizeInsertedSnippet(op.snippet)
      const insertedType = str(inserted.type)
      if (['Motion', 'Move', 'CharacterShake'].includes(insertedType)) {
        if (!isRecord(inserted.data)) inserted.data = {}
        const data = inserted.data as Record<string, unknown>
        let modelId = resolveModelId(data.modelId)
        if (modelId === null) {
          // 模型漏写 modelId 时，退而使用紧邻前一个片段的角色（通常是刚说话的说话人）。
          const previous = snippets[insertAt - 1]
          if (isRecord(previous) && isRecord(previous.data)) {
            modelId = resolveModelId(previous.data.modelId)
          }
        }
        if (modelId === null) {
          skippedCount += 1
          continue
        }
        data.modelId = modelId
        if (options.enforceStageVisibility) {
          const visibleAt = op.op === 'insert_before' ? visibleBefore[idx] : visibleAfter[idx]
          if (!visibleAt?.has(modelId)) {
            skippedCount += 1
            continue
          }
        }
      }
      // 禁止在带 delay 的 Motion 之后插入同 modelId 的 wait:false (Now) 并发 Motion：
      // 后者会立即开播、250ms 后被延迟完成的旧 Motion 反向覆盖。改为顺序等待并留出间隔。
      if (str(inserted.type) === 'Motion' && isRecord(inserted.data)) {
        const insertedModelId = num(inserted.data.modelId, -1)
        const isNow = inserted.wait === false || inserted.progressBehavior === 'Now'
        if (isNow) {
          const neighbor = snippets[insertAt - 1]
          const neighborDelay = neighbor ? num(neighbor.delay, 0) : 0
          if (
            neighbor &&
            str(neighbor.type) === 'Motion' &&
            isRecord(neighbor.data) &&
            num(neighbor.data.modelId, -1) === insertedModelId &&
            neighborDelay > 0
          ) {
            inserted.wait = true
            inserted.progressBehavior = 'WaitFinished'
            inserted.delay = Math.max(num(inserted.delay, 0), 0.8)
          }
        }
      }
      snippets.splice(insertAt, 0, inserted)
      appliedCount += 1
      continue
    }

    const d = isRecord(target.data) ? target.data : {}
    if (str(target.type) === 'Wait') {
      // Wait 永远不允许正数 snippet.delay：已有的与本次 patch 写的都合并进 data.duration
      if (num(target.delay, 0) > 0) {
        mergeWaitDelayIntoData(d, num(target.delay, 0), WAIT_MAX_DURATION_MS)
      }
      target.delay = 0
      if (typeof op.delay === 'number' && Number.isFinite(op.delay) && op.delay > 0) {
        mergeWaitDelayIntoData(d, op.delay, WAIT_MAX_DURATION_MS)
      }
    } else if (typeof op.delay === 'number' && Number.isFinite(op.delay) && op.delay >= 0) {
      target.delay = normalizeSnippetDelaySeconds(op.delay, 10)
    }
    if (op.op === 'update_talk' && str(target.type) === 'Talk') {
      if (typeof op.content === 'string' && op.content.trim()) {
        const nextContent = normalizePjskTerminology(normalizeDialogueLineBreaks(op.content).trim())
        const prevContent = normalizeDialogueLineBreaks(str(d.content)).trim()
        if (nextContent && nextContent !== prevContent) {
          d.content = nextContent
          // 仅当中文正文发生实质改写时清空旧 ttsText 以便后续重翻；未改正文时完整保留含 Irodori Emoji 的 ttsText
          if (typeof d.ttsText === 'string' && d.ttsText) delete d.ttsText
        } else if (nextContent && nextContent !== str(d.content).trim()) {
          d.content = nextContent
        }
      }
      if (typeof op.emotion === 'string') d.emotion = op.emotion
      if (typeof op.closeWindowOnFinish === 'boolean') {
        if (op.closeWindowOnFinish) d.closeWindowOnFinish = true
        else delete d.closeWindowOnFinish
      }
      appliedCount += 1
    }
    if (op.motion !== undefined || op.facial !== undefined) {
      if (str(target.type) === 'Talk') {
        const speakerId = num(d.modelId, -1)
        const acts = Array.isArray(d.actions)
          ? [...(d.actions as Array<Record<string, unknown>>)]
          : []
        const primaryIdx = acts.findIndex((a) => isRecord(a) && num(a.modelId, -1) === speakerId)
        const base: Record<string, unknown> =
          primaryIdx >= 0 ? { ...acts[primaryIdx] } : { at: 0, modelId: speakerId }
        if (typeof op.motion === 'string') {
          if (op.motion.trim()) base.motion = op.motion.trim()
          else delete base.motion
        }
        if (typeof op.facial === 'string') {
          if (op.facial.trim()) base.facial = op.facial.trim()
          else delete base.facial
        }
        if (base.motion || base.facial) {
          if (primaryIdx >= 0) acts[primaryIdx] = base
          else acts.unshift(base)
        } else if (primaryIdx >= 0) {
          acts.splice(primaryIdx, 1)
        }
        d.actions = acts
        if (op.motion !== undefined) delete d.motion
        if (op.facial !== undefined) delete d.facial
      } else {
        if (typeof op.motion === 'string') d.motion = op.motion
        if (typeof op.facial === 'string') d.facial = op.facial
      }
      appliedCount += 1
    }
    target.data = d
  }

  return { story: cloned, appliedCount, skippedCount }
}
