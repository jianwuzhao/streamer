/**
 * dsh-dafeiyu-evolve 插件入口（阶段 A）。
 *
 * 阶段 A 不 import 宿主专属包（@deepseek-ai/*），保证仓库内独立
 * `pnpm build` / `pnpm test` 可执行；宿主事件接线（agent/pre-step waterfall、
 * session/event 等）与 Web UI 半在后续阶段接入 cordis.patch.yml。
 */
import { resolve, join } from 'node:path'
import { existsSync } from 'node:fs'
import { BlackboardStore } from './blackboard/store.ts'
import { getFeatureGates, loadConfig, type DafeiyuConfigType, type FeatureGates } from './config.ts'
import { OpenAICompatCloudAdapter } from './adapters/cloud.ts'
import { OllamaAdapter } from './adapters/ollama.ts'
import { DeletionService } from './audience/deletion.ts'
import { ViewerIdentity } from './audience/identity.ts'
import { ProfileStore } from './audience/profile-store.ts'
import { FeedbackStore } from './feedback/feedback-store.ts'
import { GiftAckService } from './gifts/ack.ts'
import { GiftLedger } from './gifts/ledger.ts'
import { OllamaEmbeddingProvider } from './retrieval/embedding.ts'
import { Bm25Index } from './retrieval/bm25.ts'
import { GraphStore } from './retrieval/graph.ts'
import { RetrievalIndexer } from './retrieval/indexer.ts'
import { RetrievalService } from './retrieval/retrieval.ts'
import { VectorStore } from './retrieval/vector-store.ts'
import { ConsolidationService } from './governance/consolidation.ts'
import { ReleaseController } from './governance/release.ts'
import { TrainingSamplePipeline } from './training/samples.ts'
import { TrainingScheduler } from './training/scheduler.ts'
import { createRequestHandler } from './host-api.ts'
import { BroadcastWindow } from './live/broadcast-window.ts'
import { DouyinAssistedAdapter } from './platform/adapter.ts'
import { DouyinBrowserFeed } from './platform/douyin-browser.ts'
import { DanmakuFeed } from './platform/danmaku-feed.ts'
import { loadPolicyPack } from './platform/policy-pack.ts'
import { LiveSession } from './live/session.ts'
import { HostConversation } from './live/conversation.ts'
import { LiveInteractionMemory } from './live/interaction-memory.ts'
import { TrainingEntry } from './live/training-entry.ts'
import { SettingsStore } from './settings/store.ts'
import { resolveCloudBaseUrl } from './settings/catalogs.ts'
import { ReferenceVoiceStream } from './avatar/reference-stream.ts'
import { AvatarAssetStore } from './avatar/model-store.ts'
import { LocalModelDeployer } from './model-deploy.ts'
import { MemoryStore } from './memory/l2-store.ts'
import { PolicyService } from './governance/policy-decision.ts'
import { EventDedup } from './perception/dedup.ts'
import { ResourceArbiter } from './resources/arbiter.ts'
import { NvidiaSmiProbe, UnknownGpuProbe, type ResourceProbe } from './resources/probe.ts'
import { GenerationRegistry } from './routing/budget.ts'
import { CloudUsageLedger } from './routing/cloud-usage.ts'
import { LocalReadiness } from './routing/local-readiness.ts'
import { QualityGate } from './routing/quality-gate.ts'
import { RequestRouter } from './routing/router.ts'
import { DafeiyuRuntime, SqliteUsageRecorder } from './runtime.ts'
import { migrate, openDatabase, type DB } from './storage/db.ts'
import { recoverPendingOperations } from './storage/outbox.ts'
import { SkillExecutor } from './skills/executor.ts'
import { SkillRegistry } from './skills/registry.ts'
import {
  applyCloudOverrides,
  packageDir,
  registerBuiltinHandlers,
  seedSkillPackages,
  skillPackagesDir,
  sqliteCostTracker,
} from './index-wiring.ts'
import type { LearningRuntime } from './types.ts'
import { TalkLikeYou } from './avatar/talklikeyou.ts'

export interface DafeiyuPluginContext {
  configPath?: string
  dataDir?: string
  log?: (message: string, ...args: unknown[]) => void
  /**
   * 向量 embedding 提供方覆盖（依赖注入）：仅测试装配使用（传入
   * src/testing/embedding-stubs.ts 的桩）；生产缺省为 Ollama 真实语义模型。
   */
  embeddingProvider?: import('./retrieval/embedding.ts').EmbeddingProvider
}

export interface DafeiyuPluginHandle {
  readonly config: DafeiyuConfigType
  readonly featureGates: FeatureGates
  readonly settings: SettingsStore
  /** 数据目录（自检/诊断展示用） */
  readonly dataDir: string
  /** 实际加载的配置文件路径（未指定时为包内默认） */
  readonly configPath: string
  readonly db: DB
  /** Live2D 桌宠资产（vendor 运行时 + 本地模型包；host-api/avatar 下发） */
  readonly avatar: AvatarAssetStore
  readonly talkLikeYou: TalkLikeYou
  readonly referenceVoiceStream: ReferenceVoiceStream
  /** 一键部署本地模型（Ollama 安装/拉取/验证；host-api model/deploy） */
  readonly modelDeploy: LocalModelDeployer
  readonly router: RequestRouter
  readonly cloudUsage: CloudUsageLedger
  readonly cloudBudget: () => number | null
  readonly runtime: LearningRuntime
  readonly blackboard: BlackboardStore
  readonly arbiter: ResourceArbiter
  readonly policy: PolicyService
  readonly governance: {
    readonly releases: ReleaseController
    readonly consolidation: ConsolidationService
  }
  readonly training: {
    readonly samples: TrainingSamplePipeline
    readonly scheduler: TrainingScheduler
  }
  readonly live: {
    readonly session: LiveSession
    readonly trainingEntry: TrainingEntry
    readonly platform: DouyinAssistedAdapter
    readonly conversation: HostConversation
    readonly danmaku: DanmakuFeed
    readonly interactionSource: () => 'browser' | 'relay'
    readonly interactionStatus: () => string
    startInteraction(): void
    stopInteraction(): void
  }
  readonly memory: MemoryStore
  readonly audience: {
    readonly identity: ViewerIdentity
    readonly profiles: ProfileStore
    readonly deletion: DeletionService
    readonly liveMemory: LiveInteractionMemory
  }
  readonly skills: {
    readonly registry: SkillRegistry
    readonly executor: SkillExecutor
  }
  readonly feedback: FeedbackStore
  readonly gifts: {
    readonly ledger: GiftLedger
    readonly ack: GiftAckService
    /** 便捷入口：入账 + 答谢入队（仅已验证且非退款增量入队） */
    ingestGift(input: Parameters<GiftLedger['ingest']>[0], nickname?: string): ReturnType<GiftLedger['ingest']>
  }
  readonly retrieval: {
    readonly service: RetrievalService
    readonly indexer: RetrievalIndexer
    readonly vector: VectorStore
    readonly graph: GraphStore
  }
  dispose(): void
}

const log = (ctx: DafeiyuPluginContext, message: string): void => {
  ctx.log?.(message)
}

/** 包根目录（lib/index.js 或 src/index.ts 均回溯到包根）；实现在 index-wiring.ts。 */
export { packageDir }

export function createPlugin(ctx: DafeiyuPluginContext = {}): DafeiyuPluginHandle {
  // 1. 基础配置（默认包内 config/default.yaml；null 预算 ⇒ 付费能力禁用）
  const configPath = ctx.configPath ?? join(packageDir(), 'config/default.yaml')
  const baseConfig = loadConfig(configPath)

  // 2. 存储与恢复（包内自定位：宿主安装后 cwd 不再是仓库目录）
  const dataDir = ctx.dataDir ?? process.env.DAFEIYU_DATA_DIR ?? join(packageDir(), 'data')
  const db = openDatabase(resolve(dataDir, 'dafeiyu.db'))
  const migration = migrate(db)
  if (migration.applied.length > 0) log(ctx, `已应用迁移：${migration.applied.join(', ')}`)
  const recovered = recoverPendingOperations(db)
  if (recovered > 0) log(ctx, `启动恢复：${recovered} 个未完成写入操作转入对账（reconcile_required）`)

  const referenceVoiceStream = new ReferenceVoiceStream(dataDir)
  const talkLikeYou = new TalkLikeYou()

  // 2.5 操作员设置（§24.1 向导输入的持久化）。
  // 云端实时视图（0.15.1）：面板保存的 provider/model/预算/API Key 即时生效（无需重载插件）——
  // 每次读取都把 settings.cloud 覆盖进 baseConfig；密钥解析 env 优先、界面维护值兜底。
  const settings = new SettingsStore(db)
  const liveCloudConfig = (): DafeiyuConfigType => applyCloudOverrides(baseConfig, settings.getCloud())
  const cloudApiKey = (): string => process.env.DAFEIYU_CLOUD_API_KEY?.trim() || settings.getCloudSecretRaw()
  const config = liveCloudConfig()
  // Live2D 桌宠资产：vendor 随插件（client/vendor），模型包在数据目录（data/models，不入库）
  const avatar = new AvatarAssetStore({
    modelsDir: join(dataDir, 'models'),
    dshPetDir: join(packageDir(), 'client', 'assets', 'dsh-pet'),
    stageDir: join(packageDir(), 'client', 'assets', 'stage'),
    originalStageDir: join(dataDir, 'stage-landscape', 'original'),
    rigged: { directory: join(packageDir(), 'client', 'assets', 'rigged-avatar'), runtime: join(packageDir(), 'lib', 'rigged-avatar.iife.js') },
    vendorDir: process.env.DAFEIYU_VENDOR_DIR ?? join(packageDir(), 'client', 'vendor'),
  })
  const configuredGates = getFeatureGates(config)
  // 门禁实时化（0.15.1）：路由/面板每次决策读取的都是当前值（密钥或云端设置保存后立即反映）
  const cloudGatesNow = (): FeatureGates => {
    const gates = getFeatureGates(liveCloudConfig())
    if (gates.cloudCallsEnabled && cloudApiKey() === '') {
      return {
        ...gates,
        cloudCallsEnabled: false,
        cloudDisabledReasons: ['云端模型密钥未配置（环境变量 DAFEIYU_CLOUD_API_KEY 或面板「模型与云端」维护）'],
      }
    }
    return gates
  }
  const featureGates: FeatureGates = {
    ...configuredGates,
    get cloudCallsEnabled() { return cloudGatesNow().cloudCallsEnabled },
    get cloudDisabledReasons() { return cloudGatesNow().cloudDisabledReasons },
  }
  if (!featureGates.cloudCallsEnabled) {
    log(ctx, `第三方调用禁用：${featureGates.cloudDisabledReasons.join('; ')}`)
  }
  if (config.killSwitch) {
    log(ctx, 'killSwitch=true：训练/发布/固化/个性化更新保持停用（§14）')
  }

  // 3. 模型适配器（本地优先：GPU → CPU 回退 → 第三方一次）
  const localBase = process.env.DAFEIYU_OLLAMA_URL ?? 'http://127.0.0.1:11434'
  const cpuBase = process.env.DAFEIYU_OLLAMA_CPU_URL ?? localBase
  const localModel = process.env.DAFEIYU_OLLAMA_MODEL?.trim() || config.models.local.baseModel
  const modelDeploy = new LocalModelDeployer({
    packageDir: packageDir(),
    dataDir,
    ollamaUrl: localBase,
    model: localModel,
    savedModel: settings.getLocalModel(),
    saveModel: (model) => settings.saveLocalModel(model),
  })
  const localAdapter = (baseURL: string, route: 'local_gpu' | 'local_cpu') => new OllamaAdapter({
    baseURL,
    model: modelDeploy.activeModel,
    route,
    maxOutputTokens: config.models.local.maxOutputTokens,
  })

  const cloudUsage = new CloudUsageLedger(db)
  const localReadiness = new LocalReadiness()
  const cloud = new OpenAICompatCloudAdapter({
    // 0.15.1：resolve 每次调用时读取实时云端配置（界面保存即时生效，无需重载插件）
    resolve: () => {
      const live = liveCloudConfig()
      // 端点解析优先级：环境变量 > 界面自定义端点 > 服务商预设（腾讯云混元 / DeepSeek 官方）> 不可路由占位
      const cloudSettings = settings.getCloud()
      const settingsBaseUrl = cloudSettings.baseUrl
      const baseURL =
        process.env.DAFEIYU_CLOUD_BASE_URL ??
        (settingsBaseUrl !== ''
          ? settingsBaseUrl
          : (resolveCloudBaseUrl(live.models.cloud.provider) ?? 'http://127.0.0.1:9/v1'))
      return {
        baseURL,
        model: live.models.cloud.model === 'configure_before_acceptance' ? 'unset' : live.models.cloud.model,
        apiKey: cloudApiKey(),
        enabled: live.models.cloud.enabled,
        providerConfigured: live.models.cloud.provider !== 'configure_before_acceptance',
        dailyBudgetCny: live.models.cloud.dailyBudgetCny,
        dailyRequestLimit: cloudSettings.dailyRequestLimit,
        inputCnyPerMillion: cloudSettings.inputCnyPerMillion,
        outputCnyPerMillion: cloudSettings.outputCnyPerMillion,
      }
    },
    costTracker: sqliteCostTracker(db),
    ledger: cloudUsage,
  })

  // 4. 路由、治理与资源
  const usage = new SqliteUsageRecorder(db)
  const qualityGate = new QualityGate()
  const registry = new GenerationRegistry()
  const router = new RequestRouter({
    config,
    getHostProfile: () => settings.getPersonaProfile(),
    featureGates,
    qualityGate,
    usage,
    get localGpu() { return localAdapter(localBase, 'local_gpu') },
    get localCpu() { return cpuBase === localBase ? undefined : localAdapter(cpuBase, 'local_cpu') },
    localAvailable: (adapter) => localReadiness.available(adapter.route === 'local_cpu' ? cpuBase : localBase, adapter.model),
    localOutcome: (adapter, ok) => localReadiness.outcome(adapter.route === 'local_cpu' ? cpuBase : localBase, adapter.model, ok),
    cloud,
    registry,
  })
  const dedup = new EventDedup(db)
  const blackboard = new BlackboardStore(db)
  const policy = new PolicyService(db, { policyVersion: `phase-a/${config.productPreset}` })

  const probe: ResourceProbe =
    (process.env.DAFEIYU_PROBE ?? 'auto') === 'ram-only' ? new UnknownGpuProbe() : new NvidiaSmiProbe()
  const arbiter = new ResourceArbiter(probe).start()

  // 5. 阶段 B 数据层：记忆、画像、技能、反馈、礼物
  const memory = new MemoryStore(db, {
    characterId: config.scope.characterId,
    l2TtlDays: config.memory.l2DefaultTtlDays,
    l2ReviewAfterDays: config.memory.l2ReviewAfterDays,
    l4TtlDays: config.memory.l4DefaultTtlDays,
    conflictDetection: config.memory.conflictDetection,
  })

  const releaseController = new ReleaseController(db, policy)
  const consolidationService = new ConsolidationService(db, policy, memory, {
    conditions: {
      minIndependentSessions: config.consolidation.minIndependentSessions,
      minEvidenceClusters: config.consolidation.minEvidenceClusters,
      observationDays: config.consolidation.observationDays,
      reviewEveryDays: config.consolidation.reviewEveryDays,
    },
  })
  const trainingSamples = new TrainingSamplePipeline(db)
  const trainingScheduler = new TrainingScheduler({
    db,
    config,
    featureGates,
    arbiter,
    policy,
    samples: trainingSamples,
    workerCwd: join(packageDir(), 'training-worker'),
    championReleaseId: releaseController.activeReleaseId() ?? 'rel-baseline',
  })
  const identity = new ViewerIdentity(db)
  const profiles = new ProfileStore(db)
  const deletionService = new DeletionService(db)
  const liveMemory = new LiveInteractionMemory(db, config.scope.workspace, config.profiles.inactiveProfileRetentionDays)
  const feedbackStore = new FeedbackStore(db)
  const giftLedger = new GiftLedger(db)
  const giftAck = new GiftAckService(db, {
    viewerMergeWindowMs: config.gifts.viewerMergeWindowSeconds * 1000,
    globalMinIntervalMs: config.gifts.globalAckMinIntervalSeconds * 1000,
    maxAckSpeechSeconds: config.gifts.maxAckSpeechSeconds,
    screen: (text) => !qualityGate.checkRequestText(text).pass,
  })

  const skillRegistry = new SkillRegistry(db, { grantedPermissions: [] })
  const skillExecutor = new SkillExecutor(db, skillRegistry, {
    grantedPermissions: [],
    maxStepsPerRequest: config.skills.maxStepsPerRequest,
  })
  registerBuiltinHandlers(skillExecutor, qualityGate)
  seedSkillPackages(skillRegistry, skillPackagesDir(), (message) => log(ctx, message))

  // 6. 阶段 C 检索：向量（目标机 Qwen3-Embedding）+ 图谱 + 三路融合。
  // 生产路径恒为真实语义模型（Ollama /api/embed）；测试经 ctx.embeddingProvider
  // 显式注入桩（src/testing/embedding-stubs.ts；§8.1 不以哈希向量替代语义模型）。
  const embeddingProvider: import('./retrieval/embedding.ts').EmbeddingProvider =
    ctx.embeddingProvider ??
    new OllamaEmbeddingProvider({
      baseURL: process.env.DAFEIYU_OLLAMA_URL ?? 'http://127.0.0.1:11434',
      model: config.retrieval.embeddingModel,
    })
  const vectorStore = new VectorStore(db)
  const graphStore = new GraphStore(db)
  const retrievalIndexer = new RetrievalIndexer(db, vectorStore, graphStore, embeddingProvider)
  const retrievalIndexerGeneration = retrievalIndexer.ensureGeneration()
  log(ctx, `检索索引就绪：generation=${retrievalIndexerGeneration} model=${config.retrieval.embeddingModel}`)
  const retrievalService = new RetrievalService({ db, vector: vectorStore, graph: graphStore, embedder: embeddingProvider, config })

  const runtime = new DafeiyuRuntime({
    db,
    config,
    featureGates,
    dedup,
    router,
    blackboard,
    memory,
    profiles,
    retrieval: retrievalService,
    releases: releaseController,
    consolidation: consolidationService,
  })

  const platform = new DouyinAssistedAdapter()
  const rulesPath = join(packageDir(), 'policy-packs/douyin/rules.json')
  const session = new LiveSession(platform, existsSync(rulesPath) ? loadPolicyPack(rulesPath) : null, config.platform.id)
  const roomId = process.env.DAFEIYU_DANMAKU_ROOM_ID?.trim()
  const interactionSource = () => {
    const { roomUrl, interactionSource: source } = settings.getPlatform()
    return source === 'browser' && !roomUrl && roomId ? 'relay' : source
  }
  const conversation = new HostConversation({ session, settings, router, runtime,
    ...(roomId ? { roomId } : {}),
    roomForRun: () => interactionSource() === 'browser' ? settings.getPlatform().roomUrl : roomId,
    memory: liveMemory,
    canRecord: () => config.profiles.enabled && !config.killSwitch && settings.getDataUsage().confirmed,
    resolveViewer: (message) => {
      if (!message.viewerId) return undefined
      const input = { platform: config.platform.id, roomScope: message.roomId, platformUserId: message.viewerId,
        ...(message.nickname ? { nickname: message.nickname } : {}) }
      const viewerKey = identity.pseudonymize(input)
      if (config.profiles.enabled && !config.killSwitch && settings.getDataUsage().confirmed && liveMemory.personalizes(viewerKey)) {
        identity.resolve(input)
      }
      return viewerKey
    },
    checkModels: () => {
      localReadiness.available(localBase, modelDeploy.activeModel)
      if (cpuBase !== localBase && config.models.local.cpuFallbackEnabled) localReadiness.available(cpuBase, modelDeploy.activeModel)
    },
    recall: async (text, profileId) => {
      const characterId = profileId
      const { memories } = await retrievalService.retrieve({ text, characterId },
        { routes: { vector: false, lexical: config.retrieval.lexicalEnabled, graph: config.retrieval.graphEnabled } })
      const matched = memories.map((entry) => entry.text)
      if (!config.retrieval.lexicalEnabled) return matched
      // 已固化的记忆可从权威存储直接召回，包括还未建立向量索引的条目。
      const prefix = `${characterId}/`
      const stable = consolidationService.activeStable(prefix).filter((entry) => entry.scope.startsWith(prefix))
      const byId = new Map(stable.map((entry) => [entry.id, entry.claim]))
      const index = new Bm25Index()
      index.rebuild(stable.map((entry) => ({ id: entry.id, text: entry.claim })))
      const prioritized = index.search(text, config.retrieval.memoryTopK).map(({ id }) => byId.get(id)!)
      return [...new Set([...prioritized, ...matched])].slice(0, config.retrieval.memoryTopK).map((claim) => claim.slice(0, 240))
    },
  })
  const danmaku = new DanmakuFeed(conversation, {
    roomId, url: process.env.DAFEIYU_DANMAKU_URL, token: process.env.DAFEIYU_DANMAKU_TOKEN,
  })

  const douyinBrowser = new DouyinBrowserFeed(conversation)
  const stopInteraction = () => {
    danmaku.stop()
    douyinBrowser.stop()
  }

  return {
    config,
    featureGates,
    settings,
    dataDir,
    configPath,
    db,
    avatar,
    talkLikeYou,
    referenceVoiceStream,
    modelDeploy,
    cloudUsage,
    cloudBudget: () => liveCloudConfig().models.cloud.dailyBudgetCny,
    router,
    runtime,
    blackboard,
    arbiter,
    policy,
    memory,
    audience: { identity, profiles, deletion: deletionService, liveMemory },
    skills: { registry: skillRegistry, executor: skillExecutor },
    feedback: feedbackStore,
    gifts: {
      ledger: giftLedger,
      ack: giftAck,
      ingestGift: (input, nickname) => {
        const result = giftLedger.ingest(input)
        if (!result.duplicate && !result.ignored && result.quantityDelta > 0 && input.verified) {
          giftAck.enqueue({
            entryId: result.entryId ?? 0,
            viewerKey: input.viewerKey,
            ...(nickname !== undefined ? { nickname } : {}),
            giftName: input.giftId,
            receivedAtMs: Date.parse(input.receivedAt ?? new Date().toISOString()),
          })
        }
        return result
      },
    },
    retrieval: {
      service: retrievalService,
      indexer: retrievalIndexer,
      vector: vectorStore,
      graph: graphStore,
    },
    governance: {
      releases: releaseController,
      consolidation: consolidationService,
    },
    live: {
      session, platform, conversation, danmaku, interactionSource, stopInteraction,
      interactionStatus: () => interactionSource() === 'relay' ? danmaku.status :
        settings.getPlatform().roomUrl ? douyinBrowser.status : 'unconfigured',
      startInteraction: () => {
        if (interactionSource() === 'relay') danmaku.start()
        else douyinBrowser.start(settings.getPlatform().roomUrl)
      },
      trainingEntry: new TrainingEntry(trainingScheduler),
    },
    training: {
      samples: trainingSamples,
      scheduler: trainingScheduler,
    },
    dispose() {
      stopInteraction()
      conversation.reset()
      modelDeploy.dispose()
      referenceVoiceStream.dispose()
      talkLikeYou.stop()
      arbiter.stop()
      db.close()
    },
  }
}

// cordis 风格 activate 别名（宿主接入阶段直接使用）
export const activate = createPlugin

// ---------------------------------------------------------------------------
// 宿主 loader 入口（DSH 插件规范：name / inject / apply）
// ---------------------------------------------------------------------------

export const name = 'dsh-dafeiyu-evolve'
export const inject: readonly string[] = []

/** 宿主 apply：行 config.enabled=false 时跳过装配；ctx dispose 时释放资源。 */
export function apply(
  ctx: {
    logger?: { info(message: string, ...args: unknown[]): void; warn(message: string, ...args: unknown[]): void }
    on?(event: never, listener: never): unknown
  },
  config: { enabled?: boolean } = {},
): DafeiyuPluginHandle | null {
  if (config.enabled === false) {
    ctx.logger?.info('[dafeiyu] 行配置 disabled，跳过装配')
    return null
  }
  const handle = createPlugin({
    log: (message, ...args) => ctx.logger?.info(`[dafeiyu] ${message}`, ...args),
  })
  const broadcastWindow = new BroadcastWindow(handle, packageDir())
  ctx.on?.('dispose' as never, (() => {
    broadcastWindow.dispose()
    handle.dispose()
  }) as never)
  // Web 面板同源后端：/api/dafeiyu/*（connection/request 瀑布，未匹配路径放行）
  const handler = createRequestHandler(handle, broadcastWindow)
  ctx.on?.('connection/request' as never, (async (req: unknown, res: unknown, next: () => Promise<void>) => {
    await handler(
      req as Parameters<typeof handler>[0],
      res as Parameters<typeof handler>[1],
      next,
    )
  }) as unknown as () => Promise<void> as never)
  ctx.logger?.info('[dafeiyu] 共享 API 就绪：/api/dafeiyu/*')
  return handle
}
