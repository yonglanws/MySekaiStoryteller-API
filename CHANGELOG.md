# 更新日志 / Changelog

本文件记录 **SekaiTheater**（原名 **MySekaiStoryteller-API**）的主要版本变更。

---

## v1.0.0-beta4（导出渲染大幅提速、选角严格化与 Live2D 动作修复）

`v1.0.0-beta4` 在 `v1.0.0-beta3` 基础上重点推进导出管线与 Live2D 渲染性能优化（直连 Chromium、同上下文 NV12、Rust 零拷贝/单 WS 管道、`WEBGL_multi_draw` 批处理），同时强化提示词选角/背景/BGM/服装约束，并修复站姿兜底与碰撞重复动作问题。

### 一、导出与渲染性能优化

- **消除 Playwright CDP WS 嗅探**：新增 `directChromium.ts` 直连 Chromium 进程，降低桥接通信与内存开销。
- **同上下文 NV12 与单 WS 零拷贝管道**：合并同上下文 NV12 转换与 Rust 二进制 WS 管道（含 2x Worker 32KB 分块传输与单 WS 管道切换），复用 Shared 缓冲区池并限制 recycle 通道以修复 1.2GB 内存泄漏；并行化 AAC 预编码并支持共享浏览器回收。
- **Live2D 与背景渲染提速**：移除环境光 `ColorMatrixFilter` 离屏 FBO 开销，通过 `WEBGL_multi_draw` 合并 Live2D 绘制批次（`renderMs` 约降 33%，实测 46.9 fps / 1.48x 实时，后续叠加直连管道进一步提速）。
- **硬件编码与调度优化**：`hevc_qsv` 预设切换为 `veryfast` + `async_depth 4`（NV12 实测吞吐提升约 88%），新增 VAAPI `low_power` 模式；消除 `VirtualClock` 的 `setTimeout` 钳位、放宽 `waitSync` fastYield、修复 recycle 计数、动态 `/dev/shm` 与连续 SQ8 RAG 向量缓存。

### 二、AI 选角、背景、BGM 与造型严格化

- **统一角色/团体意图提取（`castIntent.ts`）**：支持别名、罗马音缩写（`mzk`/`mfy`/`knd`/`tks`）、日文变体、尊称/姓氏、子角色别名修正及「x 叔」称呼；不再将「歌姬」误判为 NPC `sub_diva`，排除仅被提及未出场的角色与单字子名误匹配（如「新宿」不再拉入远野新），并排除愚人节变体干扰。
- **遏制擅自扩角与回退失真**：1 人提及上限收紧为 2（单句/独白为 1），≥2 非团提及严格锁定，10+ 点名角色不再被截断为 8（多团上限 16/28），场景上限由 4 升至 8；`normalizeCastPlan` 与 `fallbackCastPlan` 共享确定性收尾逻辑；精简 `pairwiseAddress` 请求避免 32k `max_tokens` 截断。
- **背景、BGM 与 Live2D 服装**：规范「世界」背景别名与学校/时段回退校验，加载云端目录缓存时自动清洗错误别名并尊重逐幕背景锁定；用户指定 BGM 豁免跨团校验并支持显式静音；服装关键词权重高于地点词（避免放学/教室强行覆盖为校服），练习室默认练习服、团体场景优先队服。
- **剧本修改与群像台词**：群像要求全员有台词；`/剧本修改` 增强确定性背景变更解析与定位匹配。

### 三、Live2D 动作与时序修复

- **修复静态站姿兜底导致的早切与双点头**：`startStandingPose()` 回退到非默认动作时改为首帧静止定格，不触发 `Sleep()` 睡死自动眨眼、不计入近期动作历史、`getEarlyBodyInterruptRemainingMs()` 立即返回 `0`，且允许后续 `Talk` 立即正常播放同名动作。
- **消除 `Motion` 与 `Talk` 的 1 帧表情闪断与重复动作**：新增 `suppressCollidingMotionSnippets()`，清理非阻塞 `Motion`（Action=4）与紧随其后的 `Talk` 在间距 `<0.4s` 时的 `facial` 闪断与同动作/双 `nod` 碰撞，并移除间距 `≥0.4s` 下仍立刻重复同一动作的前置 `Motion` 片段。
- **避免自动连点两次点头**：`pickFollowupMotion()` 在当前动作为 `nod` 类时软性避开其他 `nod` 候选。
- 补充 `motion-trace.test.mjs` 与 `motion-parity-wave4.test.mjs` 回归用例。

### 升级说明

- 版本号升级至 `1.0.0-beta.4`。
- 默认配置兼容 `v1.0.0-beta3`；现有 `config.yaml` 无需改动即可升级。

---

## v1.0.0-beta3（AI 编剧与剧本修改稳定性）

`v1.0.0-beta3` 在 `v1.0.0-beta2` 基础上集中修复 AI 剧本生成/修改链路中的选角、背景、BGM、Live2D 造型与台词质量问题，并补齐按任务号修改剧本、提示词贴合校验、TTS 声线与演出/导出稳定性。

### 一、剧本修改与 AI 编剧流程

- **按任务号修改剧本**：新增 `POST /api/v1/script/revise` 与插件 `/剧本修改`（别名 `修改剧本` / `润色剧本` / `剧本润色` / `revise` 等）。支持台词替换/删除/插入、按场景改背景、新增角色、切换说话人、替换 Live2D 造型；保留原有舞台调度与动作，仅重译被修改句子的日文 `ttsText`，越权插入未在场角色会跳过并告警。
- **精确背景修改**：`backgroundChanges` 按场景编号/地点/背景名定位目标幕，不再直接覆盖 `images[0]`；共享同一 `imageId` 的多幕只改目标幕，整图唯一使用时原地替换。
- **Live2D 造型替换**：`castChanges` 支持把角色整体切换到指定服装变体（如初音未来 → 25时初音未来），同步替换 Talk、动作、入场/退场、移动等所有 `modelId` 引用并更新 `story.models`，保留同场其他模型。
- **用户提示词全局透传**：原始提示词作为最高优先级进入所有阶段共享前缀；确定性拆解 plotBeats / backstory / knowledgeBoundaries / addressRules / quotedLines，并补充称呼表（含并列枚举继承主语、中文+日文读音）与称呼兜底修正。
- **台词质量校验与确定性修复**：必引台词逐字保留、情节点顺序、秘密泄露、未参演角色直接呼唤、角色静默、单句请求不扩写、相邻同角色复读合并、省略号过载压降、AI 大词/端水劝和/关系标签复读检测；内心独白只进 `inner`，不会被念出。
- **阶段输出截断恢复**：LLM 阶段输出被 `max_tokens` 截断时回收完整条目继续 normalize/repair；`director-review` 会校验并跳过越权/不在场/无法解析的动作修补；各阶段支持独立 `maxTokens`。
- **探索计划锁定收紧**：仅当 explore 产出完整 outline 时才锁定计划；主角色不再抢占点名配角的查询；配角别名在 cast 过滤中保留。

### 二、选角、背景与 BGM

- **选角上限与群像**：明确点名的角色上限从 5 人提升到 8 人；团名/群像请求在人数不足时自动补齐同团成员；按场景服装上下文优先选择对应造型（练习室→练习服）；同角色重复服装去重，但保留有意的多套造型/另一个世界版本同场。
- **背景选择**：多背景标签不再把整场锁死为第一个背景；场景 `placeInfo/telop` 优先于模型随手填的背景；补充「日野森家/日野森家客厅」等别名；修正云端背景分类与时段并保留人工校准名称。
- **BGM 选择**：按剧本所属团体过滤专属曲目，避免 MMJ/25时/Leo/need 等跨团串台；校准节日/庆典/海滩/猫曲等错标情绪；结尾无后续播放的 `ChangeBgm(stop)` 不再留下干音。

### 三、表演、动作、表情与音频

- 参照官方剧本统计校准 Talk 级动作密度、入场动作与表情/动作搭配；限制夸张动作与闪光表情占比；修正奇怪手臂、诡异笑脸、T-pose 入场与忽略背景等问题。
- 动作/表情语义约束：哭泣/生气/严肃台词禁用欢快表情，Wonderhoy 等姿势仅在对应语气使用；禁止校园铃/餐铃等不贴合 SFX。
- 云端模型与动作包：复用已缓存模型变体避免重复下载；空动作包的同角色服装/配角可借用同系列动作；支持 v2 站姿动作识别；移除旧版水印残留行。
- 支持按模型附加请求头（`llm.modelHeaders`）用于网关路由/会话粘滞；`config.example.yaml` 补齐 `stageModels` / `promptCache` / `responseCache` 注释示例。

### 四、TTS 与配音

- **团版虚拟歌手与 NPC 音色**：支持按团（ln/mmj/vbs/wxs/n25）区分同名虚拟歌手声线，补齐 NPC 音色配置；支持按角色/情绪覆盖 Irodori 推理参数（`cfgScaleSpeaker` / `cfgScaleCaption` / `cfgScaleText` / `speakerKvScale`）。
- **日语预检与补翻**：含残留简体中文的日文句送回翻译；纯标点台词不算漏翻；引号内短中文词（台词讨论汉字时保留原字）不再误判为非日文；翻译失败按小批量补翻。
- 导出 TTS 追踪补充 `cfg_spk` 与 unit/one-shot 音色包信息。

### 五、导出与渲染

- 修复 2026-12-18 生产审计发现的 P0/P1 问题；保留完整导出动作追踪；改进云端素材/背景/音频选择与导出稳定性。

### 升级说明

- 版本号升级至 `1.0.0-beta.3`。
- 默认行为兼容 `v1.0.0-beta2`；新增 `llm.modelHeaders`、TTS `unit` 与角色级 Irodori 参数均为可选配置。
- 建议重新查看 [config.example.yaml](https://github.com/yonglanws/MySekaiStoryteller-API/blob/main/config.example.yaml) 中 TTS 与 LLM 新增注释示例；已有 `config.yaml` 无需改动即可升级。

---

## v1.0.0-beta2（导出提速与 AI 流水线可控化）

`v1.0.0-beta2` 是一次以**导出性能**与**AI 生成可控性**为主的迭代：修复了分段导出中 prepare 阶段的白跑，并给 AI 编剧流水线补上按阶段配置、动作密度兜底与语音导演容错。

### 导出性能

- **修复分段导出 prepare 阶段的白跑**：`VirtualClockController` 每个 1/60 故事步都会调用 `clock.tick()`，而 sinon fake-timers 在堆顶未到期时会遍历整个 `timerHeap`；导出期间 pending 定时器数量会持续增长，导致每步白扫大量条目。现在排空本步到期定时器后直接推进 `clock.now`（sinon 自身的 `finalizeTick` 也是直接赋值），只在确实还有到期计时器时回退 `clock.tick`。同一剧本的 prepare 阶段耗时下降两个数量级以上，分段渲染帧率提升到接近实时，输出帧数与时长保持不变。
- `timings` 新增故事步耗时分解（`steps` / `stepTickerMs` / `stepTimerMs` / `stepScanMs` / `stepClockTickMs` / `stepCallbackMs` / `stepTimerFires` / `stepMaxPendingTimers`），`stepMaxPendingTimers` 异常增大即可判定出现回退。
- 导出期「顶点更新抑制」：`prepareOnly` 与分段快进只推进模拟、不绘制，抑制 Cubism 顶点重算，渲染帧之前恢复；导出结束强制复位。
- 未缓存动作走真实 XHR 时不再推进虚拟时间（`ExportMotionLoadGate`），避免下载耗时写进片段时间戳。

### AI 编剧流水线

- **修复语音导演（Stage 2.5）崩溃**：模型偶尔会写出剧本中不存在的行号（例如 43 句剧本给出 `l44`），越界索引会抛 `Cannot read properties of undefined (reading 'content')`，导致整个情绪标注阶段被丢弃、全场退回默认情绪。现在越界 id 直接丢弃、区间右端越界按「到最后一句」处理、单条脏数据只丢一条；覆盖率 ≥30% 即保留，缺口按相邻句继承，并输出带栈的诊断日志。
- **新增 `llm.stageModels`（按阶段切换模型与思考档位）**：键为阶段名（`cast` / `dialogue` / `emotion` / `staging` / `direction` / `director-review` / `tts-translate` 等），支持 `'*'` 通配；每阶段可配 `model` / `fallbackModels` / `extraBody` / `maxTokens` / `temperature`，并支持 `MSS_LLM_STAGE_MODELS` 环境变量。
- **新增 `llm.promptCache`**：`openai` 发送 `prompt_cache_key`，`anthropic` 将 system 包成带 `cache_control` 的文本块；各阶段共用逐字节一致的「共享上下文前缀」（场景 / 选角 / 人设摘要 / 导演锚点 / 全局硬规则），提升上游前缀缓存命中率并减少阶段间漂移。
- **新增 `llm.responseCache`**（默认关闭）：完全相同的请求在 TTL 内复用结果。
- **阶段合并与按需化**：`dialogue-polish` 与 `dialogue-persona-critic` 合并为一轮（Critic 提示词已包含 lint 问题）；`director-review` 仅在成稿有校验告警或动作密度低于阈值时执行；长剧本的 `emotion-repair`、空表演的 `direction-repair` 保持按需触发。
- **动作密度定向补演**：`direction` 后若动作覆盖率偏低，只把缺动作的行（id / 说话人 / 台词 / 该角色动作清单）发给模型，只要求 `{ id, motion }`，再由 `applyDirectionDensityPatch` 确定性并回原方向——已有动作一律不动，非法动作名丢弃。实测同一剧本 `direction` 层覆盖可补满，成片 Talk 级动作与 `LayoutAppear` 带动作比例显著提升，且只多花十余秒、数千 token。
- **阶段档位建议**：创作阶段可保持高思考档，机械阶段（翻译、校验类）可降到低档并限制 `maxTokens`，在保持质量的同时减少思考 token 消耗；具体档位由部署方自行配置。

### 云端素材与模型诊断

- 云端模型的动作包为空时显式告警（`cloudCatalog` 与 `moesekai` 下载/物化两条路径），避免生成端无候选动作、成片静默站桩。
- `officialLinter` 对「零动作在场角色且无可用身体动作可补」输出告警，并给出角色与 modelId。

### 其他

- 版本号升级至 `1.0.0-beta.2`。
- 单测：新增语音导演越界/脏数据、`stageModels` 路由与参数优先级、`promptCache`、`responseCache`、动作密度补演等用例，`npm run test:api` 全绿。

---

## v1.0.0-beta1（架构大改首个公测版）

相较于早期的 `v0.1.0` / `v0.2.0`（纯基础 Playwright 渲染壳、依赖本地 `resources/` 素材包、无原生编码引擎、无内置 AI 编剧与人设），**`v1.0.0-beta1` 是一次从底层渲染引擎、原生导出加速、云端素材体系到 AI 自动编剧与容器化部署的全链路架构重写**。

### 核心架构对比（`v0.2.0` → `v1.0.0-beta1`）

| 维度                   | `v0.2.0`（旧版）                                         | `v1.0.0-beta1`（现行架构）                                                                                                                                                                                                                          |
| ---------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **素材来源**           | 需手工准备本地 `resources/` 模型、背景、BGM 与 YAML 清单 | **零本地素材开箱即用**：内置中文语义索引（574 模型 / 1,402 背景 / 421 BGM / 1,991 SE），按需云端物化，支持 `cloudOnly: true` 隔离与多镜像快速故障切换                                                                                               |
| **视频导出与音频引擎** | 仅浏览器截帧 + Node 调 `ffmpeg` 管道                     | **原生 Rust 导出与混音工作区（`native/mss-export-rs`，N-API 进程内直连）** + **GPU YUV420（3-slot PBO + `texSubImage2D`）** + **WebCodecs 直编 / Rust `/bridge/rs-stream` 二进制 WebSocket 推流** + 硬件编码缓存探测（NVENC / QSV / VAAPI / AMF）   |
| **演出与时序精度**     | 近似帧步进，30fps 与 60fps 动作速率不一致                | **官方 60Hz 虚拟时钟与逐帧计划（`src/common/official/`）**：对齐官方 Talk 自动推进、DOTween 22 种缓动、Live2D 动作/表情混合、自然眨眼呼吸、60Hz RMS 口型包络，30fps/60fps 演出速率严格一致                                                          |
| **AI 编剧与角色人设**  | 无内置 AI 编剧与人设库                                   | **内置 58 份 PJSK 重写角色人设（`personas/pjsk/`）** + **语义 RAG**（Embedding + Rerank + SQ8 缓存 + 本地词法回退）+ **统一三段式上下文隔离 AI 管线**（`staged` / `hybrid` / `agent` / `single`）+ 自动日语配音文案翻译                             |
| **TTS 语音合成**       | 仅基础接入                                               | 支持 **GPT-SoVITS**（含权重互斥租约）与 **IrodoriTTS**（LoRA、多参考音频、音色锁定、情绪标签与日语强校验），并行合成预热 + BGM 人声闪避混音                                                                                                         |
| **部署与运维**         | 仅宿主机手工配置                                         | **多阶段原生 `Dockerfile` + GPU Compose 预设（Intel / NVIDIA）**、纯环境变量零 `config.yaml` 启动、`npm run init` 交互式向导、`.env` 自动加载、低内存预设（`MSS_MEMORY_PROFILE=low`）、优雅停机排空（`503`）、HTTP `Range` 下载与 GitHub Actions CI |
| **代码模块化**         | 集中式大单文件与少量手动测试                             | 模块化目录（`routes/`、`bridge/{Security,Lifecycle}`、`ai/{staged,agent}/`、`video-export/`）、删除全部遗留 Electron 死代码、自动发现全量单测（`scripts/run-tests.mjs`，640+ Node 单测 + 27 Rust 单测）                                             |

### 重点新增与优化

#### 1. 原生 Rust 导出/混音/桥接引擎（`native/mss-export-rs/`）

- 新增 5 个 Rust crate：`mss-core`（60Hz 口型与时序）、`mss-audio`（多轨 BGM/SE/人声混音、人声闪避、重采样）、`mss-encode`（硬件编码探测缓存与管道编码/合流）、`mss-bridge`（内嵌 `/bridge/rs-stream` 二进制 WebSocket 服务）、`mss-napi`（Node.js 进程内 N-API 绑定，不可用时自动回退 CLI / JS `ffmpeg`）。
- Linux 无桌面环境下 `JpegFrameSink` 通过共享 `BinaryWsClient` 直连 Rust `/bridge/rs-stream` 推送 `rawvideo` 单帧与 16 字节零负载静帧重复包，消除旧 HTTP 管道的多重拷贝与往返停顿。
- 修复 `WebCodecsMp4Encoder` 在虚拟时钟下的定时器死锁，优化 `GpuYuv420Converter`（3-slot PBO、`texSubImage2D` 纹理复用与 `waitSync` 退避）。

#### 2. 零本地云端素材体系与高可用下载

- 内置 574 套 Live2D 模型、1,402 张带时段/室内外标签背景、421 首 BGM、1,991 条场景音效（SE）与 17 项官方 UI 贴图的语义索引，支持默认 `bgm00003` 兜底与 Unity `sse-motion.json` 无损转换。
- 新增 20 秒响应头 TTFB 超时 + 20 秒流式卡死超时 + `Content-Length` 截断校验，并在 `moesekai` 与 `media` 之间共享镜像健康偏好（`storage.pjsk.moe` ↔ `storage.exmeaning.com` 快速故障切换），支持损坏/残缺缓存自动修复与同角色安全回退。

#### 3. 内置 58 份 PJSK 人设与统一三段式 AI 编剧

- 仓库原生内置 `personas/pjsk/`（20 主角 + 30 份分团虚拟歌手 + 变体与配角），本地和 Docker `/app/personas/pjsk` 自动发现，支持通过 `llm.personaDirs` / `MSS_LLM_PERSONA_DIRS` 叠加覆盖或 `none` 禁用。
- 统一 `hybrid` 与 `agent` 为「三段式上下文隔离 + 工具驱动」管线：Phase 1 只读工具调研与定纲 → Phase 2 纯净上下文写词 + 人设自检润色 → Phase 3 并行声演/舞台/日语翻译 + 确定性编译 + 轻量导演终审修补（保留 `staged` 与 `single` 兼容）。
- 新增自适应语义 RAG（Embedding + Cross-Encoder Rerank + SQ8 磁盘缓存 + 本地 BM25 词法回退）与基于真实 `.motion3.json` 曲线的表情动作语义校验。

#### 4. 生产级 API、安全、Docker 与易用配置

- 新增交互式配置向导 `npm run init`（支持 `--non-interactive`）、宿主启动自动加载 `.env`（`src/host/env.ts`）、配置自检提示、`MSS_GPU_PROFILE`（`auto`/`intel`/`nvidia`/`amd`/`cpu`）与 `MSS_MEMORY_PROFILE=low`（适合 4~8 GB 内存主机/NAS）。
- 新增多阶段原生 `Dockerfile`、`docker-compose.yml`、`docker-compose.intel.yml`、`docker-compose.nvidia.yml` 与 `.env.example`，开箱自带 Chromium、Rust N-API、58 份人设、中文字体与 Mesa/VAAPI/Vulkan 驱动。
- 强化生产运维：`/api/v1/health` 未鉴权时自动脱敏本地路径、`SIGINT`/`SIGTERM` 优雅排空并以 `503` 拒收新请求、异步文件列表与 `/api/v1/download/:filename` 支持 HTTP `Range`（`206`/`416`）、自动发现测试运行器与 GitHub Actions CI。

### 从 `v0.2.0` 升级注意事项

- **配置文件迁移**：`config.example.yaml` 与 `.env.example` 新增了 `llm`、`rag`、`assets.cloudCatalog`/`cloudOnly`、`tts.irodori`、`bgm.volume`（默认 `0.35`）与 `render` 内存/GPU 参数；建议备份旧配置后运行 `npm run init` 或对照新模板迁移。
- **云端模式默认行为**：新配置模板与 Docker 默认开启 `assets.cloudOnly: true`（忽略本地 `resources/` 旧资产）。若需沿用本地自备素材，请显式设置 `assets.cloudOnly: false`（或 `MSS_ASSETS_CLOUD_ONLY=false`）。
- **API 与鉴权**：新增 `/api/v1/script/generate`、`/api/v1/generate`、`/api/v1/cloud/refresh`、`/api/v1/assets/*` 与 `/api/v1/tts/lease*`；公网或局域网暴露时请务必配置 `MSS_API_KEY` 与 CORS 白名单（详见 [SECURITY.md](SECURITY.md)）。
- **Node.js 与 Rust**：运行要求 **Node.js ≥ 20**；原生 Rust 引擎为可选加速（Docker 镜像自动内置；宿主机无 Rust 工具链时自动优雅回退至 `ffmpeg-static`）。

---

## v0.2.0 & v0.1.0

早期初始版本：基于 Playwright + PixiJS/Live2D 的基础无头 HTTP 渲染原型与 `ffmpeg` 导出封装。
