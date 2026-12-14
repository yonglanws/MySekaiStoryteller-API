# MSST 剧本生成、Live2D 演出与导出性能检查报告

日期：2026-12-15

范围：用户提示词约束（harness/提示词）、Live2D 动作调度与导出诊断、SekaiST 与 SekaiStoryExporter 源码对照、本机官方转换故事导出基线，以及三轮修复后的回归验证。

## 结论

- 第一轮修复了三类确定性缺陷：必引台词被改写仍能通过、动作诊断 `motions` 超过 500 条被截断、喜剧斗嘴场景误杀凤笑梦 `Wonderhoy` 动作（仓库既有失败回归测试）。
- 第二轮按独立审查意见加固了必引台词校验：模型返回的 `quotedLines` 不能再改写或凭空增加必引台词；术语归一化、内心独白剥离、称呼兜底不会改坏必引原句；润色/人设 Critic 若丢失必引台词不会被采纳。
- 第三轮按本报告建议继续修复：必引台词提取会排除标题/术语/曲名等非台词语境；`single` / `chat` 一次成稿也校验必引台词；`staged` 缺失必引台词时先走一次最小范围 `dialogue-repair`；角色分配、情节点缺失/倒序与避坑清单违规纳入 Linter 和 `director-review` 触发条件。
- 动作循环保护保持不变：`AdvancedModel` 仍强制单次播放并保持末帧，避免 motion3 资源自带 `Meta.Loop` 周期性重启造成姿态跳变。
- 基线导出耗时主要落在帧泵与虚拟时钟推进（`pumpMs`、`tickMs`）、快照读回（`snapshotMs`）；编码 flush 仅数十毫秒。当前没有 GPU timer query 证据，因此本报告不声称 GPU 绘制耗时或 GPU 提速。三轮修复均未改动渲染/编码热路径，修复后复测的墙钟差异不作为代码提速结论。

## 已落地修复与验证

### 1. 必引台词逐字逐标点校验

- `src/host/ai/dialogueLinter.ts:355-375`：`promptQuoteIssues` 从“忽略标点后二元组相似度 ≥ 0.35”改为逐字逐标点连续 `includes` 匹配；缺句、改标点、改非标点字符或拆到多句都报 `prompt_quote_missing`。
- `src/host/ai/storyWriter.ts:1244-1257`：在确定性清理之后执行必引台词硬校验，不受 `polishDialogue` / `explore` 开关影响，也不启用其它可选润色 lint；失败时抛 `StoryGenerationError` 并在 `details` 中列出缺失台词。
- `src/host/ai/staged/helpers.ts:408-416`：`extractQuotedLines` 移除 60 字符与 6 条的上限，长引用与多条引用不再被静默丢弃。
- `src/host/ai/staged/cast.ts`：`parseQuotedLines` 只接受在用户提示词原文中逐字出现的模型引用并去重；`normalizeCastPlan` 始终把提示词原文提取的引号台词合并进 `quotedLines`；缺少 `understanding` 或走 `fallbackCastPlan` 时也补齐必引台词。

### 2. 审查轮加固（253730f）

- **模型引用不再污染硬约束**：`src/host/ai/staged/cast.ts:663-675` 过滤掉模型改写、补写或重复的 `quotedLines`，只保留提示词原文中逐字出现的条目；`promptQuoteIssues` 只校验用户真正写出的引用。
- **保护必引原句不被确定性清理改写**：
  - `src/host/ai/staged/helpers.ts:67-78` 的 `cleanText` 增加 `preserveTerms`，`src/host/ai/staged/dialogue.ts:248-267` 在台词包含必引原句时跳过 `normalizePjskTerminology`（如 `宁宁机器人` → `宁宁号`、`Wonderhoi` → `Wonderhoy`）。
  - `src/host/ai/staged/dialogue.ts:733-783` 的 `stripSpokenInnerMonologue` 接收必引原句列表：若常规剥离会删掉原句中的括号内容则保留原句；原句之外的括号内容仍照常清理。
  - `src/host/ai/dialogueLinter.ts:693-710` 的 `repairDialogueAddresses` 跳过包含必引原句的台词行，避免称呼兜底改坏原句。
- **润色/Critic 采纳条件**：`src/host/ai/storyWriter.ts:1119-1120` 新增 `countMissingQuotes`；polish 采纳（`:1151-1156`）与 critic 采纳（`:1202-1208`）均要求 `prompt_quote_missing` 数量不增加，丢失必引台词的改写不会被采纳，随后硬校验继续兜底。

### 3. 导出诊断 `motions` 全量保留

- `src/common/export/diagnosticsFormat.ts:3-72`：增加 `isExportDiagnostics` 形状守卫；只有真正的 `ExportDiagnostics` 根对象的顶层 `motions` 数组全量保留，普通日志对象即使带 `motions` 键也仍限制 500 条；普通数组、`Map`、`Set` 的 500 条上限与循环引用、深度保护不变。
- 测试：`scripts/renderer/export-diagnostics.test.mjs` 覆盖 640 条动作事件全量保留、`summary.motionEvents` 与数组长度一致、末尾 `seq` 保留，以及普通对象 `motions` 仍限 500 条。

### 4. 喜剧斗嘴误杀 Wonderhoy 回归修复

- `src/host/ai/officialLinter.ts:849-880`：`sanitizeWonderhoyTics` 使用既有的 `isCheerfulComedyContext` 判定欢快喜剧主导段落，使“开心占多数的喜剧斗嘴里出现玩笑式生气”不再被当成紧张场景而替换掉 `w-happy-wandahoi01`。
- 该用例 `scripts/stories/acting-fidelity.test.mjs:1859` 在改动前的干净 `HEAD` 上本来就失败；修复后故事测试套件通过。

### 5. 保持不动的语义

- `src/renderer/src/model/AdvancedModel.ts:828-846`：继续对所有加载的 motion 调用 `setIsLoop(false)`，非循环动作保持末帧；既有回归 `scripts/ai/motion-parity-wave4.test.mjs:592-610` 明确断言 `Meta.Loop=true` 的场景动作也单次播放。SekaiST `PlayableAnimator.cs:344` 与 SekaiStoryExporter `motion.rs:42-68` 会遵循循环标记，这是有意保留的差异；未来若需要循环，应增加显式 cue 级 opt-in 后再做逐帧对照。

### 6. 第三轮按报告建议继续修复

- **收窄必引台词误报面**：`src/host/ai/staged/helpers.ts:407-429` 的 `extractQuotedLines` 根据引号前后语境排除标题、题目、曲名、术语、歌曲、`关于`、`…风格`、`以…为题` 等非台词短语，仍保留正常对白引用；`src/host/ai/staged/cast.ts:660-678` 的 `parseQuotedLines` 改为只接受 `extractQuotedLines` 产出的原文台词，模型把标题/曲名抄进 `quotedLines` 也会被过滤。
- **`single` / `chat` 补齐必引台词硬校验**：`src/host/ai/storyWriter.ts:120-162` 新增 `assertSingleStoryRequiredQuotes`，在 `generateSingle` 最终成片上抽取 Talk 台词并用 `lintDialogueFidelity` 校验必引台词；缺失时抛错进入既有重试循环，重试提示会点名缺失台词（`src/host/ai/storyWriter.ts:797`）。
- **缺失必引台词先走 `dialogue-repair`**：`src/host/ai/staged/dialogue.ts:390-422` 新增 `buildDialogueQuoteRepairPrompt`，只要求把缺失台词逐字逐标点补回上一轮台词稿；`src/host/ai/storyWriter.ts:1175-1209` 在进入润色/硬校验前发现缺失时调用一次 `dialogue-repair`，仅当缺失数量减少才采纳重写结果，否则保留原稿并继续走硬校验。
- **提示词贴合纳入 Linter 与终审触发**：`src/host/ai/dialogueLinter.ts:465-523` 新增 `prompt_plot_order`（情节点漏演/倒序），`:525-598` 将 `avoidList` 常见禁写项映射到确定性 Linter 问题码并产出 `prompt_avoid_violation`；`src/host/ai/storyWriter.ts:392-415` 新增 `isPromptAdherenceGap` / `shouldTriggerDirectorReview`，`:1693-1731` 将角色分配、明示诉求、情节点顺序、避坑违规与必引台词缺口纳入 `director-review` 自动触发条件，并把缺口信息写入终审 `reviewFocusPoints`。
- **回归测试**：`scripts/api/prompt-adherence.test.mjs` 新增标题/术语/曲名过滤与情节点/避坑 Linter 用例；`scripts/api/story-writer.test.mjs` 新增 `single`/`chat` 重试用例、缺失引用经 `dialogue-repair` 修复成功用例与终审门控单元测试；`scripts/api/staged-writer.test.mjs` 新增终审携带贴合缺口的流水线用例。原“硬校验直接拒绝改写引用”用例更新为断言先尝试一次 `dialogue-repair` 再拒绝。

## 审查发现与处理结果

| 级别 | 审查发现                                                                 | 处理                                                                         |
| ---- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| P2   | 模型返回的 `quotedLines` 被并入必引台词，改写/幻觉一条会导致生成必然失败 | 已修复：只接受提示词原文中逐字出现的模型引用；补测试                         |
| P2   | 确定性清理（术语归一化、内心独白剥离、称呼兜底）可能改坏必引原句         | 已修复：三处清理均保护必引原句，原句外内容仍照常清理；补测试                 |
| P2   | 润色/Critic 采纳条件可能采纳丢失必引台词的改写，随后被硬校验打回         | 已修复：采纳条件要求 `prompt_quote_missing` 数量不增加；补 staged 流水线测试 |
| P3   | 模型返回的 `quotedLines` 未去重，导致重复提示与重复错误                  | 已修复：`parseQuotedLines` trim 后去重；补测试                               |

## 验证记录

- 测试先行红灯：第一轮临时还原生产代码到 `HEAD` 并重建 host 后，4 个新增用例全部失败；恢复修复后定向测试 34/34 通过。第二轮新增用例在修复前同样复现失败（模型改写引用被硬校验误报、术语归一化/括号剥离改坏原句），修复后定向测试 37/37 通过。第三轮新增 6 个回归用例，定向测试 78/78 通过。
- 类型检查与构建：host/web `tsc --noEmit` 通过；host `tsc` 构建通过；Vite web 构建通过。
- 回归：完整单元测试 778 通过、0 失败；官方故事测试 32 通过、7 跳过、0 失败。

## 官方样本基线与修复后复测

样本：`resources/stories/event_145_08.sekai-story.json`（官方剧情转换后的故事，212 个片段、49 句 Talk）。第二、三轮修复仅涉及宿主 AI 文本处理，不触及渲染/编码路径，以下复测结果仍然有效。

| 指标                                     | 基线                                             | 修复后                   |
| ---------------------------------------- | ------------------------------------------------ | ------------------------ |
| API 墙钟耗时                             | 292.89 s                                         | 244.61 s                 |
| 导出内部 wall                            | 279.55 s                                         | 236.70 s                 |
| pumpMs                                   | 231.46 s                                         | 201.05 s                 |
| tickMs                                   | 107.98 s                                         | 102.38 s                 |
| renderMs                                 | 47.63 s                                          | 37.19 s                  |
| snapshotMs                               | 75.49 s                                          | 61.29 s                  |
| invokeMs                                 | 47.17 s                                          | 34.45 s                  |
| encodeMs                                 | 0.047 s                                          | 0.032 s                  |
| 平均帧泵                                 | 91.2 fps                                         | 104.9 fps                |
| 帧数 / 成片时长                          | 21,099 / 351.65 s                                | 21,099 / 351.65 s        |
| 文件大小                                 | 57.51 MB                                         | 57.53 MB                 |
| 编码器                                   | webcodecs-h264+hevc_qsv                          | webcodecs-h264+hevc_qsv  |
| 视频                                     | HEVC 1920×1080 60fps bt709/tv                    | 同左                     |
| 音频                                     | AAC 48kHz 立体声                                 | 同左                     |
| 黑场区间                                 | 0–0.1667 s、50.2333–51.1667 s、313.683–351.633 s | 同左                     |
| 平均 / 峰值响度                          | -25.0 dB / -3.8 dB                               | -25.1 dB / -2.9 dB       |
| 与基线 SSIM                              | —                                                | All 0.9961（Y 0.9959）   |
| 诊断 motions 行数 / summary.motionEvents | 500 / 776（lastSeq 499）                         | 776 / 776（lastSeq 775） |
| 异常                                     | 1 条：`snippets[165]` 动作 383ms 被打断          | 同左                     |

说明：

- 阶段计时相互嵌套，不能简单相加。
- 片尾 313.683–351.633 s 黑场对应源故事末尾 25 秒 `BlackOut` 与后续 `Wait`，不是导出多写的黑帧。
- 基线 `ttsSetupMs=0`，两次导出都没有角色语音 TTS，不代表完整有声导出。
- 两次导出 `avgAbsDriftMs` 均为 13 ms，片段实际时长总和相差 1 ms；部分段落音频样本存在差异（单段 RMS 有偏移），与片段起止时间约 10 ms 级抖动一致。画面 SSIM 0.9961、黑场区间一致，可认为画面等价；音频逐样本可复现性列为后续排查项。
- 本次未改动渲染/编码热路径，耗时差异不能归因于代码改动。

## 优化建议

### 提示词遵循与 harness

1. **建立逐约束的离线评测**（尚未实现）：`scripts/stories/ai-eval.mjs` 当前场景偏通用，聚合摘要没有分项 adherence 分数。建议增加一组含六类明确约束（角色/关系/情节点顺序/引用台词/语气/负面约束）的固定场景，分别统计通过率，目标必选项 100%。
2. **继续细化贴合检查边界**：情节点顺序检查是近似字符覆盖（可能漏判自然改写或误报共现词），`avoidList` 映射目前基于关键词命中常见 Linter 问题码；`single` / `chat` 目前只硬校验必引台词，尚未对全部提示词贴合项做分级告警。建议后续结合真实模型盲评校准，并考虑让调用方显式标记必引台词。
3. **引用缺失重试的失败兜底**：`dialogue-repair` 目前只尝试一次，且仅在缺失数量减少时采纳；若模型连续漏写，仍由硬校验失败。可结合真实线上失败样本评估是否需要第二次最小重试或允许 `dialogue-repair` 只返回替换片段。

### Live2D 演出还原

1. **动作循环显式 opt-in**：保留全局单次播放的同时，可在 `Motion` 片段 schema 增加 cue 级 `loop` 选项，只对明确需要的片段启用循环，并用 SekaiST / SekaiStoryExporter 做逐帧姿态对照。
2. **link 转场动作队列**：SekaiST `ScenarioModel.cs:216,405` 在 link 转场播放期间会把后续转场与目标动作排队，转场结束后再播；MSST `CharacterActionScheduler.ts:97` 与 `AdvancedModel` 以 `FORCE` 启动新动作，转场期间到来的 cue 不保证保留该顺序。建议为 link 转场增加队列语义并补场景回归。
3. **入场/退场与淡化时长对照**：SekaiST 同类/link 切换使用 0.125 s 淡化，其余取 clip 淡入时间（缺省 0.5 s）；SekaiStoryExporter `timeline/lib.rs:1275-1315` 区分隐藏角色入场、已显示角色移动入场与退场。现有 parity 测试对 `show`/`hide` 使用空 mock，建议运行原生参考实现做逐帧时长对照。

### GPU 与导出性能

1. **先补 GPU 计时再改渲染路径**：用 `EXT_disjoint_timer_query_webgl2` 分别测量 Live2D 绘制、PBO readback、YUV 转换、WebSocket 传输与 WebCodecs flush；当前只有 CPU 侧阶段计时，无法区分 GPU 执行时间与同步/读回等待。
2. **优先剖析虚拟时钟与快照读回**：基线中 `tickMs≈108 s`、`snapshotMs≈75 s`，`stepTimerFires≈21,876`、`stepMaxPendingTimers≈89`。建议逐项优化定时器堆扫描与帧快照读回，固定输入、分辨率、fps、编码器与帧数，复测耗时、内存、SSIM/亮度与音画同步。
3. **用完整动作 trace 做覆盖统计**：本次修复后长导出可保留全部动作事件，可进一步统计片段级动作覆盖、打断原因与 `<400 ms` 异常，用于定位 `snippets[165]` 这类动作被打断问题。
4. **音频事件时间对齐计划帧**：若需要导出结果可逐样本复现，建议把 BGM/SE 混音触发时间锚定到计划故事帧，而不是受渲染调度抖动影响的实际片段时间。

## 证据状态与未覆盖

- 确定性验证：TDD 红灯/绿灯、host/web 类型检查、host/Vite 构建、定向测试 78 项、单元测试 778 项、故事测试 32 项通过/7 项跳过、同输入渲染（212 片段、21,099 帧）、诊断动作事件 776/776、FFmpeg 流信息/黑场/响度、SSIM 0.9961。
- 独立子代理复核与代码审查：提示词约束缺口、Live2D loop/fade/队列差异、官方复现前置条件、GPU 测量缺口由独立复核员从源码确认；第二轮代码审查发现的 4 项问题均已修复并补测试；第三轮按报告建议落实了 4 项提示词贴合修复并补 6 个回归用例。
- 未覆盖：
  - 本机没有原始 PJSK scenario JSON 与语料索引，只重放了仓库已有的官方剧情转换故事，不能声称与游戏原始场景逐帧等价。
  - 没有 `MSS_LLM_API_KEY`，未执行真实在线模型的提示词遵循盲评与带 TTS 的完整导出基准。
  - 本机为 Intel Iris Xe / ANGLE D3D11，无 NVIDIA/CUDA，未取得 GPU timer-query 数据。
  - 未在本机运行 SekaiST / SekaiStoryExporter 原生渲染器做逐帧 golden 对照。
