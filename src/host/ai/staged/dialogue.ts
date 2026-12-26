import { selectUnitFewShotExcerpts } from '../corpusExamples'
import { splitSpokenContent, type DialogueLintIssue } from '../dialogueLinter'

export { splitSpokenContent } from '../dialogueLinter'
import {
  GENERIC_PROFILE,
  dialoguePersonaPrompt,
  inferUnitFromText,
  normalizePjskTerminology
} from '../personas'
import { type CatalogView } from '../prompt'
import { normalizeDialogueLineBreaks } from '../validate'
import { sanitizeMusicNotes } from '../ttsText'
import {
  castBlock,
  cleanText,
  displayWidth,
  entriesOf,
  formatCanonGroundingBrief,
  formatDialogueLineForPrompt,
  formatDirectingAnchorBlock,
  formatPairwiseAddressBlock,
  formatPromptAdherenceBlock,
  isRecord,
  isSingleLineRequest,
  lineBudget,
  mergePairwiseAddresses,
  num,
  oneLine,
  packExcerptsCleanly,
  resolveMemberPersona,
  str,
  titleOrDefault,
  toBool,
  unwrapRecord
} from './helpers'
import type {
  DialoguePolishOptions,
  StagedCastMember,
  StagedCastPlan,
  StagedDialogue,
  StagedDialogueLine,
  StagedMessages,
  StagedPromptOptions
} from './types'

export const NATURAL_DIALOGUE_ANCHOR = [
  '## 自然口语锚点（最高优先级，压过模型默认文风）',
  '- 这是 PJSK 官方视觉小说里的真人对话，不是舞台剧、散文、辩论赛或 AI 范文。',
  '- 严禁 AI 大词与网文腔：提线木偶、伪善辞令、令人作呕、粉身碎骨、窒息的地狱、自我感动、自导自演、罪魁祸首、大逆不道、居心叵测、一具空壳、冠冕堂皇、无声风暴、终极对决、救赎、羁绊、温柔地包容、心里暖暖的、心意相通、敞开心扉、共同成长、真正的意义。',
  '- 严禁 AI 劝和/总结陈词：不要替双方做心理咨询，不要每段都收束成道理，不要说「总而言之/总的来说/换位思考/各有各的道理/我们可以先冷静一下/作为…我建议/首先…其次」。冲突就让话卡住、岔开、嘴硬或留白。',
  '- 不要让人物替观众解说气氛或主题（「超有氛围」「这就是青春啊」「这就是我们的羁绊」）。',
  '- 不要动不动每句都用「……」或「——」开头，不要复读对方刚说的词加问号，不要连续三句以上同句式、同长度。',
  '- 每个人按自己的目的说话：会抢话、答非所问、改口、说错话、用具体小事回应，不是轮流汇报心情。',
  '- 官方角色不会把关系标签挂在嘴边：恋人、伙伴、家人等关系用具体的小动作、习惯和称呼体现，不要反复说「我爱你」「我们是伙伴」这类空话。'
].join('\n')

export function buildDialoguePrompt(
  view: CatalogView,
  plan: StagedCastPlan,
  options: StagedPromptOptions
): StagedMessages {
  const singleLine =
    Boolean(plan.understanding?.singleLineRequest) || isSingleLineRequest(options.scene)
  const budget = singleLine ? 2 : lineBudget(options.targetMinutes)
  const dialogueContextText = [
    options.scene,
    plan.event,
    plan.logline,
    ...plan.outline,
    ...plan.cast.map((c) => c.role)
  ]
    .filter(Boolean)
    .join('\n')

  const castLines = plan.cast
    .map((member) => {
      const persona = resolveMemberPersona(options.personas, member, view, dialogueContextText)
      const prompt = dialoguePersonaPrompt(persona, 11000, {
        participatingCast: plan.cast.map((c) => c.name)
      })
      return [
        `### ${member.name}（say: "${member.name}"）${member.role ? ` — ${member.role}` : ''}`,
        prompt ? prompt : `角色提示词：${GENERIC_PROFILE}`
      ].join('\n')
    })
    .join('\n\n')

  const scenesSummary =
    plan.scenes && plan.scenes.length > 0
      ? plan.scenes
          .map(
            (s) =>
              `- [${s.id}] ${s.summary || '（推进剧情）'}（在场：${s.activeCast.join('、') || '全员'}${
                s.isFlashback ? '，回忆片段' : ''
              }${s.isSekai ? '，SEKAI' : ''}）`
          )
          .join('\n')
      : ''

  const outline = plan.outline.length
    ? plan.outline.map((item, index) => `${index + 1}. ${item}`).join('\n')
    : '（围绕本场事件展开）'

  const hasRagVoice = (options.ragContext?.sections?.dialogueVoice?.length ?? 0) > 0
  const u = plan.understanding
  const craftAnchors = [
    u?.openingMotif
      ? `- 开场意象：前 1~4 句让「${u.openingMotif}」以具体动作/声音/触感自然出现。`
      : '',
    u?.turningPoint
      ? `- 中段转折：在「${u.turningPoint}」这一拍让语气或话题拐弯，前后留短反应。`
      : '',
    u?.closingCallback
      ? `- 收尾回扣：结尾 2~3 句用「${u.closingCallback}」轻巧呼应，不做总结陈词。`
      : '',
    (u?.characterGoals?.length ?? 0) > 0
      ? `- 表里动机：${(u?.characterGoals ?? [])
          .map((g) => `${g.cast || '角色'}（想：${g.wants || '—'} / 藏：${g.hides || '—'}）`)
          .join('；')}（隐瞒面只从停顿/改口/岔开话题漏出）。`
      : ''
  ]
    .filter(Boolean)
    .join('\n')

  const fewShotExcerpts = hasRagVoice ? '' : selectUnitFewShotExcerpts(plan.cast, options.scene)
  const groundingBrief = formatCanonGroundingBrief({
    scene: options.scene,
    plan,
    ragContext: options.ragContext,
    stage: 'dialogue',
    maxChars: 2200
  })
  const dialogueUnitHint = inferUnitFromText(dialogueContextText)
  const mergedAddresses = mergePairwiseAddresses(
    options.personas,
    plan.cast.map((c) => c.name),
    plan.pairwiseAddress,
    {
      ...(dialogueUnitHint ? { unitHint: dialogueUnitHint } : {}),
      ...(dialogueContextText ? { contextText: dialogueContextText } : {})
    }
  )
  const addressBlock = formatPairwiseAddressBlock({ ...plan, pairwiseAddress: mergedAddresses })
  const researchBriefBlock = options.researchBrief?.trim()
    ? `\n## 前置探索核实简报（记忆线索与官方事件锚点）\n${options.researchBrief.trim()}\n`
    : ''
  const hasWxs = plan.cast.some((c) =>
    /笑梦|宁宁|司|类|emu|nene|tsukasa|rui/i.test(`${c.name} ${c.path}`)
  )
  const termHint = hasWxs
    ? '\n- 术语固定：笑梦的口号写 **Wonderhoy**，但只在真正欢快的招呼/欢呼里最多用 1 次；紧张、悲伤、严肃场景不要喊口号，也不要当语气词。宁宁的机器人写 **宁宁号**。'
    : ''

  const a = plan.cast[0]
  const b = plan.cast[1] ?? plan.cast[0]
  const c = plan.cast[2]
  const example = {
    title: plan.title || '短标题',
    turns: [
      {
        scene: plan.scenes?.[0]?.id || 's1',
        speaker: a.name,
        lines: ['今天也一起练吧。', '我把副歌重新编了一下，\n你听听看？']
      },
      ...(b && b.name !== a.name
        ? [
            {
              speaker: b.name,
              lines: [
                '诶，什么时候弄的？',
                {
                  content: '先让我再听一遍。',
                  inner: '其实有点没底，怕被听出昨晚没睡',
                  closeWindowAfter: true
                }
              ]
            }
          ]
        : []),
      ...(c
        ? [
            {
              scene: plan.scenes?.[1]?.id || 's1',
              speaker: c.name,
              lines: [{ content: '我刚到，你们已经在听新编曲了？', pauseBefore: 1.0 }]
            }
          ]
        : [])
    ]
  }

  const minLines = singleLine ? 1 : Math.max(10, Math.round(budget * 0.92))
  const maxLines = singleLine ? 3 : Math.max(14, Math.round(budget * 1.2))
  const adherenceBlock = formatPromptAdherenceBlock(plan, budget)
  const singleLineRule = singleLine
    ? '- **用户明确要求只演这一句/短句**：只输出 1~3 句台词（必须包含用户指定的原句），不要扩写前因后果，不要加其他角色台词，不要为了凑时长补写。'
    : ''

  return {
    system: [
      '你是 Project SEKAI 视觉小说编剧。这是五阶段创作的第二轮：只写台词稿（禁止写动作/表情/镜头/旁白括号）。',
      '以「出场角色完整重写人设」作为第一真相源——角色的性格、重要记忆、关系边界、语言与风格、会说与绝不会说、称呼规范压倒一切通用猜测。只输出一个 JSON 对象。',
      '用户原始要求与提示词贴合清单是最高优先级：原文里的情节点、前情背景、知识边界、称呼设定与禁忌逐字核对；前情只作背景/暗示不按顺序重演，秘密靠回避/改口/转移话题/沉默演出来不得直白说破，原文指定称呼严格照用；冲突时以用户原文为准。',
      NATURAL_DIALOGUE_ANCHOR,
      options.systemPrompt?.trim() ?? ''
    ]
      .filter(Boolean)
      .join('\n'),
    user: `## 出场角色完整人设（第一真相源：语气、记忆、禁忌与称呼严格以此为准）
${castLines}
${addressBlock}
## 本场事件与分幕
事件：${plan.event || options.scene}${plan.logline ? ` | 梗概：${plan.logline}` : ''}${plan.background ? ` | 背景：${plan.background}` : ''}
出场：
${castBlock(plan)}
${scenesSummary ? `\n分幕：\n${scenesSummary}` : ''}
大纲：
${outline}
${researchBriefBlock}${groundingBrief}${
      fewShotExcerpts ? `\n## 官方对白节奏样例（只学断句停顿，严禁照抄）\n${fewShotExcerpts}\n` : ''
    }## 写作与格式规范（目标约 ${singleLine ? '1~2' : budget} 句，范围 ${minLines}~${maxLines} 句 / ${singleLine ? '短句' : `${options.targetMinutes} 分钟`}）
- 中文输出，用 \`turns\`（\`speaker\` + \`lines\`；每条可以是字符串，或 \`{ "content": "说出口的话", "inner": "没说出口的心理" }\`，可带 \`scene\`/\`pauseBefore\` 1.0|1.5/\`closeWindowAfter\`）。
${singleLineRule}${singleLineRule ? '\n' : ''}- **台词只写说出口的话**：每一句 content 都会被该角色的语音原样念出来。**不要**在 content 里写括号内心独白、心理描写、动作、神态或旁白（\`（……好安静）\`、\`（心里一紧）\`、\`*叹气*\`、\`他转过身\` 一律禁止）。心理活动放进该行的 \`inner\`（不超过 30 字，只给配音与表演阶段当潜台词，不会显示也不会念出来）；说不出口的时刻用改口、抢话、反问来演，或用纯 \`……\` 的无声反应句（全片最多 2 句）。
- **每个人听起来都必须是不同的真人**：句长、标点、口头禅按人设拉开差距——直球的角色用感叹号、连珠炮和招牌口头禅，毒舌的角色用反问和吐槽，温和的角色才用省略号。省略号只留给真正的停顿与欲言又止，**不要动不动就以「……」开口**；日常对话里没有人整天欲言又止。
- 贴近官方连说节奏：1/3 单句短反应（>=${Math.max(4, Math.round(budget * 0.25))} 个），1/2 为 2~3 句自然连说，情绪最重处可用 5~6 条（最多 1 处）；平均 18~21 字，每行 <=30 字宽、最多 3 行。
- 像真人对话，不是轮流汇报心情：角色带着各自的目的说话，会误解、抢话、岔开话题、嘴硬、开玩笑、说一半才吐真话；情绪靠具体的话和细节透出来，不要让角色把自己的心理总结给观众听，也不要用台词交代剧情。
- **按真实场景写**：人物手上有事（道具、便当、手机、螺丝刀），台词从具体动作里长出来；每 4~6 句有一个物/动作/声音推进，不要站着互相总结心情。
- **情绪三拍**：先掩饰或岔开，再漏出一半（改口、停顿、说错话），最后才承认或爆发；每场至少一次「话到嘴边又咽回去」。
- **各说各的**：每个人带着自己的目的进场，会答非所问、抢话、把话题拉回自己关心的事，不要每句都精准回应上一句。
- **去掉 AI 升华腔**：严禁「不是A，是B」式解释句（「你演的不是色欲，是舍不得」「不是想占有，是怕失去」「那不是你的错，只是……」），这是 AI 最爱的总结句式，全片至多 1 次；也不要让人物替观众解说气氛或主题（「超有氛围」「这就是青春啊」）。想表达反差就说具体的事、举具体的例子，或者干脆说错话、答非所问。
- **每个人至少一句只有他会说的话**：招牌口癖、独特比喻、说话顺序或关注点（司的夸张自夸、类的绕弯观察、宁宁的冷吐槽、笑梦的跳跃联想、咲希的体贴先于自己……），但不能变成口头禅复读。${
      plan.cast.length >= 3 && !singleLine
        ? `\n- **全员都要开口**：出场角色共 ${plan.cast.length} 人（${plan.cast.map((c) => c.name).join('、')}），除用户明确设定为沉默的角色外，**每个人都必须至少有 1 句开口台词**，不能只写其中两三个人而漏掉其他人。分幕里的「在场」只是该幕起手镜头站位（Normal 每次最多 2 人同屏），其他出场角色通过轮换上场加入对话，宿主会自动安排他们入场，不要因为起手没站在镜头里就不给他们写台词。`
        : ''
    }
- Show, Don't Tell：禁止心理咨询套话、AI 总结腔与结尾说教，允许抢话、欲言又止（……、——）与日常余韵收尾。${craftAnchors ? `\n${craftAnchors}` : ''}${adherenceBlock}${termHint}

## 输出 JSON
${JSON.stringify(example, null, 2)}

只输出 JSON 对象本身。`
  }
}

function resolveDialogueSpeaker(plan: StagedCastPlan, value: unknown): StagedCastMember | null {
  const text = str(value).trim()
  if (!text) return null
  const lower = text.toLowerCase().replace(/\s+/g, '')
  return (
    plan.cast.find((member) => {
      const name = member.name.toLowerCase().replace(/\s+/g, '')
      const full = member.fullName.toLowerCase().replace(/\s+/g, '')
      if (name === lower || full === lower || String(member.modelId) === text) return true
      // 模型偶尔写全名/短名/带称呼的变体（「凤笑梦」「天马司君」）：长名互相包含也算命中，
      // 单字短名只做精确匹配，避免「司」误吞「司仪」之类的词。
      if (name.length >= 2 && (lower.includes(name) || name.includes(lower))) return true
      if (full.length >= 2 && (lower.includes(full) || full.includes(lower))) return true
      return false
    }) ?? null
  )
}

export function normalizeDialogue(
  raw: unknown,
  plan: StagedCastPlan,
  maxLines = 120,
  emotionLabels?: string[]
): StagedDialogue | null {
  const doc = unwrapRecord(raw, ['dialogue', 'story', 'plan'])
  if (!isRecord(doc)) return null
  const labels = (emotionLabels ?? []).map((label) => label.trim()).filter(Boolean)
  const requiredQuotes = (plan.understanding?.quotedLines ?? [])
    .map((quote) => quote.trim())
    .filter(Boolean)
  const lines: StagedDialogueLine[] = []

  const pushLine = (
    member: StagedCastMember,
    content: string,
    rawEmotion: unknown,
    meta: {
      sceneId?: unknown
      pauseBefore?: unknown
      closeWindowAfter?: unknown
      windowDisplayMode?: unknown
      effect?: unknown
      inner?: unknown
    } = {}
  ): void => {
    const rawContent = str(content)
    const hasRequiredQuote = requiredQuotes.some((quote) => rawContent.includes(quote))
    const text = sanitizeMusicNotes(cleanText(rawContent, hasRequiredQuote), member.name)
    if (!text) return
    const emotionValue = str(rawEmotion).trim()
    const emotion =
      labels.length > 0 ? (labels.includes(emotionValue) ? emotionValue : '') : emotionValue
    const pauseRaw = num(meta.pauseBefore, 0)
    const pauseBefore = pauseRaw >= 1.25 ? 1.5 : pauseRaw >= 0.75 ? 1.0 : pauseRaw >= 0.4 ? 0.5 : 0
    const sceneId = str(meta.sceneId).trim()
    const closeWindowAfter = toBool(meta.closeWindowAfter)
    const rawWindowDisplayMode = str(meta.windowDisplayMode).trim()
    const windowDisplayMode =
      rawWindowDisplayMode === 'Thinking' || rawWindowDisplayMode === 'Normal'
        ? rawWindowDisplayMode
        : undefined
    const rawEff = str(meta.effect).trim()
    const effect =
      rawEff === 'Normal' || rawEff === 'Internal' || rawEff === 'Overlap' ? rawEff : undefined
    // 潜台词只给声演与表演阶段看：压成一行并限长，绝不进入成片
    const inner = oneLine(meta.inner, 60)
    lines.push({
      id: `l${lines.length + 1}`,
      speaker: member.name,
      content: text,
      ...(inner ? { inner } : {}),
      ...(emotion ? { emotion } : {}),
      ...(sceneId ? { sceneId } : {}),
      ...(pauseBefore > 0 ? { pauseBefore } : {}),
      ...(closeWindowAfter ? { closeWindowAfter: true } : {}),
      ...(windowDisplayMode ? { windowDisplayMode } : {}),
      ...(effect ? { effect } : {})
    })
  }

  const turns = Array.isArray(doc.turns) ? doc.turns : []
  if (turns.length > 0) {
    for (const turn of turns) {
      if (!isRecord(turn)) continue
      const member = resolveDialogueSpeaker(
        plan,
        turn.speaker ?? turn.say ?? turn.cast ?? turn.name
      )
      if (!member) continue
      const turnEmotion = turn.emotion
      const turnScene = turn.scene ?? turn.sceneId
      const rawLines = Array.isArray(turn.lines) ? turn.lines : [turn]
      for (let i = 0; i < rawLines.length; i++) {
        const rawLine = rawLines[i]
        const content = isRecord(rawLine)
          ? (rawLine.content ?? rawLine.text ?? rawLine.line)
          : rawLine
        pushLine(
          member,
          str(content),
          isRecord(rawLine) ? (rawLine.emotion ?? turnEmotion) : turnEmotion,
          {
            sceneId: isRecord(rawLine)
              ? (rawLine.scene ?? rawLine.sceneId ?? turnScene)
              : turnScene,
            pauseBefore: isRecord(rawLine) ? rawLine.pauseBefore : i === 0 ? turn.pauseBefore : 0,
            closeWindowAfter: isRecord(rawLine)
              ? rawLine.closeWindowAfter
              : i === rawLines.length - 1
                ? turn.closeWindowAfter
                : false,
            windowDisplayMode: isRecord(rawLine)
              ? rawLine.windowDisplayMode
              : turn.windowDisplayMode,
            effect: isRecord(rawLine) ? rawLine.effect : turn.effect,
            inner: isRecord(rawLine)
              ? (rawLine.inner ?? rawLine.thought ?? rawLine.subtext)
              : turn.inner
          }
        )
      }
    }
  }

  if (lines.length === 0) {
    const body = entriesOf(doc.lines ?? doc.dialogue ?? doc.beats)
    for (const item of body) {
      if (!isRecord(item)) continue
      const member = resolveDialogueSpeaker(
        plan,
        item.speaker ?? item.say ?? item.cast ?? item.name
      )
      if (!member) continue
      pushLine(member, str(item.content ?? item.text ?? item.line), item.emotion, {
        sceneId: item.scene ?? item.sceneId,
        pauseBefore: item.pauseBefore,
        closeWindowAfter: item.closeWindowAfter,
        windowDisplayMode: item.windowDisplayMode,
        effect: item.effect,
        inner: item.inner ?? item.thought ?? item.subtext
      })
    }
  }

  if (lines.length > maxLines) lines.length = maxLines
  const allowSingleLine = Boolean(plan.understanding?.singleLineRequest)
  if (lines.length < (allowSingleLine ? 1 : 2)) return null
  return { title: titleOrDefault(doc.title, plan.title), lines }
}

/**
 * 台词稿漏掉出场角色时的定点修复：用户点名的角色一句都没说，不能把他们的戏
 * 并进另一个人的独白里；要求模型基于上一轮稿重写完整 turns，让缺失角色各自开口。
 */
export function buildDialogueMissingCastPrompt(
  view: CatalogView,
  plan: StagedCastPlan,
  options: StagedPromptOptions,
  previous: StagedDialogue,
  missing: readonly string[]
): StagedMessages {
  const base = buildDialoguePrompt(view, plan, options)
  const missingList = missing.map((name) => name.trim()).filter(Boolean)
  const previousJson = JSON.stringify(previous, null, 2)
  return {
    system: base.system.replace(
      '第二轮：只写台词稿',
      'dialogue-cast-repair 阶段：补齐缺失角色的台词'
    ),
    user: `${base.user}\n\n## 上一轮台词稿的问题
出场角色 ${missingList.join('、')} 一句台词都没有。用户明确要求/剧情需要这些角色参与，不能把他们的戏并进别人的独白里，也不能让在场角色对着空气说话。
请基于上一轮台词稿重写完整台词稿：保留已有剧情走向、用户指定台词与说话人顺序，让 ${missingList.join('、')} 各自开口（每人至少 1~2 句），并把原本由别人代说的内容改回本人说。

上一轮台词稿：
${previousJson.slice(0, 8000)}

只输出完整的 turns JSON 对象。`
  }
}

export function buildDialogueRepairPrompt(
  view: CatalogView,
  plan: StagedCastPlan,
  options: StagedPromptOptions,
  previous: unknown
): StagedMessages {
  const base = buildDialoguePrompt(view, plan, options)
  const raw = typeof previous === 'string' ? previous : JSON.stringify(previous)
  return {
    system: base.system,
    user: `${base.user}\n\n## 上一轮的问题
上一轮没有给出至少 2 条可用的台词：必须用 turns 数组，每个 turn 同时有 speaker（上面列出的出场角色之一）
和 lines（1~6 条台词字符串）。
上一轮的输出开头如下：
${raw.slice(0, 4000)}

请按上面的角色提示词和格式重写完整台词稿，只输出 JSON 对象。`
  }
}

/**
 * 必引台词缺失时的最小修复提示：保留上一轮台词稿的说话人、顺序与绝大多数台词，
 * 只把用户指定但被改写/漏掉的句子逐字逐标点补回，避免整场重写导致新的走样。
 */
export function buildDialogueQuoteRepairPrompt(
  view: CatalogView,
  plan: StagedCastPlan,
  options: StagedPromptOptions,
  previous: StagedDialogue,
  missingQuotes: readonly string[]
): StagedMessages {
  const base = buildDialoguePrompt(view, plan, options)
  const quotes = missingQuotes.map((quote) => quote.trim()).filter(Boolean)
  const quoteList = quotes.map((quote) => `- 「${quote}」`).join('\n')
  const previousJson = JSON.stringify(previous, null, 2)
  return {
    system: base.system.replace('第二轮：只写台词稿', 'dialogue-repair 阶段：只修复用户必引台词'),
    user: `${base.user}\n\n## 上一轮必引台词缺失
上一轮台词稿没有逐字逐标点原样保留以下用户指定台词：
${quoteList}

上一轮台词稿：
${previousJson.slice(0, 8000)}

请基于上一轮台词稿做最小修改：保留原有说话人、顺序与绝大多数台词，只把上面列出的必引台词逐字逐标点原样补进最合适的某一句（可以替换相近的改写句，也可以在该说话人原有句子里接上），不要改动无关句子，不要新增动作/旁白括号。仍然只输出完整的 turns JSON 对象。`
  }
}

export function buildDialogueLengthPrompt(
  view: CatalogView,
  plan: StagedCastPlan,
  options: StagedPromptOptions,
  previous: unknown,
  actualLines: number,
  requiredLines: number,
  requiredChars = 0
): StagedMessages {
  const base = buildDialoguePrompt(view, plan, options)
  const raw = typeof previous === 'string' ? previous : JSON.stringify(previous)
  const budget = lineBudget(options.targetMinutes)
  const maxBudgetLines = Math.max(14, Math.round(budget * 1.2))
  const effectiveRequired = Math.min(requiredLines, Math.max(10, Math.round(budget * 1.05)))
  const upper = Math.min(
    maxBudgetLines,
    Math.max(effectiveRequired + 2, Math.round(effectiveRequired * 1.15))
  )
  const effectiveRequiredChars =
    requiredChars > 0 ? Math.min(requiredChars, Math.round(budget * 20)) : 0
  const actualChars = countDialogueChars(
    (() => {
      try {
        const parsed = typeof previous === 'string' ? JSON.parse(previous) : previous
        return parsed as StagedDialogue
      } catch {
        return { title: '', lines: [] }
      }
    })()
  )
  const charRule = effectiveRequiredChars
    ? `- 总字数控制在 ${effectiveRequiredChars}~${Math.round(budget * 24)} 字（上一轮约 ${actualChars} 字），平均每句 16~20 字；`
    : ''
  const actualMean = actualLines > 0 ? (actualChars / actualLines).toFixed(1) : '0'
  const longRule = effectiveRequiredChars
    ? `- 上一轮平均每句只有 ${actualMean} 字；这一轮把部分碎句充实到 15 字以上，2~6 字短反应占约 1/6 即可。`
    : ''
  const castNames = plan.cast.map((c) => c.name).join('、')
  const lengthProblemNote =
    actualLines >= effectiveRequired
      ? `上一轮已有 ${actualLines} 句台词（已达到约 ${budget} 句目标），但总字数略少（约 ${actualChars} 字）。请保持总句数严格在 ${Math.max(actualLines, effectiveRequired)}~${upper} 句以内，仅适度充实过于单薄的句子，**严禁为了凑字数增加多余独白或拉长超过 ${upper} 句**：`
      : `上一轮只写了 ${actualLines} 句台词${effectiveRequiredChars ? `、约 ${actualChars} 字` : ''}，\n少于要求的 ${effectiveRequired} 句${effectiveRequiredChars ? ` / ${effectiveRequiredChars} 字` : ''}。请保留原来的小事件和人物关系，\n重写一份完整台词稿：\n- 总句数严格控制在 ${effectiveRequired}~${upper} 句（目标约 ${budget} 句，禁止超预算注水），仍然用 turns 结构，每个 turn 1~6 条 lines；`
  return {
    system: base.system,
    user: `${base.user}\n\n## 上一轮的问题
${lengthProblemNote}
${charRule}
${longRule}
- 不要靠重复台词凑数；补足对话的来回、停顿、短反应和情绪铺垫；
- 出场角色仍限定在 ${castNames}，不要旁白和动作描写。
上一轮的输出开头如下：
${raw.slice(0, 4000)}

只输出 JSON 对象本身，不要 markdown 或解释。`
  }
}

export const countDialogueChars = (dialogue: StagedDialogue): number =>
  dialogue.lines.reduce((sum, line) => sum + Array.from(line.content.replace(/\s/g, '')).length, 0)

/**
 * 把同角色相邻的两条短句并回一条 Talk（不改写任何一个字）。
 */
export function condenseDialogue(dialogue: StagedDialogue, targetLines: number): StagedDialogue {
  const maxMerges = Math.max(
    0,
    Math.min(
      Math.max(1, Math.floor(dialogue.lines.length * 0.25)),
      dialogue.lines.length - Math.max(2, targetLines)
    )
  )
  if (maxMerges === 0) return dialogue

  const lines: StagedDialogueLine[] = []
  let merges = 0
  const endPunctuation = /[。！？!?…—、，,.\s～♪」』）)]$/
  for (let index = 0; index < dialogue.lines.length; index++) {
    const line = dialogue.lines[index]
    const next = dialogue.lines[index + 1]
    const length = (value: string): number => Array.from(value.replace(/\s/g, '')).length
    if (
      merges < maxMerges &&
      next &&
      line.speaker === next.speaker &&
      line.emotion === next.emotion &&
      line.sceneId === next.sceneId &&
      !line.closeWindowAfter &&
      !next.pauseBefore &&
      length(line.content) >= 7 &&
      length(next.content) >= 7 &&
      endPunctuation.test(line.content) &&
      displayWidth(line.content) + displayWidth(next.content) <= 44
    ) {
      lines.push({
        ...line,
        content: line.content + next.content,
        ...(next.closeWindowAfter ? { closeWindowAfter: true } : {}),
        ...(line.inner || next.inner
          ? { inner: [line.inner, next.inner].filter(Boolean).join('；') }
          : {})
      })
      merges += 1
      index += 1
      continue
    }
    lines.push(line)
  }
  return { ...dialogue, lines }
}

/** 给被点名或全部说话者提供完整语言风格/会说与绝不会说/称呼基线，确保润色与 Critic 贴合重写人设。 */
function formatSpeakerVoiceBlock(
  plan: StagedCastPlan,
  dialogue: StagedDialogue,
  flaggedIds: string[],
  options: DialoguePolishOptions,
  allSpeakers = false
): string {
  if (!options.personas || options.personas.length === 0) return ''
  const flagged = new Set(flaggedIds)
  const speakers = allSpeakers
    ? new Set(plan.cast.map((c) => c.name))
    : new Set(dialogue.lines.filter((line) => flagged.has(line.id)).map((line) => line.speaker))
  const contextText = `${options.scene ?? ''}\n${plan.event}\n${plan.logline}`
  const rows: string[] = []
  for (const name of speakers) {
    const member = plan.cast.find((entry) => entry.name === name)
    if (!member) continue
    const persona = resolveMemberPersona(options.personas, member, options.view, contextText)
    const prompt = dialoguePersonaPrompt(persona, 3200, {
      participatingCast: plan.cast.map((c) => c.name)
    }).trim()
    if (!prompt) continue
    rows.push(`### ${name}\n${prompt}`)
  }
  return rows.length > 0
    ? `## 说话者口吻基线（严格核对「语言与风格」「会说与绝不会说」「称呼」「核心禁忌」）\n${rows.join('\n\n')}\n\n`
    : ''
}

export function buildDialoguePolishPrompt(
  plan: StagedCastPlan,
  dialogue: StagedDialogue,
  issues: DialogueLintIssue[],
  options: DialoguePolishOptions = {}
): StagedMessages {
  const flaggedIds = Array.from(new Set(issues.map((i) => i.lineId)))
  const issueMap = new Map<string, string[]>()
  for (const issue of issues) {
    const list = issueMap.get(issue.lineId) ?? []
    list.push(issue.message)
    issueMap.set(issue.lineId, list)
  }

  const lineBlocks = flaggedIds
    .map((id) => {
      const idx = dialogue.lines.findIndex((l) => l.id === id)
      if (idx < 0) return ''
      const prev = idx > 0 ? dialogue.lines[idx - 1] : null
      const curr = dialogue.lines[idx]
      const next = idx + 1 < dialogue.lines.length ? dialogue.lines[idx + 1] : null
      const reasons = (issueMap.get(id) ?? []).join('；')
      return [
        `### 目标句 ${curr.id}（${curr.speaker}）`,
        prev ? `前一句（${prev.speaker}）：${formatDialogueLineForPrompt(prev.content)}` : '',
        `原句：${formatDialogueLineForPrompt(curr.content)}`,
        next ? `后一句（${next.speaker}）：${formatDialogueLineForPrompt(next.content)}` : '',
        `问题：${reasons}`
      ]
        .filter(Boolean)
        .join('\n')
    })
    .filter(Boolean)
    .join('\n\n')

  const polishContextText = [options.scene ?? '', plan.event, plan.logline]
    .filter(Boolean)
    .join('\n')
  const polishUnitHint = inferUnitFromText(polishContextText)
  const mergedAddresses = mergePairwiseAddresses(
    options.personas ?? [],
    plan.cast.map((c) => c.name),
    plan.pairwiseAddress,
    {
      ...(polishUnitHint ? { unitHint: polishUnitHint } : {}),
      ...(polishContextText ? { contextText: polishContextText } : {})
    }
  )
  const addressBlock = formatPairwiseAddressBlock({ ...plan, pairwiseAddress: mergedAddresses })
  const anchorBlock = formatDirectingAnchorBlock(plan)
  const adherenceBlock = formatPromptAdherenceBlock(plan, dialogue.lines.length)
  const userPrompt = packExcerptsCleanly([options.scene ?? ''], 900)
  const speakerVoiceBlock = formatSpeakerVoiceBlock(plan, dialogue, flaggedIds, options)
  const voiceSamples = packExcerptsCleanly(options.ragContext?.sections?.dialogueVoice ?? [], 900)
  const example = {
    replacements: flaggedIds.slice(0, 2).map((id) => ({
      id,
      content: '改写后的自然口语台词（不含动作旁白）'
    }))
  }

  return {
    system: [
      '你是 Project SEKAI 官方剧情的台词精修编辑（dialogue-polish）。',
      '只做外科手术式逐句改写：仅改写下方点名的问题句，保持原意、角色口吻与字数规模，不增删句子，不改说话人。只输出一个 JSON 对象。',
      '不得违反用户原始要求里的情节点、前情、知识边界、称呼与禁忌；秘密不能被改成直白说破，称呼不得改错。'
    ].join('\n'),
    user: `${anchorBlock}${addressBlock}${
      userPrompt ? `## 用户原始需求\n${userPrompt}\n\n` : ''
    }${adherenceBlock}${adherenceBlock ? '\n\n' : ''}${speakerVoiceBlock}${
      voiceSamples
        ? `## 官方口吻参照（只学称呼、断句、停顿与潜台词，严禁照抄原句）\n${voiceSamples}\n\n`
        : ''
    }## 需要改写的问题句
${lineBlocks}

## 改写要求
- 仅输出 \`replacements\` 数组，每项含 \`id\` 与改写后的 \`content\`。
- 去掉 AI 心理咨询套话、动作旁白与说教总结，改用具体细节、停顿（……、——）或侧面回应表达。
- 省略号只留给真正的欲言又止：若问题是省略号过载，必须把普通陈述句里的「……」删掉或改成句号/逗号，把含省略号句占比压到 25% 以下。
- 保持该说话者的语感（口头禅、句尾习惯、称呼方式）；不要把所有人都改成同一种温和口吻。
- 若问题写着「用户明确要求」或「官方钩子」，就把缺失的人/物/事自然带进这一句（用具体名词，不要另起一段解释）。
- 若问题是结尾说教，就用开场意象或日常小约定轻巧回扣，不作总结陈词。
- 严格遵守称呼表，每行不超过 30 字宽，最多 3 行。
- 多行台词的换行统一使用 \`\\n\`，严禁用 \`/\` 或 \` / \` 表示换行。

## 输出 JSON
${JSON.stringify(example, null, 2)}

只输出 JSON 对象本身，不要 markdown 或解释。`
  }
}

/**
 * Stage 2.5 人设 Critic 精修提示词（供 hybrid / 增强润色阶段核查台词是否背离重写人设）：
 * 逐句对照角色「语言与风格」「会说与绝不会说」「称呼规范」与剧情潜台词深度，仅对明显偏离人设/偏平淡的句子做外科微调。
 */
export function buildPersonaCriticPrompt(
  plan: StagedCastPlan,
  dialogue: StagedDialogue,
  options: DialoguePolishOptions = {},
  issues: DialogueLintIssue[] = []
): StagedMessages {
  const polishContextText = [options.scene ?? '', plan.event, plan.logline]
    .filter(Boolean)
    .join('\n')
  const polishUnitHint = inferUnitFromText(polishContextText)
  const mergedAddresses = mergePairwiseAddresses(
    options.personas ?? [],
    plan.cast.map((c) => c.name),
    plan.pairwiseAddress,
    {
      ...(polishUnitHint ? { unitHint: polishUnitHint } : {}),
      ...(polishContextText ? { contextText: polishContextText } : {})
    }
  )
  const addressBlock = formatPairwiseAddressBlock({ ...plan, pairwiseAddress: mergedAddresses })
  const anchorBlock = formatDirectingAnchorBlock(plan)
  const speakerVoiceBlock = formatSpeakerVoiceBlock(plan, dialogue, [], options, true)
  const issueNote =
    issues.length > 0
      ? `\n## 规则 Linter 已发现问题（必须一并修复）\n${issues
          .map((i) => `- [${i.lineId}] (${i.code}) ${i.message}`)
          .join('\n')}\n`
      : ''
  const linesBlock = dialogue.lines
    .map(
      (line) =>
        `- ${line.id} ${line.speaker}：${formatDialogueLineForPrompt(line.content)}${
          line.inner ? `（潜台词：${line.inner}）` : ''
        }`
    )
    .join('\n')
  const userPrompt = packExcerptsCleanly([options.scene ?? ''], 1500)
  const adherenceBlock = formatPromptAdherenceBlock(plan, dialogue.lines.length)

  return {
    system: [
      '你是 Project SEKAI 重写人设审校 Critic（dialogue-persona-critic）。',
      '你的任务是逐句对照每个角色的真实重写人设（「语言与风格」「会说与绝不会说」「人际称呼」「心理模型」），找出仍然像通用 AI、OOC、称呼写错、或潜台词太直白浅薄的台词，给出精准外科替换；已经贴合人设的句子不要改动。',
      '同时对照用户原始需求核对贴合度：情节点有没有演到、风格有没有走样。',
      '只输出 JSON 对象：{"critique":"简评","replacements":[{"id":"l3","content":"...","inner":"可选的潜台词"}]}；若全篇都已足够贴合人设，replacements 输出空数组 []。'
    ].join('\n'),
    user: `${anchorBlock}${addressBlock}${speakerVoiceBlock}${
      userPrompt ? `## 用户原始需求（逐条核对贴合度）\n${userPrompt}\n\n` : ''
    }${adherenceBlock}${issueNote}## 待审校台词稿（共 ${dialogue.lines.length} 句）
${linesBlock}

## 审校清单
1. 核对每句用词是否符合该角色的「语言与风格」「会说与绝不会说」（如奏禁用～/♪、真冬低平破碎留白、瑞希表面轻快暗藏闪避、优男/优等生面具边界）。
2. 核对称呼是否严格符合「角色两两称呼表」，不得把姓氏/网名/正式称呼混用。
3. 将直白说教或平淡应付的台词改写为更有潜台词、动作留白或真实记忆呼应的对白（禁止夹带括号动作描写；每行 <=30 字宽、最多 3 行）。
4. 贴合用户原始需求：每个情节点都要真的演出来（不是被角色一句话复述），顺序与因果不走样，风格基调贯穿到底，用户给出的台词原样出现；用户点名的扮演/剧中剧分配（含黑衣人、旁白等小角色）必须由角色亲口说出来；前情只作背景/暗示，不按顺序演成后续情节；知识边界/秘密必须靠回避、改口、转移话题或沉默演出来，不能由角色直白说破，也不能让不知情角色表现得像已知；用户指定称呼严格照用；走样处按用户的版本改回。
5. 台词只留说出口的话：内心独白不能留在 content 里（会被语音念出来）——改成说出口的话，或改成纯「……」的无声反应并把心理写进该行的 \`inner\`。省略号只留给真正的停顿，Linter 点名「以省略号开头」的句子去掉开头的「……」，改回这个角色平时的语气；全场含省略号句超过 30% 时把普通陈述句的省略号删掉/改句号，切实压低比例。
6. 多行台词的换行统一使用 \`\\n\`，严禁用 \`/\` 或 \` / \` 表示换行。
7. 去掉 AI 升华腔：「不是A，是B」式解释句（「不是想占有，是怕失去」「那不是你的错，只是……」）全片至多 1 次，多出来的改成具体细节、举例或答非所问；也不要让人物替观众解说气氛或主题。
8. 场景质感与私人小习惯有没有真的长进台词里；重要情绪是不是一步到位（应该先掩饰、再漏出一半、最后才承认或爆发），有没有「话到嘴边又咽回去」的拍子。

只输出 JSON 对象：{"critique":"...","replacements":[{"id":"...","content":"...","inner":"..."}]}`
  }
}

export function applyDialoguePolish(
  dialogue: StagedDialogue,
  raw: unknown,
  allowedIds: Set<string>
): StagedDialogue {
  const doc = isRecord(raw) ? raw : {}
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(doc.replacements)
      ? doc.replacements
      : Array.isArray(doc.lines)
        ? doc.lines
        : []

  const replacementMap = new Map<string, { content: string; inner?: string }>()
  for (const item of list) {
    if (!isRecord(item)) continue
    const id = str(item.id ?? item.lineId).trim()
    if (!id || !allowedIds.has(id)) continue
    const speaker = dialogue.lines.find((line) => line.id === id)?.speaker ?? ''
    const content = sanitizeMusicNotes(
      normalizePjskTerminology(
        normalizeDialogueLineBreaks(str(item.content ?? item.text ?? item.line)).trim()
      ),
      speaker
    )
    if (!content) continue
    // 润色可以顺带补潜台词；没有给 inner 时保留原有的
    const inner = oneLine(item.inner ?? item.thought, 60)
    replacementMap.set(id, { content, ...(inner ? { inner } : {}) })
  }
  if (replacementMap.size === 0) return dialogue

  return {
    ...dialogue,
    lines: dialogue.lines.map((line) => {
      const updated = replacementMap.get(line.id)
      return updated
        ? { ...line, content: updated.content, ...(updated.inner ? { inner: updated.inner } : {}) }
        : line
    })
  }
}

/** 整句都是内心独白时改用的无声反应句：只显示、不配音。 */
const SILENT_REACTION = '……'

/**
 * 台词只留说出口的话（确定性兜底）：台词会被角色语音逐字念出来，
 * 夹在里面的内心独白、动作与旁白一经念出就穿帮。
 *
 * - 内心独白改存进 `inner`，只给声演与表演阶段当潜台词，不显示也不配音；
 * - 整句都是内心独白的改成无声的「……」反应句，同一角色连续两句只留一句；
 * - 括号里的舞台动作提示直接丢弃。
 */
export function stripSpokenInnerMonologue(
  dialogue: StagedDialogue,
  protectedQuotes: readonly string[] = []
): StagedDialogue {
  const hasSpeech = (text: string): boolean => /[\p{L}\p{N}]/u.test(text)
  const kept: StagedDialogueLine[] = []

  const pushSilent = (line: StagedDialogueLine, inner: string): void => {
    const previous = kept[kept.length - 1]
    if (previous && previous.speaker === line.speaker && previous.content === SILENT_REACTION) {
      const merged = [previous.inner, inner].filter(Boolean).join('；')
      if (merged) previous.inner = merged
      return
    }
    kept.push({ ...line, content: SILENT_REACTION, ...(inner ? { inner } : {}) })
  }

  for (const line of dialogue.lines) {
    const original = line.content.trim()
    const protectedQuote = protectedQuotes.find((quote) => quote && original.includes(quote))
    const { spoken, inner } = splitSpokenContent(original)
    const innerText = [line.inner?.trim() ?? '', ...inner].filter(Boolean).join('；').slice(0, 80)
    let next: StagedDialogueLine | null = null
    let silent = false
    if (!hasSpeech(original)) {
      // 原本就是「……」「——」这类无声句：原样保留（被括号包着的去掉括号）
      next = /[（()）]/.test(original) ? { ...line, content: SILENT_REACTION } : line
    } else if (hasSpeech(spoken)) {
      next =
        spoken === original && innerText === (line.inner ?? '')
          ? line
          : { ...line, content: spoken, ...(innerText ? { inner: innerText } : {}) }
    } else {
      silent = true
    }
    // 常规清理会删掉/改坏用户必引原句时保留原句，不剥离其中的括号内容。
    if (protectedQuote && (silent || !next || !next.content.includes(protectedQuote))) {
      kept.push(line)
      continue
    }
    if (silent) pushSilent(line, innerText)
    else if (next) kept.push(next)
  }

  return {
    ...dialogue,
    lines: kept.map((line, index) =>
      line.id === `l${index + 1}` ? line : { ...line, id: `l${index + 1}` }
    )
  }
}
