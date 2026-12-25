/**
 * Host 资源拉取与云端目录模块共用的小工具与常量。
 */
import fs from 'node:fs'
import path from 'node:path'

export const MOTION_BUNDLES_SIDECAR = '.motion-bundles.json'

export interface ModelMotionEntry {
  File: string
  FadeInTime: number
  FadeOutTime: number
}

/**
 * 读取 model3.json `FileReferences.Motions` 里文件确实存在的动作登记。
 * 文件不存在或 JSON 读不出来时返回空对象。
 */
export function readModelMotionIndex(modelJsonPath: string): Record<string, ModelMotionEntry[]> {
  let parsed: { FileReferences?: { Motions?: Record<string, ModelMotionEntry[]> } }
  try {
    parsed = JSON.parse(fs.readFileSync(modelJsonPath, 'utf-8'))
  } catch {
    return {}
  }
  const indexed = parsed?.FileReferences?.Motions
  if (!indexed) return {}
  const modelDir = path.dirname(modelJsonPath)
  const out: Record<string, ModelMotionEntry[]> = {}
  for (const [name, list] of Object.entries(indexed)) {
    const fileRel = Array.isArray(list) ? list[0]?.File : undefined
    if (fileRel && fs.existsSync(path.join(modelDir, ...fileRel.split('/')))) {
      out[name] = list
    }
  }
  return out
}

export interface MotionDonorSource {
  id: string
  characterId: number | null
  isDefault?: boolean
  /** 实际可用的身体动作（非 face_）；空数组表示这套服装自己没有动作 */
  motions: string[]
}

/**
 * 模型自己的动作包为空时，从同一角色的其它服装里挑一套可借用动作的来源。
 *
 * 上游动作包按角色发布，个别角色的整代基础包是空的（例如 v1 冬弥），
 * 而同一角色的各套服装骨架参数一致，动作曲线可以跨服装复用。
 * 优先级：同世代（v2_ / v1）→ 默认服装 → id 字典序，保证结果确定。
 */
export function pickMotionDonor<T extends MotionDonorSource>(
  target: Pick<MotionDonorSource, 'id' | 'characterId'>,
  candidates: readonly T[]
): T | null {
  const unusable = (id: string): boolean =>
    /(?:^|[_-])back(?:\d*)$/i.test(id) || /black\d*$/i.test(id)
  const isV2 = (id: string): boolean => id.startsWith('v2_')

  if (typeof target.characterId === 'number') {
    const pool = candidates.filter(
      (candidate) =>
        candidate.characterId === target.characterId &&
        candidate.id !== target.id &&
        candidate.motions.length > 0 &&
        !unusable(candidate.id)
    )
    if (pool.length === 0) return null
    return [...pool].sort(
      (a, b) =>
        Number(isV2(b.id) === isV2(target.id)) - Number(isV2(a.id) === isV2(target.id)) ||
        Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)) ||
        a.id.localeCompare(b.id)
    )[0]
  }

  // 配角/NPC（characterId=null）只能从同系人物变体借用（如 sub_rilley ← sub_rilleyyoung、
  // sub_arata ↔ sub_arata02），并排除吉祥物/机器人/联动等非人骨架。
  const cleanTarget = target.id.toLowerCase().replace(/^v2_/, '')
  if (!cleanTarget.startsWith('sub_')) return null
  const nonHumanRe = /(?:dayo|robo|mascot|liondance|_sanrio_|_egg_|princess_doll)/i
  if (nonHumanRe.test(cleanTarget)) return null

  const subStem = (id: string): string =>
    id
      .toLowerCase()
      .replace(/^v2_/, '')
      .replace(/^sub_/, '')
      .replace(/(?:_live|_rw|_sunset|_lesson|_cloth|_jc|_js|_patient|_zoom|young|\d+)$/gi, '')
  const targetStem = subStem(target.id)
  const targetIsChild = /child/i.test(cleanTarget)

  const pool = candidates.filter(
    (candidate) =>
      candidate.id !== target.id &&
      candidate.motions.length > 0 &&
      !unusable(candidate.id) &&
      !nonHumanRe.test(candidate.id) &&
      candidate.id.toLowerCase().replace(/^v2_/, '').startsWith('sub_')
  )
  if (pool.length === 0) return null

  // 只允许同词干的配角变体互相借用（sub_rilley ← sub_rilleyyoung、sub_arata ↔ sub_arata02）。
  // 不同人物的骨架参数不一致，借来的曲线要么全是未解析绑定、要么把表情参数写坏，因此不跨人物借用。
  const related = pool.filter((candidate) => subStem(candidate.id) === targetStem)
  if (related.length === 0) return null

  return [...related].sort((a, b) => {
    const aChildMatch = Number(/child/i.test(a.id) === targetIsChild)
    const bChildMatch = Number(/child/i.test(b.id) === targetIsChild)
    if (aChildMatch !== bChildMatch) return bChildMatch - aChildMatch

    return (
      Number(isV2(b.id) === isV2(target.id)) - Number(isV2(a.id) === isV2(target.id)) ||
      a.id.localeCompare(b.id)
    )
  })[0]
}

export async function mapPool<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const run = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++
      results[index] = await worker(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, run))
  return results
}
