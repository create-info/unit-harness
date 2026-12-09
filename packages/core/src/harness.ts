/**
 * Harness：Cordis 之上的薄封装（D3）。
 *
 * 职责边界：
 *  - 插件只见到 UnitHarnessContext，见不到 Cordis 类型；
 *  - 所有副作用经 exec/fs 封装，以便后续统一记录证据（D13）；
 *  - 插件加载失败不影响宿主（docs D4/D5）。
 */
import { Context } from '@deepseek-ai/cordis'
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn, execFileSync } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { probeIsolation } from './sandbox/probe.ts'
import { isJunkDirName, isVenvDir } from './fs/junk.ts'
import { EventStore } from './evidence/store.ts'
import { appendRollout } from './evidence/rollout.ts'
import { LlmGateway } from './llm/gateway.ts'
import { resolveProvider } from './llm/resolve.ts'
import { resolveContextWindow } from './llm/window.ts'
import { readConfig } from './llm/config.ts'
import { normalizeBudget, type BudgetConfig } from './agent/budget.ts'
import { runAgent } from './agent/loop.ts'
import type { AgentDeps } from './agent/loop.ts'
import { snapshotDir, diffSnapshots, collectArtifacts, sha256File } from './artifact/snapshot.ts'
import type { Artifact, Snapshot } from './artifact/snapshot.ts'
import { inferAssertions, runAssertion } from './verify/assertions.ts'
import type { AssertionOutcome } from './verify/assertions.ts'
import fsSync from 'node:fs'
import { workspaceDir } from './paths.ts'
import nodePath from 'node:path'
import { buildSystemPrompt } from './agent/prompt.ts'
import type { RunResult } from './agent/loop.ts'
import type { SessionEvent, SessionMeta } from './evidence/store.ts'
import { SESSION_KINDS } from './evidence/kinds.ts'
import type { EventSource, SessionKind } from './evidence/kinds.ts'
import { createHash } from 'node:crypto'
import { buildLandlockArgv, findLandlockHelper } from './sandbox/landlock.ts'
import { loadBackend, NATIVE_CAPS } from './backend/load.ts'
import { availableWorkers, runWorker, describeWorkers } from './worker/index.ts'
import type { WorkerInfo } from './worker/index.ts'
import type { WorkerResult } from './worker/types.ts'
import { createWorktree, worktreeDiff, isGitRepo, hasCommit } from './worker/worktree.ts'
import { detectTestCommand, runTests, describeVerify } from './worker/verify.ts'
import type { VerifyResult } from './worker/verify.ts'
import type { AgentBackend, BackendBridge, BackendCaps, BackendResult } from './backend/types.ts'
import type { LandlockHelper } from './sandbox/landlock.ts'
import { findBwrap, buildBwrapArgv } from './sandbox/bwrap.ts'
import { buildSeatbeltProfile, findSeatbelt } from './sandbox/seatbelt.ts'
import { toolchainPaths, executableRoots, shellInnerPrograms } from './sandbox/toolchains.ts'
import { McpRegistry } from './mcp/bridge.ts'
import { loadMcpServers } from './mcp/config.ts'
import { isPluginEnabled } from './llm/config.ts'
import { makeEdit, toPayload, readMaybeFile as readMaybe } from './checkpoint/store.ts'
import { loadHooks, matches, hookName } from './hook/hooks.ts'
import type { HookConfig, HookDef, HookEvent, HookOutcome } from './hook/hooks.ts'
import { allowAll, denyAll, needsApproval } from './approval/gate.ts'
import { addRule, loadRules, matchesRule, suggestPrefix, type ApprovalRule } from './approval/rules.ts'
import type { ApprovalDecision, ApprovalGate, ApprovalPolicy, ApprovalRequest } from './approval/gate.ts'
import { uhHome } from './paths.ts'
import type { Message, ImageInput } from './llm/types.ts'
import { discoverSkills, renderSkillIndex, skillRoots } from './skill/registry.ts'
import { sliceLines, formatEntry, formatHits, looksBinary } from './agent/tools/fs.ts'
import type { ReadResult } from './agent/tools/fs.ts'
import { loadHosts } from './remote/hosts.ts'
import { runRemote } from './remote/ssh.ts'
import { classify } from './remote/risk.ts'
import type { Skill } from './skill/registry.ts'
import type { SeatbeltInfo } from './sandbox/seatbelt.ts'
import { mkdirSync } from 'node:fs'
import os from 'node:os'
import { API_VERSION } from './types.ts'
import type {
  Disposer, ExecResult, ExecSpec, HookPoint, HookRegistration, HookSpec,
  IsolationLevel, IsolationReport, Plugin, ToolDefinition, UnitHarnessContext,
} from './types.ts'

/** SEA 产物是 CJS main，动态 import 需要用运行时求值，避免被打包器改写 */
const dynamicImport = new Function('s', 'return import(s)') as (s: string) => Promise<any>

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent'
const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 }

/**
 * 这条 stderr 是不是沙箱拒绝，而不是命令自己失败。
 *
 * 分不清的代价很大：把普通报错当沙箱拒绝，模型会一遍遍申请放宽；
 * 把沙箱拒绝当普通报错，模型只会换个写法重试然后放弃。所以只认
 * 各后端自己的固定方言（bwrap / landlock / seatbelt 各有各的说法）。
 */
export function isSandboxDenial(stderr: string): boolean {
  if (!stderr) return false
  const s = stderr.toLowerCase()
  return s.includes('read-only file system')
    || s.includes('permission denied')
    || s.includes('operation not permitted')
    || s.includes('权限不够')
    || s.includes('operation not allowed')
    || s.includes('eacces')
}

/** 查持久规则。只读不写——命中计数在 addRule 里做，查询不该有副作用 */
function findRule(argv: string[], cwd: string): ApprovalRule | null {
  try {
    return loadRules().find((r) => matchesRule(argv, cwd, r)) ?? null
  } catch {
    // 规则文件坏了不能挡住审批流程，退化成"每次都问"
    return null
  }
}

export interface HarnessOptions {
  pluginDirs?: string[]
  /** 审批策略：ask 逐次问（默认），allow 全放行，deny 一律拒 */
  approval?: ApprovalPolicy
  /** 自定义审批门（覆盖 approval 策略，用于 UI / API 场景） */
  gate?: ApprovalGate
  /**
   * 只读（Plan 模式）。
   *
   * 抄的是 Cursor 的 Ask/Plan 和 Claude Code 的 Plan mode：可以先调研、先说打算
   * 怎么做，但不许动文件。和审批档不是一回事——审批档问的是"要不要问你"，
   * 这里问的是"允不允许做"，所以它不能靠"问"来满足，只能拒。
   */
  readOnly?: boolean
  configs?: Record<string, unknown>
  /** path-guard 级别下是否允许执行（fail-closed 默认 false） */
  unconfined?: boolean
  logLevel?: LogLevel
  /** 可写工作区；默认 ~/.uh/work */
  workspace?: string
  /** 允许沙箱内读 home（默认 false：home 里有 .ssh/.aws 等） */
  allowHome?: boolean
  /** 禁止沙箱内 TCP 连接（landlock ABI >= 4） */
  denyNetwork?: boolean
  /** 是否把事实写进会话日志（doctor 之类的只读命令设为 false） */
  record?: boolean
  /** 会话标签，便于 `uh session list` 辨认 */
  label?: string
  /**
   * 续跑进**同一条**会话（网页多轮对话）。
   *
   * 不给就是新会话。给了就复用这条会话的 id 和事件流：左栏里一个对话是一条，
   * 回放能看到整段历史，state.json 继续往上累加——而不是每说一句就新开一条。
   */
  resumeSessionId?: string
  /** CLI 注入的版本号，写进 session/start */
  harnessVersion?: string
  /**
   * 派活之后要不要替用户跑一遍仓库的测试。auto（默认）＝认得出命令就跑，
   * off ＝一律不跑。认不出命令时永远不跑：绝不自编一个命令去跑别人的代码。
   */
  verify?: 'auto' | 'off'
  /** 日志写 stderr 而不是 stdout。stdio 协议（ACP）必须打开这个 */
  logToStderr?: boolean
  /** 事件回调，CLI 用来实时打印进度 */
  onEvent?: (kind: string, payload: Record<string, unknown>) => void
  /** 允许远端写操作（默认 false：只读才放行） */
  allowRemoteWrite?: boolean
  /** 允许远端毁灭性命令（默认 false） */
  allowRemoteDestructive?: boolean
  /** 远端命令超时（默认 60s） */
  remoteTimeoutMs?: number
  /** 流式：模型正文增量 */
  onText?: (delta: string) => void
  /** 流式：推理模型思考增量 */
  onReasoning?: (delta: string) => void
}

export interface RunTaskOptions {
  task: string
  /**
   * 谁推进这次 run：'native'（默认，自己的 loop）| 本地文件 | npm 包。
   * worker 角色（被 native 当工具调用）不由这里指定——那条路在 tools 里。
   */
  backend?: string
  /**
   * 界面上该显示的原话（不含 @文件内容、技能正文、MCP 交代）。
   * 不给就用 task —— 日志里记的仍是完整任务，模型看到的不变。
   */
  displayTask?: string
  /**
   * 成本预算（token）。到线就停，stoppedBy 会是 'budget'。
   * 与上下文预算（maxContextTokens）不是一回事：那个负责压缩历史，这个负责叫停。
   */
  budget?: { perRun?: number; perDay?: number; dayUsed?: number }
  provider?: string
  model?: string
  baseUrl?: string
  apiKey?: string
  maxSteps?: number
  maxSeconds?: number
  /** 结束时对工作区变更做自动验证（默认 true） */
  verify?: boolean
  /** 是否给模型 update_plan 工具（默认 true） */
  plan?: boolean
  /** 上下文窗口预算。缺省按模型解析（见 llm/window.ts），不写死；到 70% 自动压缩，0 关闭 */
  maxContextTokens?: number
  /** 是否启动 MCP server（默认 true） */
  mcp?: boolean
  /** 是否加载 skills（默认 true） */
  skills?: boolean
  /** 是否用流式（默认 true；管道/CI 里也无害，画面不抖只是更快） */
  stream?: boolean
  /** 续跑：上一次会话的消息 */
  resumeFrom?: Message[]
  /** 这条会话里的第几轮（默认 1）。多轮对话必须递增，见 runAgent 的同名字段 */
  turnIndex?: number
  /** 附在第一轮用户消息上的图片 */
  images?: ImageInput[]
}

export interface RunTaskOutcome extends RunResult {
  artifacts: Artifact[]
  verifications: Array<AssertionOutcome & { path: string }>
}

/** 一个 worker 干完之后我们知道的东西：结论、耗时、改了哪些文件、树在哪 */
interface WorkerTaskOutcome {
  agent: string
  ok: boolean
  text: string
  durationMs: number
  changed: Array<{ path: string; change: string }>
  toolsUsed: string[]
  /** 跑了几轮（>1 说明中途因为测试没过让它续修过） */
  rounds?: number
  /** 实际施加的写沙箱（'landlock-v6' / 'none'） */
  sandbox?: string
  worktree: { path: string; branch: string } | null
  diff?: { files: number; insertions: number; deletions: number; entries: string[] }
  error?: string
  sessionId?: string
  turns?: number
  usage?: { input: number; output: number; total: number }
  /** 派活之后 uh 自己跑的那一遍测试（不是 worker 声称的结果） */
  verify?: VerifyResult
}

export interface LoadedPlugin {
  name: string
  dir: string
  file: string
  status: 'loaded' | 'failed'
  error?: string
}

/**
 * 这次工具调用会写哪些文件。
 *
 * `apply_patch` 是唯一的写盘入口，路径在 patch 文本里（`*** Update File: x`），
 * 不在 args 的某个字段上——照着 args.path 找，永远找不到，等于检测从来不生效。
 */
export function writtenPaths(name: string, args: Record<string, unknown>): string[] {
  if (name === 'apply_patch') {
    const patch = String(args.patch ?? '')
    const out: string[] = []
    for (const line of patch.split('\n')) {
      const m = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line.trim())
      if (m?.[1]) out.push(m[1].trim())
    }
    return out
  }
  if (!/write|patch|edit|create|replace|append/i.test(name)) return []
  const t = String(args.path ?? args.file_path ?? args.file ?? '')
  return t ? [t] : []
}

export class Harness {
  readonly ctx: Context
  readonly isolation: IsolationReport
  readonly plugins: LoadedPlugin[] = []

  private readonly opts: HarnessOptions
  private readonly level: LogLevel
  private readonly disposers: Disposer[] = []
  private readonly toolRegistry = new Map<string, ToolDefinition>()
  private readonly hookRegistry: HookRegistration[] = []
  private readonly services = new Map<string, unknown>()
  /** 本机可用的 worker（claude / codex）。start() 时探一次，工具表按它决定加不加 call_agent */
  private workerList: WorkerInfo[] = []
  /** 这一轮是哪个 backend 在跑。默认 native；runTask 结束时复位 */
  private backendId = 'native'
  private backendCaps: BackendCaps = NATIVE_CAPS
  /** 这一轮写过的文件，等轮末封成一条 checkpoint/created */
  private pendingEdits: string[] = []
  /**
   * 本次 run 里被工具真正写过的相对路径——**不清空**，直到下次 runTask。
   *
   * 不能复用 pendingEdits：那个是"这一轮要封进 checkpoint 的"，sealCheckpoint
   * 一调用就清空了，而产物归属要在这之后才算。用一个专门的账本，顺序就无关了。
   * 归属只能靠它：快照只知道"目录里多了什么"，不知道是谁放的。
   */
  private writtenThisRun = new Set<string>()
  /** worker 编号：跨多次派活递增，否则日志里会出现两个「dsh#1」，事后分不清谁是谁 */
  private workerSeq = 0
  /**
   * 每条命令的执行窗口 [start, end]（毫秒）。
   *
   * 用来判断"这个文件是不是某条命令跑的时候出现的"。粒度是**单条命令**而不是
   * 整次 run：整次 run 的二十分钟里，隔壁会话、你自己随手存的文件都会落进来，
   * 那正是把别人的课件算到自己头上的原因。
   */
  private execWindows: Array<[number, number]> = []
  private readonly helper: LandlockHelper | null
  private readonly bwrap: { path: string } | null
  /** 本会话已批准的命令指纹（cwd + argv）。进程退出即失效，不落盘。 */
  private readonly approvedCommands = new Set<string>()
  private readonly seatbelt: SeatbeltInfo
  /** MCP server 桥接（外部进程，不在沙箱内） */
  readonly mcp = new McpRegistry()

  /** 子 agent 深度限制：再深只是把上下文切碎，没有收益 */
  private readonly maxSubAgentDepth = 2
  /** 一次 run 里最多起几个子 agent（深度不封口宽度，成本要封） */
  private readonly maxSubAgentTotal = 8
  private subAgentCount = 0

  /** 中断：Ctrl+C 走这里，而不是直接杀进程 */
  private readonly abortCtl = new AbortController()
  /** 用户在工作期间插的话，等下一个 step 边界交给模型 */
  /**
   * 排队中的插话。带 id 是为了让前端能「撤回一条再改写」：
   * 只按文本撤，同名两句就撤错；而且没有 id，前端点了编辑、原句已经按旧样子生效了。
   */
  private readonly steerQueue: { id: string; text: string }[] = []
  private steerSeq = 0

  /**
   * 现在是谁在干活。
   *
   * 子 agent 跑在自己的异步上下文里，于是所有事件——包括 harness 自己在
   * exec / callTool 里发的 `tool/call`——都自动带上它的名字。界面上
   * 「● worker1 · Listing files」就是从这里来的。把 agent 参数一路穿过
   * 二十个函数签名做不到这件事，因为工具事件是在 harness 里发的，不在循环里。
   */
  private readonly agentScope = new AsyncLocalStorage<string>()

  /** hooks 配置：每次 run 前重新读，改配置不用重启 */
  private hooks: HookConfig = {}

  /**
   * 执行某个挂点的 hook。返回**被挡下**的那些。
   *
   * hook 走 exec（沙箱内、有隔离记录），但它不是模型发起的，所以 source 是 internal：
   * 审批门不该因为一条用户自己配的检查脚本来问用户。
   */
  private async runHooks(event: HookEvent, ctx: { tool?: string; command?: string }): Promise<HookOutcome[]> {
    const defs = this.hooks[event] ?? []
    if (defs.length === 0) return []
    const shell = process.platform === 'win32' ? ['cmd', '/c'] : ['sh', '-c']
    const blocked: HookOutcome[] = []

    for (let i = 0; i < defs.length; i++) {
      const def = defs[i] as HookDef
      if (!matches(def, ctx.tool, ctx.command)) continue
      const name = hookName(event, def, i)
      let exitCode = 0
      let output = ''
      try {
        const r = await this.exec({
          argv: [shell[0] as string, ...shell.slice(1), def.run],
          timeoutMs: def.timeout_ms ?? 60_000,
          source: 'internal',
          env: {
            ...(ctx.tool ? { UH_TOOL: ctx.tool } : {}),
            UH_EVENT: event,
            ...(ctx.command ? { UH_COMMAND: ctx.command.slice(0, 2000) } : {}),
          },
        })
        exitCode = r.exitCode
        output = (r.stderr || r.stdout || '').trim()
      } catch (err) {
        exitCode = 1
        output = err instanceof Error ? err.message : String(err)
      }
      const decision = exitCode === 0 ? 'allow' : 'block'
      this.ev('hook/execution', { hook_name: name, event, decision, exit_code: exitCode }, 'hook')
      if (decision === 'block') blocked.push({ name, event, decision, exitCode, output })
    }
    return blocked
  }

  /**
   * 记一条可回滚的改写。
   *
   * 不落盘到别处——它本身就是事件。这既是 checkpoint（能反向应用），
   * 也是审计（能看到这一步改了哪个文件的哪一行）。
   */
  private recordEdit(rel: string, before: Buffer | null, after: Buffer | null): void {
    const edit = makeEdit(rel.replace(/^\.\//, ''), before, after)
    // 大正文外置：事件行要能一眼看完，日志不该被一个文件原文糊住
    const dir = this.session ? this.store.sessionDir(this.session.id) : null
    this.ev('checkpoint/file', toPayload(edit, dir), 'agent')
    // 攒着，等这一轮结束时发一条边界事件。
    // 一堆散落的 checkpoint/file 让人只能靠 turn 号去猜"哪些是同一批"；
    // 有明确的 created，回滚和审计都有边界可依
    if (!this.pendingEdits.includes(edit.path)) this.pendingEdits.push(edit.path)
    this.writtenThisRun.add(edit.path.replace(/^\.\//, ''))
  }

  /**
   * 一轮结束时把这一批改动封成一个 checkpoint。
   *
   * 没有改动就不发——空跑一轮不该在日志里留一个空 checkpoint，
   * 那会让 `uh undo` 以为"这一轮改过东西"。
   */
  private sealCheckpoint(label: string): void {
    if (!this.pendingEdits.length) return
    const files = this.pendingEdits.slice()
    this.pendingEdits.length = 0
    this.ev('checkpoint/created', { label, files, file_count: files.length }, 'agent')
  }

  /**
   * 只读模式下把写动作挡在这里。
   *
   * 报错文案是说给模型听的：它读得到，就知道该改成"把方案交出来"，
   * 而不是反复重试同一次写入。所以这里要写清**为什么**，不能只说 denied。
   */
  private refuseIfReadOnly(rel: string): void {
    if (!this.opts.readOnly) return
    throw new Error(
      `E_READ_ONLY: this run is in plan mode — "${rel}" was not written. ` +
      'Describe the change you would make instead; the user will switch modes to apply it.',
    )
  }

  /** 审批门：显式 gate 优先，否则按策略挑 */
  private approvalGate(): ApprovalGate {
    if (this.opts.gate) return this.opts.gate
    return this.opts.approval === 'allow' ? allowAll : denyAll
  }

  /** 请求中断（可重入：已中断时无副作用） */
  /**
   * 运行中追加指令。
   *
   * 不打断正在跑的步骤：排队，到下一个 step 边界才交给模型。这样已经发出的
   * 工具调用能正常收尾（事件日志不会停在「调用了但没结果」），而人看到走偏时
   * 仍然能立刻说一句，不用等它跑完再重来。
   */
  /**
   * 给上层（CLI / 剧本 / 宿主）记一条会话事实。
   *
   * `ev` 是私有的：内部的 step 事件顺序由 loop 决定，放开会让人乱插。
   * 但「这一次跑的是哪个剧本」这种事实只有上层知道，所以留一个窄口。
   */
  /**
   * 沙箱里能不能干活，一半取决于环境变量。
   *
   * 沙箱只让写工作区，但 npm 想写 ~/.npm、pip 想写 ~/.cache/pip、go 想写 ~/go-build、
   * cargo 想写 ~/.cargo——每一个都把「能装依赖」变成 EACCES。放宽沙箱去迁就它们
   * 是错的方向：真正该改的是「缓存放哪」。把这些位置指到工作区里的 .uh/，
   * 沙箱的边界不用动，工具就能正常跑。
   *
   * .uh 本来就被交付物快照跳过，所以这些缓存不会混进产物里。
   */
  private sandboxEnv(workdir: string): Record<string, string> {
    // 不生效的沙箱（path-guard/unconfined）也用同一套：换机器时行为一致，
    // 而且缓存留在项目里，清掉工作区就等于清掉缓存。
    const root = nodePath.join(workdir, '.uh')
    const dirs: Record<string, string> = {
      TMPDIR: nodePath.join(root, 'tmp'),
      TMP: nodePath.join(root, 'tmp'),
      TEMP: nodePath.join(root, 'tmp'),
      // XDG_CACHE_HOME / XDG_DATA_HOME 故意**不覆盖**。
      //
      // 这两个变量影响面太广：Playwright、Electron、各种桌面工具都用它找
      // 已安装的东西。指到工作区里，等于告诉 Playwright「浏览器在
      // <工作区>/.uh/cache/ms-playwright」——那里是空的，而真正的浏览器在
      // ~/.cache/ms-playwright。结果就是每个工作区都要重下几百兆，
      // 或者干脆报「浏览器没装」。
      //
      // 工具链缓存和工作区缓存不是一回事：npm/pip 的缓存按项目隔离是对的，
      // 浏览器这种「一次装好、到处复用」的资产必须留在 HOME。
      NPM_CONFIG_CACHE: nodePath.join(root, 'cache', 'npm'),
      npm_config_cache: nodePath.join(root, 'cache', 'npm'),
      YARN_CACHE_FOLDER: nodePath.join(root, 'cache', 'yarn'),
      PNPM_HOME: nodePath.join(root, 'cache', 'pnpm'),
      PIP_CACHE_DIR: nodePath.join(root, 'cache', 'pip'),
      GOCACHE: nodePath.join(root, 'cache', 'go-build'),
      GOMODCACHE: nodePath.join(root, 'cache', 'go-mod'),
      CARGO_HOME: nodePath.join(root, 'cache', 'cargo'),
      GRADLE_USER_HOME: nodePath.join(root, 'cache', 'gradle'),
      // uv 默认把缓存放在**当前目录**（`./.uvcache` 或 `$PWD/.cache/uv`）。
      // ppt-master 在这个工作区里装了一次依赖，就把几千个 lxml 头文件写进了
      // 工作区根目录——它们被算成「文件改动」，模型被喂进去，一条会话烧到
      // 三千多步还在读 `libxslt/*.h`。缓存属于工具，不属于项目。
      UV_CACHE_DIR: nodePath.join(root, 'cache', 'uv'),
      // pip 的 wheel 构建缓存同样别落在项目里
      PYTHONPYCACHEPREFIX: nodePath.join(root, 'cache', 'pycache'),
    }
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(dirs)) {
      try {
        fsSync.mkdirSync(v, { recursive: true })
        out[k] = v
      } catch {
        // 目录建不出来就别设了：设一个不存在的路径，工具会报一个更难懂的错误
      }
    }
    // 显式指回真实的浏览器缓存：即使将来有人又把 XDG_CACHE_HOME 改回工作区，
    // Playwright 也还找得到。存在才设，没装过就别造一个空目录骗它。
    const pw = nodePath.join(os.homedir(), '.cache', 'ms-playwright')
    try {
      if (fsSync.existsSync(pw)) out.PLAYWRIGHT_BROWSERS_PATH = pw
    } catch { /* 读不到就算了 */ }

    // 告诉程序它在被沙箱包着——很多工具会因此跳过不必要的家目录写入
    out.UH_SANDBOXED = '1'
    return out
  }

  note(kind: SessionKind, payload: Record<string, unknown>): void {
    this.ev(kind, payload)
  }

  /** 排一条插话，返回它的 id；空文本返回 null */
  steer(text: string): string | null {
    const t = text.trim()
    if (!t) return null
    const id = `s${++this.steerSeq}`
    this.steerQueue.push({ id, text: t })
    this.ev('steering/message', { id, text: t.slice(0, 200), status: 'queued' })
    return id
  }

  /**
   * 撤回一条还没被取走的插话。
   *
   * 前端点开编辑时必须先走这一步：否则用户还在输入框里改，原句已经在下一个
   * step 边界按旧样子生效了——「我改了啊」和「它照旧做了」会同时发生。
   */
  withdrawSteer(id: string): boolean {
    const i = this.steerQueue.findIndex((s) => s.id === id)
    if (i < 0) return false
    const [gone] = this.steerQueue.splice(i, 1)
    this.ev('steering/withdrawn', { id, text: (gone?.text ?? '').slice(0, 200) })
    return true
  }

  abort(): void {
    if (!this.abortCtl.signal.aborted) this.abortCtl.abort()
  }

  get aborted(): boolean {
    return this.abortCtl.signal.aborted
  }
  /** 工作区绝对路径（外部模块如剧本检查要读它） */
  readonly workspace: string
  private readonly store: EventStore
  private session: SessionMeta | null = null

  /**
   * 当前会话目录：rollout 和 state.json 都落这里。
   *
   * 会话还没分配 id 时返回 null——那种情况下这一轮本来也不该续（没有身份可续）。
   */
  private sessionDirForRollout(): string | null {
    if (!this.session) return null
    return this.store.sessionDir(this.session.id) ?? nodePath.join(uhHome(), 'sessions', this.session.id)
  }

  constructor(opts: HarnessOptions = {}) {
    this.opts = opts
    this.level = opts.logLevel ?? 'info'
    this.ctx = new Context()
    this.isolation = probeIsolation()
    this.helper = findLandlockHelper()
    this.bwrap = findBwrap()
    this.seatbelt = findSeatbelt()
    // 必须走 paths.ts，否则 UH_HOME 只影响事件存储、不影响工作区，测试隔离会失效
    this.workspace = opts.workspace ?? workspaceDir()
    try { mkdirSync(this.workspace, { recursive: true }) } catch { /* best effort */ }
    this.store = new EventStore()
  }

  /** 可写工作区根目录 */
  get workspaceDir(): string {
    return this.workspace
  }

  /** 当前会话 id（未开启记录时为 null） */
  get sessionId(): string | null {
    return this.session?.id ?? null
  }

  /** 供 CLI 读取历史会话 */
  get events(): EventStore {
    return this.store
  }

  private ev(
    kind: SessionKind,
    payload: Record<string, unknown>,
    source: EventSource = 'agent',
    parentId: string | null = null,
  ): SessionEvent | null {
    // 打上执行者：子 agent 的事件必须能在界面上认出是谁干的
    const actor = this.agentScope.getStore()
    const tagged = actor && payload.agent === undefined ? { ...payload, agent: actor } : payload
    this.opts.onEvent?.(kind, tagged)
    if (!this.session) return null
    try {
      return this.store.append(this.session.id, kind, tagged, { source, parentId })
    } catch (err) {
      this.log('warn', `event append failed (${kind}): ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  /** 记录一条验证断言结果（“验证即断言”，见 docs/event-model.md §4.2） */
  recordVerification(
    assertion: Record<string, unknown>,
    result: 'pass' | 'fail' | 'error' | 'skipped',
    detail?: unknown,
  ): void {
    this.ev('verification/asserted', { assertion, result, detail: detail ?? null }, 'environment')
  }

  /**
   * 当前生效的执行边界说明，供 UI/日志展示。
   *
   * 换 backend 之后这句话必须变：外部 backend 的命令不经过我们的沙箱，
   * 如果能拦审批却写“审批门生效”，界面就在替一个不存在的能力背书。
   */
  describeEnforcement(): string {
    const base = this.isolationSummary()
    if (this.backendId === 'native') return base
    const c = this.backendCaps
    const notes = [
      `backend ${this.backendId}`,
      c.approvals === 'gate'
        ? 'approvals via uh gate'
        : `approvals NOT gated by uh (${c.approvals})`,
      c.toolSurface === 'native'
        ? 'tools via uh sandbox'
        : 'commands run by the backend — uh sandbox does not apply to them',
      c.structured ? 'structured events' : 'screen-captured events (cannot be supervised)',
    ]
    return `${base} · ${notes.join('; ')}`
  }

  /** 隔离方式本身（与 backend 无关的那部分） */
  private isolationSummary(): string {
    if (this.bwrap) {
      return `bwrap via ${this.bwrap.path}; writes limited to ${this.workspace}; ` +
        'credential dirs (.ssh/.aws/.gnupg/.npmrc/...) masked with empty tmpfs'
    }
    if (this.helper) {
      return `landlock-v${this.helper.abi} via ${this.helper.path}; writes limited to ${this.workspace}; ` +
        'read is NOT restricted — landlock has no way to allow $HOME except .ssh, and ' +
        'blocking all of $HOME breaks git/npm/pip config' +
        (this.opts.allowHome ? ' (+home readable)' : '; home unreadable') +
        (this.opts.denyNetwork ? '; tcp blocked' : '')
    }
    if (this.seatbelt.available) {
      return `seatbelt via ${this.seatbelt.path}; writes limited to ${this.workspace}` +
        (this.opts.allowHome ? ' (+home readable)' : '; home unreadable') +
        (this.opts.denyNetwork ? '; network blocked' : '')
    }
    return this.isolation.enforced
  }

  /** 预算配置。每次现读文件——改了设置不用重启 */
  budget(): BudgetConfig {
    try {
      const raw = JSON.parse(fsSync.readFileSync(nodePath.join(uhHome(), 'config.json'), 'utf8')) as Record<string, unknown>
      return normalizeBudget(raw.budget)
    } catch {
      return { perRun: 0, perDay: 0 }
    }
  }

  /**
   * 今天已经花掉的 token。
   *
   * 现扫日志而不是记在内存：内存里那个数字只代表「这个进程见过多少」，
   * 而 ACP / Web / CLI 可能是三个进程，用户一天完全可能用其中两个。
   */
  todayUsage(): number {
    try {
      const store = new EventStore()
      const today = new Date().toISOString().slice(0, 10)
      let total = 0
      for (const meta of store.list({ limit: 200 })) {
        const dir = store.sessionDir(meta.id)
        if (!dir) continue
        let text = ''
        try { text = fsSync.readFileSync(nodePath.join(dir, 'events.jsonl'), 'utf8') } catch { continue }
        for (const line of text.split('\n')) {
          if (!line.includes('llm/response')) continue
          let ev: { kind?: string; timestamp?: string; payload?: { usage?: { total_tokens?: number } } }
          try { ev = JSON.parse(line) } catch { continue }
          if (ev.kind !== 'llm/response') continue
          // 只算今天：昨天的额度不该吃掉今天的
          if (!String(ev.timestamp ?? '').startsWith(today)) continue
          total += ev.payload?.usage?.total_tokens ?? 0
        }
      }
      return total
    } catch {
      return 0
    }
  }

  /** 当前实际隔离级别 */
  get isolationLevel(): IsolationLevel {
    return this.isolation.enforced
  }

  private log(level: LogLevel, msg: string, ...rest: unknown[]): void {
    if (LEVELS[level] < LEVELS[this.level]) return
    const line = `[uh:${level}] ${msg}`
    // 走 stdio 协议时（ACP）stdout 是数据通道，混进一个日志行客户端就解析失败。
    // 这不是可以「记得别 log」的事，得让默认行为本身分得清。
    if (this.opts.logToStderr) console.error(line, ...rest)
    else if (level === 'error') console.error(line, ...rest)
    else if (level === 'warn') console.warn(line, ...rest)
    else console.log(line, ...rest)
  }

  /** 扫描插件目录并 apply；record=true 时开启会话日志 */
  async start(): Promise<LoadedPlugin[]> {
    // 有没有可派活的 worker 决定工具表长什么样：没装 claude 还挂着 call_agent，
    // 模型会一直试着用一个永远失败的工具，然后向你解释“我做不到”
    this.workerList = await availableWorkers()

    if (this.opts.record !== false) {
      // 续跑：复用同一条会话。这里必须 reopen——上一轮的 dispose() 已经把它
      // 标成 ended，不改回 active，后面每一条事件都会被 store 拒绝。
      const reused = this.opts.resumeSessionId ? this.store.reopen(this.opts.resumeSessionId) : null
      if (reused) {
        this.session = reused
        this.ev('session/resumed', {
          workspace: this.workspace,
          harness_version: this.opts.harnessVersion ?? '0.0.0',
          reason: 'continue',
          isolation: this.isolation.enforced,
        }, 'environment')
      } else {
        this.session = this.store.create({
          workspace: this.workspace,
          harnessVersion: this.opts.harnessVersion ?? '0.0.0',
          ...(this.opts.label ? { label: this.opts.label } : {}),
        })
        this.ev('session/start', {
          workspace: this.workspace,
          harness_version: this.opts.harnessVersion ?? '0.0.0',
          isolation: this.isolation.enforced,
          available: this.isolation.available,
          platform: process.platform,
          arch: process.arch,
        }, 'environment')
      }
    }

    const dirs = this.opts.pluginDirs ?? []
    for (const dir of dirs) {
      let entries: Awaited<ReturnType<typeof readdir>> = [] as unknown as Awaited<ReturnType<typeof readdir>>
      try {
        entries = (await readdir(dir, { withFileTypes: true })) as unknown as typeof entries
      } catch {
        this.log('debug', `plugin dir not found: ${dir}`)
        continue
      }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue
        await this.loadOne(join(dir, String(ent.name)))
      }
    }
    return this.plugins
  }

  private async resolveEntry(pdir: string): Promise<string | null> {
    try {
      const pkg = JSON.parse(await readFile(join(pdir, 'package.json'), 'utf8')) as { main?: string }
      if (typeof pkg.main === 'string') {
        const p = join(pdir, pkg.main)
        await stat(p)
        return p
      }
    } catch { /* fall through to conventional names */ }

    for (const name of ['index.js', 'index.mjs', 'index.cjs']) {
      const p = join(pdir, name)
      try { await stat(p); return p } catch { /* next */ }
    }
    return null
  }

  private async loadOne(pdir: string): Promise<void> {
    const file = await this.resolveEntry(pdir)
    if (!file) {
      this.log('debug', `no entry in ${pdir}`)
      return
    }
    const record: LoadedPlugin = { name: pdir.split('/').pop() ?? pdir, dir: pdir, file, status: 'failed' }

    try {
      const mod = await dynamicImport(pathToFileURL(file).href)
      const plugin = (mod.default ?? mod) as Plugin
      const name = plugin?.name ?? record.name
      record.name = name

      if (plugin.apiVersion !== API_VERSION) {
        record.error = `E_API_VERSION: plugin requires apiVersion ${String(plugin.apiVersion)}, host provides ${API_VERSION}. ` +
          `Run: uh plugin migrate ${name} --to ${API_VERSION}`
        this.plugins.push(record)
        this.log('error', record.error)
        return
      }

      const config = (this.opts.configs?.[name] ?? this.opts.configs?.[name.replace(/\./g, '_')] ?? {}) as Record<string, unknown>
      const pctx = this.makePluginContext(name, config)
      await plugin.apply(pctx, config)
      record.status = 'loaded'
      this.plugins.push(record)
      this.log('info', `plugin loaded: ${name}`)
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err)
      this.plugins.push(record)
      this.log('error', `plugin failed: ${record.name} -> ${record.error}`)
    }
  }

  private makePluginContext(id: string, config: Readonly<Record<string, unknown>>): UnitHarnessContext {
    const self = this
    const scoped = (level: LogLevel) => (msg: string, ...rest: unknown[]) =>
      self.log(level, `[${id}] ${msg}`, ...rest)

    return {
      apiVersion: 1,
      id,
      config,

      log: {
        debug: scoped('debug'),
        info: scoped('info'),
        warn: scoped('warn'),
        error: scoped('error'),
      },

      tools: {
        register(tool: ToolDefinition) {
          if (self.toolRegistry.has(tool.name)) throw new Error(`tool already registered: ${tool.name}`)
          self.toolRegistry.set(tool.name, tool)
          const dispose = () => { self.toolRegistry.delete(tool.name) }
          self.disposers.push(dispose)
          return dispose
        },
        list: () => [...self.toolRegistry.values()].map((t) => ({ name: t.name, description: t.description })),
      },

      hooks: {
        on(point: HookPoint, spec: HookSpec) {
          const reg: HookRegistration = { point, spec }
          self.hookRegistry.push(reg)
          const dispose = () => {
            const i = self.hookRegistry.indexOf(reg)
            if (i >= 0) self.hookRegistry.splice(i, 1)
          }
          self.disposers.push(dispose)
          return dispose
        },
        list: () => [...self.hookRegistry],
      },

      exec: {
        run: (argv, opts) => self.exec({ ...opts, argv, signal: self.abortCtl.signal }),
      },

      sandbox: {
        probe: () => self.isolation,
        isolation: self.isolation.enforced,
      },

      provide<T>(name: string, impl: T): Disposer {
        self.services.set(name, impl)
        // 同时注册到 Cordis 上下文，让其他插件能用 ctx.<name> 取到
        try { (self.ctx as unknown as { provide?: (n: string, v: unknown) => void }).provide?.(name, impl) } catch { /* ignore */ }
        const dispose = () => { self.services.delete(name) }
        self.disposers.push(dispose)
        return dispose
      },

      inject<T>(name: string): T | undefined {
        return (self.services.get(name) as T | undefined)
      },

      effect(setup: () => Disposer | void): Disposer {
        const d = setup()
        const dispose = typeof d === 'function' ? d : () => {}
        self.disposers.push(dispose)
        return dispose
      },
    }
  }

  /** 唯一的命令执行入口；path-guard 下默认拒绝（fail-closed） */
  async exec(spec: ExecSpec): Promise<ExecResult> {
    let level = this.isolation.enforced
    let escalated = false
    const workdir0 = spec.cwd ?? this.workspace

    // 先记 tool/call：即使随后被拒绝，"有人试图执行"也必须留痕（审计完整性）
    const attempted = this.ev('tool/call', {
      tool: 'exec',
      argv: spec.argv,
      cwd: workdir0,
    }, 'agent')

    // ---- 只读（Plan）模式：能查不能改 ----
    // 放在审批门之前：这不是"要不要问"，是"根本不许"。问一遍再拒绝，
    // 屏幕上会多一条让人以为可以点的审批请求。
    if (spec.source === 'model' && this.opts.readOnly) {
      const cmdline = spec.argv.join(' ')
      if (classify(cmdline) !== 'read') {
        this.ev('tool/result', {
          tool: 'exec', status: 'refused', isolation: level, refused: true, denied_by: 'plan-mode',
        }, 'environment', attempted?.id ?? null)
        throw new Error(`E_READ_ONLY: plan mode — "${cmdline.slice(0, 120)}" was not run. ` +
          'Only read-only commands are allowed in plan mode; describe what you would run instead.')
      }
    }

    // ---- 审批门：模型发起的危险动作在人点头之前不执行 ----
    if (spec.source === 'model') {
      const cmdline = spec.argv.join(' ')
      const risk = classify(cmdline)

      // 越权申请：沙箱挡不住它想要的事，它明确要求这一次跑在外面。
      // 这种请求一律要问，而且不问"要不要"，问的是"同不同意这个理由"。
      if (spec.escalate) {
        const why = spec.escalate.trim().slice(0, 300) || '(no reason given)'
        const req: ApprovalRequest = {
          kind: 'exec',
          risk: risk === 'read' ? 'write' : risk,
          reason: `needs to run this outside the sandbox — ${why}`,
          summary: cmdline.length > 160 ? `${cmdline.slice(0, 157)}...` : cmdline,
          detail: `${cmdline}\n\nwhy: ${why}\n\nsandbox: ${level}`,
        }
        let decision: ApprovalDecision = 'allow'
        if (this.opts.approval === 'allow') {
          this.ev('approval/resolved', { kind: 'exec', risk, decision: 'allow', auto: true, escalation: true }, 'user')
        } else {
          const requested = this.ev('approval/requested', { ...req }, 'agent')
          decision = await this.approvalGate().request(req)
          this.ev('approval/resolved', { kind: 'exec', risk, decision, escalation: true }, 'user', requested?.id ?? null)
        }
        if (decision === 'deny') {
          this.ev('tool/result', {
            tool: 'exec', status: 'refused', isolation: level, refused: true, denied_by: 'approval',
          }, 'user', attempted?.id ?? null)
          throw new Error(
            'E_APPROVAL_DENIED: the user refused to run this outside the sandbox. ' +
            'Do not retry it and do not try to reach the same result through another command. ' +
            'Say what you could not do and why it needed to leave the sandbox.',
          )
        }
        escalated = true
        level = 'none'
      }
    }

    if (spec.source === 'model' && !spec.escalate) {
      const cmdline = spec.argv.join(' ')
      const risk = classify(cmdline)
      const verdict = needsApproval(risk, {
        // path-guard / none 时沙箱其实没在管写入
        isolationEnforced: level !== 'path-guard' && level !== 'none',
        kind: 'exec',
      })
      // 本会话内批准过的同一条命令（同参数、同目录）不再问第二遍。
      // Codex 的 ApprovedForSession 就是这个粒度：精确到 argv + cwd，
      // 因为它记住的是"这一条"，不是"这一类"——`rm -rf node_modules` 批一次，
      // 不代表下次 `rm -rf ~` 也该放行。
      const cmdKey = workdir0 + '\u0000' + spec.argv.join('\u0000')
      if (verdict.needed && this.approvedCommands.has(cmdKey)) {
        this.ev('approval/resolved', { kind: 'exec', risk, decision: 'allow', cached: true }, 'user')
        verdict.needed = false
      }

      // 持久规则：上次会话里点过「一直都行」，这里直接放行。
      // 规则带 cwd，所以换到别的项目会重新问。
      if (verdict.needed) {
        const hit = findRule(spec.argv, workdir0)
        if (hit) {
          this.ev('approval/resolved', {
            kind: 'exec', risk, decision: 'allow', cached: true, rule: hit.prefix.join(' '),
          }, 'user')
          verdict.needed = false
          // 会话缓存也记上，后面同一条命令不必再查盘
          this.approvedCommands.add(cmdKey)
        }
      }

      if (verdict.needed) {
        // 能被记住的前缀要先算出来给界面：null 时界面就不该显示「一直都行」
        const persistPrefix = suggestPrefix(spec.argv, risk)
        const req: ApprovalRequest = {
          kind: 'exec',
          risk,
          reason: verdict.reason,
          summary: cmdline.length > 160 ? `${cmdline.slice(0, 157)}...` : cmdline,
          detail: cmdline,
          persistPrefix,
          // 破坏性命中时记的是完整 argv，界面上不能画成通配
          persistExact: persistPrefix !== null && persistPrefix.length === spec.argv.length,
        }
        // approval/requested 的含义是「问过人了」。--yes 并不问人，只是自动批准，
        // 记一条 requested 会让审计日志撒谎
        let decision: ApprovalDecision = 'allow'
        if (this.opts.approval === 'allow') {
          this.ev('approval/resolved', { kind: 'exec', risk, decision: 'allow', auto: true }, 'user')
        } else {
          const requested = this.ev('approval/requested', { ...req }, 'agent')
          decision = await this.approvalGate().request(req)
          const resolved: Record<string, unknown> = { kind: 'exec', risk, decision: decision === 'deny' ? 'deny' : 'allow' }
          if (decision === 'allow-always' && persistPrefix) {
            const rule = addRule(persistPrefix, workdir0)
            resolved.rule = rule.prefix.join(' ')
            resolved.remembered = true
          }
          this.ev('approval/resolved', resolved, 'user', requested?.id ?? null)
        }
        if (decision !== 'deny') this.approvedCommands.add(cmdKey)
        if (decision === 'deny') {
          this.ev('tool/result', {
            tool: 'exec',
            status: 'refused',
            isolation: level,
            refused: true,
            denied_by: 'approval',
          }, 'user', attempted?.id ?? null)
          throw new Error(
            `E_APPROVAL_DENIED: ${verdict.reason}. The command was not run. ` +
            `Tell the user what it does and why it is needed; do not retry it silently.`,
          )
        }
      }
    }

    // 越权批准过的那一次是**有意**跑在沙箱外的，人已经点过头；
    // 再拿 fail-closed 拦一次，等于让刚批准的许可当场失效。
    if ((level === 'path-guard' || level === 'none') && this.opts.unconfined !== true && !escalated) {
      this.ev('tool/result', {
        tool: 'exec',
        status: 'error',
        isolation: level,
        error: 'E_SANDBOX_UNAVAILABLE',
        refused: true,
      }, 'environment', attempted?.id ?? null)
      throw new Error(
        `E_SANDBOX_UNAVAILABLE: current isolation is "${level}". ` +
        `Refusing to execute (fail-closed). Re-run with --allow-unconfined if you accept the risk.`,
      )
    }

    const started = Date.now()
    const timeoutMs = spec.timeoutMs ?? 60_000
    const callEv = attempted

    // 默认在工作区执行：工作区是唯一可写区域，cwd 必须与之一致
    const workdir = spec.cwd ?? this.workspace

    // 按平台选择施加方式：Linux = landlock helper，macOS = sandbox-exec
    // bwrap 排最前：它是唯一能既让工具链读得动、又挡住 ~/.ssh 的机制。
    // 用不了（userns 被禁）才退到 landlock —— 那条路读是放开的，见 bwrap.ts。
    // 判据是解析后的 level，不是请求里的 spec.isolation：
    // 越权批准后 level 会被改成 'none'，那一刻就真的不能套沙箱。
    const useBwrap = this.bwrap !== null && level !== 'none'
    const useLandlock = !useBwrap && this.helper !== null && level !== 'none'
    const useSeatbelt = !useBwrap && !useLandlock && this.seatbelt.available && level !== 'none'

    let cmd: string
    let args: string[]
    if (useBwrap) {
      cmd = this.bwrap!.path
      args = buildBwrapArgv(this.bwrap!, {
        argv: [...spec.argv],
        workspace: workdir,
        denyNetwork: this.opts.denyNetwork,
        extraReadOnly: [...toolchainPaths().readOnly, ...this.sandboxRoots(spec.argv, workdir)],
        allowHome: this.opts.allowHome,
      })
    } else if (useLandlock) {
      cmd = this.helper!.path
      args = buildLandlockArgv(this.helper!, {
        argv: [...spec.argv],
        workspace: workdir,
        // 默认让 home 可读。关掉它看起来更"安全"，实际是让 git、npm、pip、
        // 编辑器配置全部失效——沙箱于是保护了一个什么都干不了的环境。
        // 真正的凭据屏蔽交给 bwrap（能精确盖目录）；landlock 做不到，状态里如实写。
        allowHome: this.opts.allowHome !== false,
        denyNetwork: this.opts.denyNetwork,
        // 只读放行解释器/包管理器目录：否则 venv、nvm 在沙箱里全部失效
        extraReadOnly: [
          ...toolchainPaths().readOnly,
          ...this.sandboxRoots(spec.argv, workdir),
        ],
      })
    } else if (useSeatbelt) {
      const profile = buildSeatbeltProfile({
        workspace: workdir,
        allowHome: this.opts.allowHome,
        denyNetwork: this.opts.denyNetwork,
        extraReadOnly: [
          ...toolchainPaths().readOnly,
          ...this.sandboxRoots(spec.argv, workdir),
        ],
      })
      cmd = this.seatbelt.path
      args = ['-p', profile, '--', ...spec.argv]
    } else {
      cmd = spec.argv[0] as string
      args = spec.argv.slice(1)
    }

    return await new Promise<ExecResult>((resolve, reject) => {
      const child = spawn(cmd, args, {
        cwd: workdir,
        env: { ...process.env, ...this.sandboxEnv(workdir), ...(spec.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        // 自成进程组。照 Codex 的 process_group(0)：一条命令往往是棵进程树
        // （node 拉起 playwright，playwright 拉起 chromium），只杀直接子进程
        // 会让孙子进程变成孤儿继续跑——用户按了停止，浏览器还在后台开着。
        detached: process.platform !== 'win32',
      })

      /**
       * 杀整棵进程树，不只是直接子进程。
       *
       * Unix 上子进程是新的进程组组长，`kill(-pid)` 打的是整个组。
       * Windows 没有进程组，用 taskkill /T。
       */
      const killTree = (): void => {
        if (child.pid === undefined) return
        try {
          if (process.platform === 'win32') {
            spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
          } else {
            process.kill(-child.pid, 'SIGKILL')
          }
        } catch {
          // 组已经没了就退回到直接杀；两者都可能失败（进程已退出）
          try { child.kill('SIGKILL') } catch { /* already gone */ }
        }
      }

      // 中断要能打断正在跑的命令，否则用户按了 Ctrl+C 还得等它跑完
      const onAbort = (): void => { killTree() }
      if (spec.signal) {
        if (spec.signal.aborted) onAbort()
        else spec.signal.addEventListener('abort', onAbort, { once: true })
      }

      let truncated = false
      const LIMIT = 256 * 1024
      const timer = setTimeout(() => { killTree() }, timeoutMs)

      // 保留**头和尾**：超过上限后继续滑动保留最后一段。
      // 只留头会把错误信息（通常在结尾）丢掉，模型于是对着一堆进度日志发呆。
      const makeCollector = () => {
        let head = ''
        let tail = ''
        let over = false
        return {
          push(chunk: string): void {
            if (!over) {
              head += chunk
              if (head.length > LIMIT) {
                over = true
                tail = head.slice(-LIMIT)
                head = head.slice(0, LIMIT)
              }
            } else {
              tail = (tail + chunk).slice(-LIMIT)
            }
          },
          value(): string {
            if (!over) return head
            truncated = true
            return `${head}\n\n… [output too long; middle dropped] …\n\n${tail}`
          },
        }
      }
      const outC = makeCollector()
      const errC = makeCollector()

      child.stdout.on('data', (b: Buffer) => outC.push(b.toString('utf8')))
      child.stderr.on('data', (b: Buffer) => errC.push(b.toString('utf8')))
      child.on('error', (e) => { clearTimeout(timer); reject(e) })
      child.on('close', (code) => {
        clearTimeout(timer)
        spec.signal?.removeEventListener('abort', onAbort)
        const stdout = outC.value()
        const stderr = errC.value()
        const digest = createHash('sha256').update(stdout + stderr).digest('hex').slice(0, 16)
        // 记**实际**用的机制。越权批准过的那一次没有沙箱——
        // 这里如果照抄"我们有 landlock"，审计链就会给一次不受限的执行贴上受限的标签，
        // 那比没有日志更糟：它让你以为查过了。
        const actualIsolation: IsolationLevel = escalated
          ? 'none'
          : useBwrap ? 'bwrap'
          : useLandlock ? (`landlock-v${this.helper!.abi}` as IsolationLevel)
          : useSeatbelt ? 'seatbelt'
          : level
        // 记下这条命令的时间窗口：产物归属要用它——脚本生成的文件拿不到补丁，
        // 只能问"它是不是在某条命令执行期间出现的"。
        this.execWindows.push([started, Date.now()])
        this.ev('tool/result', {
          tool: 'exec',
          status: code === 0 ? 'ok' : 'error',
          exit_code: code ?? -1,
          isolation: actualIsolation,
          ...(escalated ? { escalated: true } : {}),
          duration_ms: Date.now() - started,
          output_digest: digest,
          truncated,
        }, 'environment', callEv?.id ?? null)
        resolve({
          exitCode: code ?? -1,
          stdout, stderr, truncated,
          durationMs: Date.now() - started,
          isolation: actualIsolation,
          ...(escalated ? { escalated: true } : {}),
        })
      })
    })
  }

  /** 当前工作目录下可用的 skills（只读，供 CLI/UI 展示） */
  get skills(): Skill[] {
    return discoverSkills(process.cwd()).filter((k) => isPluginEnabled('skill:' + k.name))
  }

  /** 已注册工具列表（只读）：插件工具 + MCP 桥接工具 */
  get tools(): ReadonlyArray<ToolDefinition> {
    const base = [...this.toolRegistry.values()]
    const mcpTools = this.mcp.tools.map((t) => ({
      name: t.name,
      description: t.description,
      schema: t.schema as unknown as ToolDefinition['schema'],
      handler: async (args: Record<string, unknown>) => this.callTool(t.name, args),
    }))
    const hosts = loadHosts().hosts
    const remoteTools: ToolDefinition[] = Object.keys(hosts).length === 0 ? [] : [{
      name: 'remote_exec',
      description:
        'Run a command on a configured remote host (e.g. a server you deploy to). ' +
        'Read-only commands run directly; anything that modifies the host is refused unless ' +
        'the user allowed it for this run. This does NOT run in the local sandbox — it runs ' +
        `on the remote machine. Hosts: ${Object.keys(hosts).join(', ')}`,
      schema: {
        type: 'object',
        properties: {
          host: { type: 'string', description: 'host name from hosts.json' },
          command: { type: 'string', description: 'shell command to run on the remote host' },
        },
        required: ['host', 'command'],
      } as unknown as ToolDefinition['schema'],
      handler: async (args: Record<string, unknown>) =>
        this.callTool('remote_exec', args),
    }]

    const workerTools: ToolDefinition[] = this.workerList.length === 0 ? [] : [{
      name: 'call_agent',
      description:
        'Hand a well-scoped piece of work to another coding agent running on this machine. ' +
        `Available: ${describeWorkers(this.workerList)}. It runs as its own process in a directory you ` +
        'name, with its own tools and its own permissions — uh cannot approve or block what it does, and ' +
        'it does not see this conversation. Use it for work that is big, independent and verifiable ' +
        '(refactor a module, write the tests for a spec, port a file), then check its result yourself. ' +
        'Always tell it exactly what "done" looks like and where to write.',
      schema: {
        type: 'object',
        properties: {
          agent: { type: 'string', enum: this.workerList.map((w) => w.name), description: 'which agent to dispatch' },
          task: { type: 'string', description: 'self-contained brief: goal, files in play, definition of done' },
          cwd: { type: 'string', description: 'directory inside the workspace to run in (default: workspace root)' },
          model: { type: 'string', description: 'optional model alias for that agent' },
          timeout_s: { type: 'number', description: 'hard timeout in seconds (default 900)' },
          resume: {
            type: 'boolean',
            description: 'continue this agent\'s previous session on the same directory (it remembers what it did last time)',
          },
          max_rounds: {
            type: 'number',
            description: '1-3: run the repository tests after it finishes and, if they fail, hand the failure back to the same agent to fix (default 1, no retry)',
          },
        },
        required: ['agent', 'task'],
        additionalProperties: false,
      } as unknown as ToolDefinition['schema'],
      handler: async (args: Record<string, unknown>) => this.callAgentTool(args),
    }, {
      name: 'dispatch_agents',
      description:
        'Hand out several independent pieces of work at once, each to its own coding agent, and get ' +
        'one report back. When this is a git repository every task runs in its own worktree and branch, ' +
        'so two agents cannot overwrite each other and you can review each result as a diff. Nothing is ' +
        'merged automatically. Use it when the tasks really are independent (different modules, different ' +
        'bugs); use call_agent for one task.',
      schema: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            maxItems: 4,
            description: 'independent tasks; each is a self-contained brief',
            items: {
              type: 'object',
              properties: {
                agent: { type: 'string', enum: this.workerList.map((w) => w.name) },
                task: { type: 'string', description: 'goal + files in play + definition of done' },
                cwd: { type: 'string', description: 'run in this workspace subdirectory **in place** (no worktree, so it can collide with other tasks); omit it in a git repo — each task then gets its own worktree' },
                model: { type: 'string' },
                timeout_s: { type: 'number' },
                resume: { type: 'boolean', description: 'continue that agent\'s previous session in this directory' },
              },
              required: ['agent', 'task'],
              additionalProperties: false,
            },
          },
          max_rounds: {
            type: 'number',
            description: '1-3: when the tests fail, hand the failure back to the same agent in the same worktree (resumed) so it can fix it (default 1)',
          },
          isolate: {
            type: 'string',
            enum: ['auto', 'none'],
            description: 'auto = a git worktree per task when possible (default); none = run in place',
          },
        },
        required: ['tasks'],
        additionalProperties: false,
      } as unknown as ToolDefinition['schema'],
      handler: async (args: Record<string, unknown>) => this.dispatchAgentsTool(args),
    }]

    return [...base, ...mcpTools, ...remoteTools, ...workerTools]
  }

  /**
   * 跑一次 agent 任务：模型在沙箱护甲里自主决定步骤，每步落事件。
   * 这是 harness 唯一"对外的主入口"。
   */
  /**
   * 一次 run 的外壳：与 backend 无关的部分全在这里。
   *
   * 顺序是刻意的——快照必须在 backend 动手**之前**拍，否则“这次改了什么”会把
   * 上一轮的尾巴也算进来；hooks 每次现读，改了 hooks.json 不用重启。
   */
  async runTask(o: RunTaskOptions): Promise<RunTaskOutcome> {
    const backend = await loadBackend(o.backend, this.nativeBackend())
    const caps = backend.caps()
    this.backendId = backend.id
    this.backendCaps = caps
    if (caps.approvals !== 'gate' || caps.toolSurface !== 'native') {
      this.log('warn', `backend ${backend.id}: ${this.describeEnforcement()}`)
    }
    this.ev('run/started', {
      backend: backend.id,
      role: backend.role,
      approvals: caps.approvals,
      tool_surface: caps.toolSurface,
      structured: caps.structured,
    }, 'environment')

    const before = o.verify === false ? null : snapshotDir(this.workspace)
    // 每次 run 重新读配置：改了 hooks.json 不用重启
    this.hooks = loadHooks(this.workspace)

    let result: BackendResult
    try {
      result = await backend.run({ spec: o, harness: this.backendBridge(backend) })
    } finally {
      this.backendId = 'native'
      this.backendCaps = NATIVE_CAPS
    }

    // 形状不对的 backend 会让后面每一步拿到 undefined，报出来的错和真正的原因
    // 差着十万八千里。在这里拦住，并直接点名是哪个 backend 没守约。
    if (!result || typeof result.text !== 'string' || typeof result.steps !== 'number' || !result.usage) {
      throw new Error(
        `E_BACKEND_RESULT: backend "${backend.id}" did not return { text, steps, usage, stoppedBy }`,
      )
    }

    return this.finishRun(result as RunResult, before)
  }

  /**
   * native backend：自己的 loop。
   *
   * 它是“能力不变”的基准——外部 backend 只是多一个 driver，不许改变这一条路上
   * 的工具面、审批口、检查点语义。
   */
  private async runNativeLoop(o: RunTaskOptions): Promise<RunResult> {
    const provider = await resolveProvider({
      ...(o.provider ? { provider: o.provider } : {}),
      ...(o.model ? { model: o.model } : {}),
      ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}),
      ...(o.apiKey ? { apiKey: o.apiKey } : {}),
    })

    // 这次跑用多大的窗口：按模型解析，别用全局常量
    const contextWindowFor = (providerId: string, model: string): number => {
      const entry = readConfig().providers[providerId] ?? {}
      return resolveContextWindow({
        model,
        explicit: entry.contextWindow,
        reported: entry.maxContextWindow ? { id: model, max: entry.maxContextWindow } : undefined,
      }).tokens
    }

    const gateway = new LlmGateway({
      primary: provider,
      emit: (kind, payload, parentId) => this.ev(kind, payload, 'agent', parentId ?? null)?.id ?? null,
    })

    // 关掉的技能不进工具表：它不该出现在模型的候选里，也不该被 use_skill 唤起
    const skills: Skill[] = o.skills === false
      ? []
      : discoverSkills(process.cwd()).filter((k) => isPluginEnabled('skill:' + k.name))
    const sys = buildSystemPrompt({
      // 与 exec 用的是同一个判据，别让提示词和实际行为各说一套
      homeReadable: this.opts.allowHome !== false,
      workspace: this.workspace,
      isolation: this.isolation.enforced,
      networkBlocked: this.opts.denyNetwork === true,
      planEnabled: o.plan !== false,
      readOnly: this.opts.readOnly === true,
      skillIndex: renderSkillIndex(skills),
      tools: this.tools.map((t) => ({ name: t.name, description: t.description })),
    })

    // system 提示不写进事件（体积大且含环境细节），只记摘要
    this.log('info', `provider: ${provider.def.id} (${provider.def.protocol}) model=${provider.model} — ${provider.source}`)

    // MCP：外部 server，按配置启动；单个失败不影响本次运行
    if (o.mcp !== false && this.mcp.isEmpty) {
      const loaded = loadMcpServers()
      // 在设置里关掉的 server 不启动。连上了才算"能用"，所以过滤必须在这一步之前。
      const keep = new Set(Object.keys(loaded.servers))
      for (const name of keep) if (!isPluginEnabled('mcp:' + name)) keep.delete(name)
      if (Object.keys(loaded.servers).length > 0) {
        await this.mcp.start(Object.fromEntries([...keep].map((n) => [n, loaded.servers[n]!])))
        for (const st of this.mcp.status) {
          this.log(st.error ? 'warn' : 'info',
            st.error ? `mcp ${st.name}: ${st.error}` : `mcp ${st.name}: ${st.tools} tool(s) via ${st.transport}`)
        }
        this.ev('tool/result', {
          tool: 'mcp/connect',
          status: this.mcp.status.some((x) => x.error) ? 'error' : 'ok',
          isolation: 'none',
          external: true,
          servers: this.mcp.status,
        }, 'environment')
      }
    }

    const makeSpawnerSelf = this
    function makeSpawner(level: number) {
        return async (subTask: string, subOpts: { maxSteps?: number }): Promise<string> => {
        if (level > makeSpawnerSelf.maxSubAgentDepth) {
          throw new Error(`E_AGENT_DEPTH: already ${level - 1} levels deep, refusing to go further`)
        }
        // 深度有界 ≠ 成本有界：每个子 agent 跑满 maxSteps、每步再派一个，
        // 深度 2 也能派出几十个。给整个 run 一个总数上限。
        if (makeSpawnerSelf.subAgentCount >= makeSpawnerSelf.maxSubAgentTotal) {
          throw new Error(
            `E_AGENT_BUDGET: this run already started ${makeSpawnerSelf.subAgentCount} sub-agents ` +
            `(limit ${makeSpawnerSelf.maxSubAgentTotal}). Do the remaining work yourself.`,
          )
        }
        // 名字要能被人念出来：worker1、worker2。以前叫 sub1，界面上出现时
        // 像内部编号，用户不知道该看哪一条
        const id = `worker${++makeSpawnerSelf.subAgentCount}`
        const startedAt = Date.now()
        const spawned = makeSpawnerSelf.ev('agent/spawned', { agent: id, task: subTask.slice(0, 200), level }, 'agent')
        // 子 agent 共用工作区、网关、工具，但**不是**另一个跟用户对话的人：
        //   - drainSteer：用户插话是给主 agent 的，子 agent 抢走会静默吃掉一句；
        //   - onText / onReasoning：子 agent 的思考会被当成主界面的实时输出，
        //     屏幕上就是一大片没有归属的 thinking（用户的原话：子代理没返回结果，
        //     只看到一堆碎片）。它的结论只走返回值。
        const subDeps: AgentDeps = { ...depsRef, spawnSubAgent: makeSpawner(level + 1) }
        delete subDeps.drainSteer
        delete subDeps.onText
        delete subDeps.onReasoning
        try {
          // 整个子 agent 跑在自己的异步上下文里：它发的事件（含 harness 里的
          // 工具事件）都会自动带上 worker 名字
          const sub = await makeSpawnerSelf.agentScope.run(id, () => runAgent(subDeps, {
            task: subTask,
            // 子 agent 也不设步数上限：它做的就是一轮探索，硬砍只会让它交回半截结论。
            // 成本由「最多几个子 agent」「嵌套多深」「总预算」和用户的 Stop 管，
            // 这些边界和任务长短无关，不会在正常工作时误伤。
            ...(subOpts.maxSteps ? { maxSteps: subOpts.maxSteps } : {}),
            signal: makeSpawnerSelf.abortCtl.signal,
          }))
          makeSpawnerSelf.ev('agent/finished', {
            agent: id,
            steps: sub.steps,
            tokens: sub.usage.total,
            duration_ms: Date.now() - startedAt,
            stopped_by: sub.stoppedBy,
          }, 'agent', spawned?.id ?? null)
          return `[${id} finished after ${sub.steps} steps]\n${sub.text || '(no text)'}`
        } catch (err) {
          makeSpawnerSelf.ev('agent/finished', {
            agent: id,
            error: err instanceof Error ? err.message.slice(0, 200) : String(err),
            duration_ms: Date.now() - startedAt,
          }, 'agent', spawned?.id ?? null)
          throw err
        }
          }
    }


    // 子 agent 的闭包要引用「同一个 deps 对象」，而它正在被构造
    let depsRef: AgentDeps
    const agentDeps: AgentDeps = {
        workspace: this.workspace,
        system: sys,
        // 每步边界取走积压的插话。放在 step 而不是工具执行中间：半路改消息
        // 会让正在进行的工具调用上下文对不上，日志也读不懂
        drainSteer: () => this.steerQueue.splice(0),
        gateway,
        tools: this.tools,
        runCommand: async (a) => {
          if (!Array.isArray(a.argv) || a.argv.length === 0 || a.argv.some((x) => typeof x !== 'string')) {
            throw new Error('run_command expects argv: string[] with at least one element')
          }
          const r = await this.exec({
            argv: [a.argv[0] as string, ...a.argv.slice(1)],
            ...(a.timeoutMs ? { timeoutMs: a.timeoutMs } : {}),
            ...(a.escalate ? { escalate: a.escalate } : {}),
            signal: this.abortCtl.signal,
            source: 'model',
          })
          const body = r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : '')

          // 撞了沙箱墙的人（模型）需要知道两件事：这不是命令写错了，以及有正规的
          // 申请通道。否则它只会换个写法再撞一次，或者干脆报告"做不到"。
          const hint = r.exitCode !== 0 && !r.escalated && isSandboxDenial(r.stderr)
            ? `\n\n[sandbox: refused by ${r.isolation} — this is the boundary, not a bug in your command. `
              + `Writes are only allowed inside ${this.workspace}.]\n`
              + `[sandbox: if this genuinely has to happen, call run_command again with `
              + `escalate:"<one line saying why>". The user is asked first, and only that one command runs outside.]`
            : ''
          return { content: `exit=${r.exitCode} isolation=${r.isolation}\n${body}${hint}`.trim() }
        },
        callTool: (name, args) => this.callTool(name, args),
        // apply_patch 在 loop 内执行，不经过 callTool，所以检查挂在这一层
        writeClash: (name, args) => {
          const clash = this.writeClashesWithPendingBranch(name, args)
          if (!clash) return null
          this.ev('worker/overlap', { files: clash.files, branches: clash.branches }, 'agent', null)
          return `⚠ 这个文件在**还没合并**的 ${clash.branches.join('、')} 里也改过（${clash.files.join('、')}）。` +
            '\n别在主工作区自己再改一份：要么先合并那条分支（界面上点「合并」），要么把两边的改动合成一处。' +
            '\n现在这样会得到两份互相冲突的修法，合并时必然冲突。'
        },
        readFile: (rel) => {
          try {
            return fsSync.readFileSync(this.safeJoin(rel), 'utf8')
          } catch {
            return null
          }
        },
        // 工作区之外只额外放行技能目录：读技能正文/脚本要用（见 readSliceAnywhere）
        readSlice: (rel, offset, limit) => this.readSliceAnywhereFull(rel, offset, limit),
        listTree: (rel, depth) => {
          try {
            const root = this.safeJoin(rel)
            if (!fsSync.statSync(root).isDirectory()) return null
            const lines: string[] = []
            const walk = (dir: string, level: number): void => {
              if (level > depth) return
              const entries = fsSync.readdirSync(dir, { withFileTypes: true })
                .filter((e) => !e.name.startsWith('.') || e.name === '.env.example')
                .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
              for (const e of entries) {
                const abs = nodePath.join(dir, e.name)
                if (e.isDirectory()) {
                  lines.push(formatEntry(e.name, true, 0, level - 1))
                  if (level < depth) walk(abs, level + 1)
                } else {
                  let bytes = 0
                  try { bytes = fsSync.statSync(abs).size } catch { /* raced with the agent's own write */ }
                  lines.push(formatEntry(e.name, false, bytes, level - 1))
                }
              }
            }
            walk(root, 1)
            return lines.length ? lines.join('\n') : '(empty directory)'
          } catch { return null }
        },
        grep: (rel, pattern, opts) => {
          try {
            const root = this.safeJoin(rel)
            let re: RegExp
            try { re = new RegExp(pattern, 'i') } catch { return null }
            const nameRe = opts.glob
              ? new RegExp('^' + opts.glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
              : undefined
            const hits: { path: string; line: number; text: string }[] = []
            let scanned = 0

            const walk = (abs: string): boolean => {
              let st: fsSync.Stats
              try { st = fsSync.statSync(abs) } catch { return false }
              if (st.isDirectory()) {
                const base = nodePath.basename(abs)
                if (isJunkDirName(base)) return false
                if (isVenvDir(abs)) return false
                for (const e of fsSync.readdirSync(abs)) {
                  if (walk(nodePath.join(abs, e))) return true
                }
                return false
              }
              if (st.size > 2_000_000) return false
              if (nameRe && !nameRe.test(nodePath.basename(abs))) return false
              let buf: Buffer
              try { buf = fsSync.readFileSync(abs) } catch { return false }
              if (looksBinary(buf)) return false
              scanned++
              const relPath = nodePath.relative(this.workspace, abs)
              const lines = buf.toString('utf8').split('\n')
              for (let i = 0; i < lines.length; i++) {
                if (re.test(lines[i] as string)) {
                  hits.push({ path: relPath, line: i + 1, text: lines[i] as string })
                  if (hits.length >= opts.max) return true
                }
              }
              return false
            }
            walk(root)
            return { text: formatHits(hits, { pattern, max: opts.max, filesScanned: scanned }), count: hits.length }
          } catch { return null }
        },
        // 看图：给模型真正看像素的通路。挡三件事——路径逃逸（safeJoin）、
        // 非图片（按扩展名 + 魔数判断，不靠调用方传的 mediaType）、太大的图
        // （base64 进上下文很贵，4MB 原图 ≈ 5.3MB base64）。
        readImage: (rel) => {
          try {
            const abs = this.safeJoin(rel)
            const ext = nodePath.extname(abs).toLowerCase()
            const mediaType = ext === '.png' ? 'image/png'
              : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
                : ext === '.webp' ? 'image/webp'
                  : ext === '.gif' ? 'image/gif' : ''
            if (!mediaType) return null
            const st = fsSync.statSync(abs)
            if (!st.isFile() || st.size > 4 * 1024 * 1024) return null
            return { mediaType, data: fsSync.readFileSync(abs).toString('base64') }
          } catch {
            return null
          }
        },
        writeBytes: (rel, bytes) => {
          this.refuseIfReadOnly(rel)
          // 二进制走独立入口：writeFile 收字符串，图片过一遍 utf8 编码就废了
          const abs = this.safeJoin(rel)
          const before = readMaybe(abs)
          fsSync.mkdirSync(nodePath.dirname(abs), { recursive: true })
          fsSync.writeFileSync(abs, bytes)
          this.recordEdit(rel, before, Buffer.from(bytes))
        },
        writeFile: (rel, content) => {
          this.refuseIfReadOnly(rel)
          const abs = this.safeJoin(rel)
          const before = readMaybe(abs)
          fsSync.mkdirSync(nodePath.dirname(abs), { recursive: true })
          fsSync.writeFileSync(abs, content)
          this.recordEdit(rel, before, Buffer.from(content, 'utf8'))
        },
        deleteFile: (rel) => {
          this.refuseIfReadOnly(rel)
          const abs = this.safeJoin(rel)
          const before = readMaybe(abs)
          try { fsSync.unlinkSync(abs) } catch { /* already gone */ }
          if (before) this.recordEdit(rel, before, null)
        },
        /**
         * 子 agent：同一套执行环境，一段新对话。
         *
         * 深度用**闭包**带下去，不用共享计数器：计数器在多路并行时会互相覆盖，
         * 实测能把限制放穿到三层（1+6+36 次派活）。参数化闭包没有这个漏洞。
         */
        spawnSubAgent: makeSpawner(1),
        runHooks: (event, ctx) => this.runHooks(event, ctx),
        planEnabled: o.plan !== false,
        skills,
        ...(o.stream !== false ? {
          onText: (d: string) => { this.opts.onText?.(d) },
          onReasoning: (d: string) => { this.opts.onReasoning?.(d) },
        } : {}),
        // 上下文预算按**模型**算，不写死。
        // 顺序：显式参数 > UH_MAX_CONTEXT > 配置里这个 provider 的 contextWindow
        //      > 内置表按模型名 > 默认 32k。
        // 为什么必须这样：同一个进程接本地 27B（128k）和接 Claude（200k），
        // 预算就该是两个数。写死 32000 会把 128k 的模型按 32k 反复压缩，
        // 刚读到的内容被摘要掉、模型回去重读，step 和 token 一起涨。
        maxContextTokens: o.maxContextTokens
          ?? (Number(process.env.UH_MAX_CONTEXT) > 0 ? Number(process.env.UH_MAX_CONTEXT) : undefined)
          ?? contextWindowFor(provider.def.id, provider.model),
        ev: (kind, payload) => this.ev(kind, payload, 'agent')?.id ?? null,
        log: (m) => this.log('info', m),
    }
    depsRef = agentDeps

    // 每条消息都要写盘，所以目录只算一次
    const rolloutDir = this.sessionDirForRollout()
    const result = await runAgent(
      agentDeps,
      {
        task: o.task,
        ...(o.displayTask ? { displayTask: o.displayTask } : {}),
        ...(o.maxSteps ? { maxSteps: o.maxSteps } : {}),
        ...(o.maxSeconds ? { maxSeconds: o.maxSeconds } : {}),
        signal: this.abortCtl.signal,
        ...(o.resumeFrom ? { initialMessages: o.resumeFrom } : {}),
        ...(o.turnIndex ? { turnIndex: o.turnIndex } : {}),
        ...(o.images?.length ? { images: o.images } : {}),
        // 预算从配置读，今天已用的量现场算——不能信内存里的计数器，
        // 那是"这个进程见过多少"，不是"今天花了多少"
        ...(this.budget().perRun || this.budget().perDay
          ? { budget: { ...this.budget(), dayUsed: this.todayUsage() } }
          : {}),
        // 边跑边追加：被打断的那一轮也留得下已经发生的事。
        // 会话目录要现在就知道，所以先算一次（store 里已经建好这条会话了）
        ...(rolloutDir
          ? {
              onMessage: (m: Message) => appendRollout(rolloutDir, { type: 'message', message: m }),
              onCompacted: (msgs: Message[]) => appendRollout(rolloutDir, { type: 'compacted', messages: msgs }),
            }
          : {}),
      },
    )

    return result
  }

  /**
   * 所有 backend 共用的收尾：封检查点、落 state.json、登记产物、跑断言。
   *
   * 这一段必须共用。谁跑的都一样要对得起来——“这次改了什么”“能不能回滚”
   * 不能因为换了个 driver 就换个答案。那正是参考产品最薄、我们最该守住的地方。
   */
  private async finishRun(result: RunResult, before: Snapshot | null): Promise<RunTaskOutcome> {
    // 封这一轮的 checkpoint。放在这里而不是 recordEdit 里：
    // 一次改动属于哪一轮由外层决定，编辑器自己不知道 turn 的边界。
    // 中断和预算停下也要封——已经写下去的文件必须能回滚。
    this.sealCheckpoint(`turn ${result.steps} steps, ${result.stoppedBy}`)

    // 落盘对话状态：这是 --continue 的唯一依据。
    // 只写最后一个会话就够了，但每次覆盖写，保证「最后的状态」永远是最新的。
    if (this.session) {
      try {
        // 会话目录按 YYYY/MM/DD 分层了，让 store 告诉我们它在哪
        const sdir = this.store.sessionDir(this.session.id)
        const statePath = nodePath.join(sdir ?? nodePath.join(uhHome(), 'sessions', this.session.id), 'state.json')
        fsSync.writeFileSync(statePath, JSON.stringify({
          session_id: this.session.id,
          updated_at: new Date().toISOString(),
          stopped_by: result.stoppedBy,
          plan: result.plan ?? [],
          // base64 不落盘：一份带截图的会话能让 state.json 涨到几十 MB，
          // 续跑时按 path 重新读就行
          messages: result.messages.map((m) => (m.images?.length
            ? { ...m, images: m.images.map((i) => ({ path: i.path, mediaType: i.mediaType, data: '' })) }
            : m)),
        }), 'utf8')
      } catch { /* 状态落盘失败不该让整次运行失败 */ }
    }

    // 中断不是失败：把「被谁停下的」写清楚，下次 --continue 才知道从哪接
    if (result.stoppedBy === 'interrupted') {
      this.ev('session/interrupted', {
        steps: result.steps,
        had_plan: (result.plan ?? []).length > 0,
        workspace: this.workspace,
      }, 'agent')
      this.log('warn', 'run interrupted by signal')
    }

    // ---- 交付物闭环：改了什么 → 登记 → 断言 → 事件 ----
    const artifacts: Artifact[] = []
    const verifications: Array<AssertionOutcome & { path: string }> = []

    if (before) {
      const after = snapshotDir(this.workspace)
      const changes = diffSnapshots(before, after)
      // writtenThisRun 就是"这次 run 里我们自己写过的文件"——记账发生在真正落盘的
      // 那一刻，不是事后猜的。不在里面的产物按 snapshot 记，界面不能认领。
      artifacts.push(
        ...collectArtifacts(this.workspace, changes, after, this.writtenThisRun, this.execWindows),
      )

      // 删掉文件不是错误：它和「改了文件」是同一类事实，只是方向相反。
      // 以前这里发一条 `error`，于是一次完整成功的运行下面会挂着红字
      // 「ERROR: files were removed during the run」——模型按要求清掉了临时文件，
      // 屏幕上却像出了事故。删掉的每个文件都单独记一条 checkpoint/file，
      // diff 那边就能看出它没了（而不是只有一句含糊的报错）。
      for (const gone of changes.removed) {
        this.ev('checkpoint/file', { path: gone, deleted: true, added: 0, removed: 0 })
      }

      for (const art of artifacts) {
        this.ev('artifact/emitted', {
          path: art.path,
          sha256: art.sha256,
          bytes: art.bytes,
          kind: nodePath.extname(art.path).replace('.', '') || 'file',
          // 谁写的：'tool' 才有资格进"这次产出"。读日志的人和界面都靠这个字段
          source: art.source,
        })

        const deps = {
          workspace: this.workspace,
          exec: async (argv: [string, ...string[]]) => {
            const r = await this.exec({ argv })
            return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }
          },
          exists: (rel: string) => fsSync.existsSync(this.safeJoin(rel)),
          size: (rel: string) => {
            try { return fsSync.statSync(this.safeJoin(rel)).size } catch { return -1 }
          },
          sha256: (rel: string) => sha256File(this.safeJoin(rel)),
        }

        // 只验证"自己写出来的"东西。给一个别人写的文件挂上 ✓ 3/3，
        // 就是在用勾号替不存在的归属背书——那比不显示更糟。
        if (art.source === 'snapshot') continue
        for (const a of inferAssertions(art)) {
          const out = await runAssertion(a, deps)
          this.recordVerification(a as unknown as Record<string, unknown>, out.result, out.detail)
          verifications.push({ path: art.path, ...out })
        }
      }
    }

    return { ...result, artifacts, verifications }
  }

  /**
   * call_agent 的实现：把一段活派给本机的另一个 agent，等它干完，把结果和
   * “它到底改了什么”一起带回上下文。
   *
   * 三条规矩：
   *  1. **派活是危险动作，先问人。** 它以自己的权限在用户的目录里改文件，我们的
   *     审批门管不到它跑起来之后的行为——只能在“要不要派”这一层设闸。
   *  2. **结果必须是可验证的**：带前后快照的差异，而不是一段自述。只有自述的话，
   *     主 agent 就只能转述“它说它做完了”，等于把验收也一起交出去了。
   *  3. **失败要带人话**：没登录、超时、退出码，各有各的下一步。
   */
  private async callAgentTool(args: Record<string, unknown>): Promise<{ content: string }> {
    const agent = String(args.agent ?? '').trim()
    const task = String(args.task ?? '').trim()
    if (!agent || !task) return { content: 'call_agent expects { agent, task }' }

    const known = this.workerList.find((w) => w.name === agent)
    if (!known) {
      const names = this.workerList.map((w) => w.name).join(', ')
      return {
        content: `no worker named "${agent}". installed: ${names || '(none)'} ` +
          '— use one of those, or do the work yourself.',
      }
    }

    const relDir = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '.'
    let dir: string
    try {
      dir = this.safeJoin(relDir)
    } catch {
      return { content: `E_PATH_ESCAPE: "${relDir}" is outside the workspace` }
    }
    try {
      if (!fsSync.statSync(dir).isDirectory()) return { content: `not a directory: ${relDir}` }
    } catch {
      return { content: `no such directory in workspace: ${relDir}` }
    }

    const denied = await this.askToDispatch([{ agent, task }], `in ${relDir}`)
    if (denied) return { content: denied }

    const startedAt = Date.now()
    // 字段叫 worker 而不是 agent：事件里的 agent 是「执行者」的保留含义
    // （子 agent 的事件都带它），用同一个名字界面会把 "claude" 当成 who() 前缀，
    // 屏幕上就成了「claude · 交给 claude」
    const callEv = this.ev('tool/call', {
      tool: 'call_agent', name: 'call_agent', worker: agent,
      argv: [agent, task.slice(0, 200)], cwd: relDir,
    }, 'agent')

    const run = await this.executeWorkerTask({
      agent,
      task,
      dir,
      label: relDir,
      // 单发不带序号：界面和日志里就叫「claude」；序号只用来区分同一次派活里的多个
      tag: `worker:${agent}`,
      worktree: null,
      ...(typeof args.model === 'string' && args.model ? { model: args.model } : {}),
      ...(typeof args.timeout_s === 'number' && args.timeout_s > 0 ? { timeoutMs: args.timeout_s * 1000 } : {}),
      ...(args.resume === true ? { resume: true } : {}),
      ...(typeof args.max_rounds === 'number' ? { maxRounds: args.max_rounds } : {}),
    })

    this.ev('tool/result', {
      tool: 'call_agent', status: run.ok ? 'ok' : 'error', isolation: 'none',
      duration_ms: Date.now() - startedAt,
      ...(run.error ? { error: run.error.slice(0, 300) } : {}),
    }, 'agent', callEv?.id ?? null)

    return { content: this.renderWorkerOutcome(run) }
  }

  /**
   * 一次派活：N 个 worker 各干各的，各自一棵树。
   *
   * 为什么要有这个批量口，而不是让模型连着调 N 次 call_agent：
   *  - 审批要一次，不是 N 次（N 次弹窗会让人闭着眼睛按同意，等于没有审批）；
   *  - 隔离要真的隔离：同一个目录并发写，事后连“这是谁写的”都判不出来；
   *  - 汇总要能一眼看完：谁成了、谁改了哪些文件、分支叫什么。
   */
  private async dispatchAgentsTool(args: Record<string, unknown>): Promise<{ content: string }> {
    const raw = Array.isArray(args.tasks) ? args.tasks as Array<Record<string, unknown>> : []
    const tasks = raw
      .map((t) => ({
        agent: String(t.agent ?? '').trim(),
        task: String(t.task ?? '').trim(),
        // 「cwd 给了」不等于「要放弃隔离」：模型十次有九次会写个 "." 或工作区根，
        // 那只是“在仓库里干活”，不该因此退化成和别的 worker 抢同一个目录
        ...(typeof t.cwd === 'string' && t.cwd.trim() && !this.isWorkspaceRoot(t.cwd.trim()) ? { cwd: t.cwd.trim() } : {}),
        ...(typeof t.model === 'string' && t.model ? { model: t.model } : {}),
        ...(typeof t.timeout_s === 'number' && t.timeout_s > 0 ? { timeoutMs: t.timeout_s * 1000 } : {}),
      }))
      .filter((t) => t.agent && t.task)

    if (tasks.length === 0) return { content: 'dispatch_agents expects { tasks: [{ agent, task }, ...] }' }
    if (tasks.length > 4) return { content: 'dispatch_agents takes at most 4 tasks — split what you sent into two rounds' }
    for (const t of tasks) {
      if (!this.workerList.some((w) => w.name === t.agent)) {
        return { content: `no worker named "${t.agent}". installed: ${this.workerList.map((w) => w.name).join(', ') || '(none)'}` }
      }
    }

    const wantIso = String(args.isolate ?? 'auto') !== 'none'
    const maxRounds = typeof args.max_rounds === 'number' ? Math.max(1, Math.min(3, args.max_rounds)) : 1
    const gitReady = wantIso && await isGitRepo(this.workspace) && await hasCommit(this.workspace)

    const denied = await this.askToDispatch(
      tasks.map((t) => ({ agent: t.agent, task: t.task })),
      gitReady ? 'in isolated worktrees' : 'in the workspace (no git worktree isolation)',
    )
    if (denied) return { content: denied }

    const startedAt = Date.now()
    const tagBase = (this.session?.id ?? 'run').slice(-6)

    // 树是从 HEAD 建的：主工作区里没提交的改动，worker 一概看不见。
    // 不说清楚的话，人会以为“它在我的最新代码上干活”——其实不是，
    // 而且合并闸门会因为工作区脏直接拒绝，树就永远挂在那里。
    const dirtyBase = gitReady ? this.dirtyBaseFiles() : []
    if (dirtyBase.length) {
      this.ev('worker/dirty-base', { files: dirtyBase.slice(0, 20), count: dirtyBase.length }, 'environment')
    }

    // 先把树建好再一起开跑：一边建树一边起 worker，会有一个跑在还没建完的目录里
    const plans: Array<{ dir: string; worktree: { path: string; branch: string } | null; label: string; note?: string }> = []
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i] as { agent: string; task: string; cwd?: string }
      if (gitReady && !t.cwd) {
        const wt = await createWorktree(this.workspace, { tag: `${tagBase}-${i + 1}`, task: t.task })
        if ('error' in wt) {
          plans.push({ dir: this.workspace, worktree: null, label: '.', note: `worktree 没建成（${wt.error}），这个任务在工作区里跑` })
        } else {
          plans.push({ dir: wt.path, worktree: { path: wt.path, branch: wt.branch }, label: wt.branch })
        }
        continue
      }
      let dir = this.workspace
      let label = '.'
      if (t.cwd) {
        try { dir = this.safeJoin(t.cwd); label = t.cwd } catch { return { content: `E_PATH_ESCAPE: "${t.cwd}" is outside the workspace` } }
      }
      plans.push({ dir, worktree: null, label })
    }

    // 事件里的 isolated 记**实际结果**，不是意图：屏幕上那句「各一棵 git 树」必须是真的。
    // 真机第一次跑就吃了这个亏——模型顺手给了 cwd，隔离悄悄没了，日志还写着“各一棵树”。
    const isolatedNow = plans.length > 0 && plans.every((p) => p.worktree !== null)
    const callEv = this.ev('tool/call', {
      tool: 'dispatch_agents', name: 'dispatch_agents',
      count: tasks.length,
      workers: tasks.map((t) => t.agent),
      isolated: isolatedNow,
      ...(isolatedNow ? {} : {
        isolation_note: !wantIso
          ? '模型显式要求 isolate:none，全在主目录里跑（会互相覆盖）'
          : gitReady ? '部分任务没建成树（见报告）' : '工作区不是 git 仓库，全在主目录里跑',
      }),
    }, 'agent')

    // worker 的 cwd 是树，但树只是“从哪跑”，不是沙箱：真机上 dsh 直接按绝对路径
    // 把仓库根的 left.js 也改了。派活前后各拍一张工作区快照，越界的改动要报出来，
    // 否则“各一棵树、互不覆盖”就成了谎话。
    const wsBefore = isolatedNow ? snapshotDir(this.workspace) : null

    const runs = await Promise.all(tasks.map((t, i) => {
      const plan = plans[i] as typeof plans[number]
      return this.executeWorkerTask({
        agent: t.agent,
        task: t.task,
        dir: plan.dir,
        label: plan.label,
        tag: `worker:${t.agent}#${++this.workerSeq}`,
        worktree: plan.worktree,
        ...(t.model ? { model: t.model } : {}),
        ...(t.timeoutMs ? { timeoutMs: t.timeoutMs } : {}),
        ...(('resume' in t && t.resume === true) ? { resume: true } : {}),
        ...(maxRounds > 1 ? { maxRounds } : {}),
      })
    }))

    const strays: string[] = []
    if (wsBefore) {
      const wsAfter = snapshotDir(this.workspace)
      const d = diffSnapshots(wsBefore, wsAfter)
      for (const f of [...d.added, ...d.modified, ...d.removed]) {
        if (f.startsWith('.uh/')) continue
        strays.push(f)
      }
      if (strays.length) {
        this.ev('worker/stray-writes', { files: strays.slice(0, 20), count: strays.length }, 'environment', callEv?.id ?? null)
      }
    }

    const okCount = runs.filter((r) => r.ok).length
    const tested = runs.filter((r) => r.verify?.ran && !r.verify.preExisting)
    const passed = tested.filter((r) => r.verify?.ok).length
    const preRed = runs.filter((r) => r.verify?.ran && r.verify.preExisting).length
    const lines = runs.map((r, i) => {
      const verdict = r.verify?.ran
        ? (r.verify.ok ? ' · 测试过'
          : r.verify.preExisting ? ' · 基线红（不是它弄的）'
            : r.verify.timedOut ? ' · 测试超时' : ' · 测试没过')
        : ''
      const head = `${i + 1}. ${r.agent} ${r.ok ? '✓' : '✗'} ${(r.durationMs / 1000).toFixed(1)}s` +
        `${r.rounds && r.rounds > 1 ? ` · 续修 ${r.rounds - 1} 轮` : ''}` +
        `${r.worktree ? ` · ${r.worktree.branch}` : ''}` +
        `${r.diff ? ` · ${r.diff.files} 个文件 +${r.diff.insertions}/-${r.diff.deletions}` : r.changed.length ? ` · 改了 ${r.changed.length} 个文件` : ''}` +
        `${r.sandbox && r.sandbox !== 'none' ? ` · 沙箱内(${r.sandbox})` : r.worktree ? ' · 无沙箱' : ''}` + verdict
      const err = r.error ? `\n   ${r.error.slice(0, 200)}` : ''
      const note = plans[i]?.note ? `\n   ${plans[i]?.note}` : ''
      return head + err + note
    })

    this.ev('tool/result', {
      tool: 'dispatch_agents', status: okCount === runs.length ? 'ok' : 'error', isolation: 'none',
      duration_ms: Date.now() - startedAt,
      ok_count: okCount,
      total: runs.length,
    }, 'agent', callEv?.id ?? null)

    const review = gitReady
      ? `\n\n看改动：\n` + runs.filter((r) => r.worktree).map((r) => `  git -C ${this.workspace} diff HEAD...${r.worktree?.branch}`).join('\n') +
        '\n合并是你的事：这些分支和 .uh/worktrees 下的树都留着，不会自动合。' +
        '\n在合并之前，别自己在主工作区改同一个文件——那会变成两份互相冲突的修法。'
      : ''
    const body = runs.map((r, i) => `\n--- ${i + 1}. ${r.agent} ---\n${r.text ? r.text.slice(0, 4000) : '(no text)'}`).join('\n')
    const preNote = preRed ? `，${preRed} 个树基线就红（不计）` : ''
    const dirtyNote = dirtyBase.length
      ? `\n\n⚠ 主工作区还有 ${dirtyBase.length} 个文件没提交（${dirtyBase.slice(0, 3).join('、')}${dirtyBase.length > 3 ? ' …' : ''}）。` +
        '树是从 HEAD 建的，**看不到这些改动**；合并前闸门也会因为它们拒绝。先提交（或 stash）再合并。'
      : ''
    const noIsoNote = !isolatedNow && tasks.length > 1
      ? `\n\n⚠ 这次**没有隔离**：${tasks.length} 个 agent 在同一个目录里跑（${!wantIso ? '模型显式要求 isolate:none' : '建不了树'}）。` +
        '它们会互相覆盖同一批文件——结果里那个「改了 N 个文件」是合并计数，不是各自的。'
      : ''
    const strayNote = strays.length
      ? `\n\n⚠ 有 ${strays.length} 处改动落在了**主工作区**、不在任何分支里（worker 没老实待在自己的树里）：` +
        `\n  ${strays.slice(0, 8).join('\n  ')}` +
        '\n树只是“从哪跑”，不是沙箱。这些改动要不要保留，由你定；分支里的那份才是可审的。'
      : ''
    const testSummary = (tested.length && passed < tested.length
      ? `，测试 ${passed}/${tested.length} 过 —— 没过的那些分支别合并，先让它修`
      : tested.length ? `，测试全过（${tested.length} 个）` : '') + preNote
    return {
      content: `[派出去 ${runs.length} 个，完成 ${okCount} 个${testSummary}]\n${lines.join('\n')}${body}${review}${dirtyNote}${noIsoNote}${strayNote}`,
    }
  }

  /** 派活审批：一次问全部，拒绝就整批不派 */
  private async askToDispatch(tasks: Array<{ agent: string; task: string }>, where: string): Promise<string | null> {
    const who = tasks.map((t) => t.agent).join(', ')
    if (this.opts.approval === 'allow') {
      this.ev('approval/resolved', { kind: 'agent', risk: 'write', decision: 'allow', auto: true }, 'user')
      return null
    }
    const req: ApprovalRequest = {
      kind: 'agent',
      risk: 'write',
      summary: tasks.length === 1
        ? `hand off to ${who}: ${(tasks[0] as { task: string }).task.slice(0, 120)}`
        : `hand off ${tasks.length} tasks to ${who}`,
      detail: tasks.map((t, i) => `${i + 1}. [${t.agent}] ${t.task}`).join('\n'),
      reason: `${who} runs as its own process ${where} with its own permissions — uh cannot gate what it does once it starts`,
    }
    const requested = this.ev('approval/requested', { ...req }, 'agent')
    const decision = await this.approvalGate().request(req)
    this.ev('approval/resolved', { kind: 'agent', risk: 'write', decision }, 'user', requested?.id ?? null)
    if (decision === 'deny') {
      return 'E_APPROVAL_DENIED: the user refused to hand this off to an external agent. ' +
        'Do not retry with different wording and do not try to do it through another command — ' +
        'say what you could not do and why it needed another agent.'
    }
    return null
  }

  /**
   * 跑一个 worker，并把它的过程写成事件。call_agent 与 dispatch_agents 共用。
   *
   * 归属判据是**前后快照**（或 worktree 的 git status），不是 worker 自己的说法——
   * 它说“我改好了”不算数，盘上真的变了才算。
   */
  /**
   * cwd 写成 "."、"./" 或工作区绝对路径，意思都是“就在仓库里干活”，
   * 不该因此把隔离关掉——模型十次有九次会顺手写个 "."。
   * 只有真的指到子目录（那种情况 worktree 里看不到外面）才按“原地跑”处理。
   */
  private isWorkspaceRoot(rel: string): boolean {
    const t = rel.trim()
    if (!t || t === '.' || t === './') return true
    try { return nodePath.resolve(this.workspace) === nodePath.resolve(this.safeJoin(t)) } catch { return false }
  }

  private async executeWorkerTask(req: {
    agent: string
    task: string
    dir: string
    label: string
    tag: string
    worktree: { path: string; branch: string } | null
    model?: string
    timeoutMs?: number
    /** 接着这个 worker 上一轮的会话说（同一个分支/目录的最近一次） */
    resume?: boolean
    /** 最多跑几轮：第 2 轮起只有在“测试没过”时才发生，且是续话不是重开 */
    maxRounds?: number
  }): Promise<WorkerTaskOutcome> {
    const startedAt = Date.now()
    const spawned = this.ev('agent/spawned', {
      agent: req.tag, task: req.task.slice(0, 200), level: 1, worker: req.agent,
      ...(req.worktree ? { branch: req.worktree.branch } : {}),
    }, 'agent')

    // 快照必须在**第一轮之前**拍：每轮之后比它，才是“这次派活”的净改动
    const inWorkspace = !req.worktree
    const before = inWorkspace ? snapshotDir(req.dir) : null

    const maxRounds = Math.max(1, Math.min(3, req.maxRounds ?? 1))
    let resumeId = req.resume ? this.lastWorkerSession(req.agent, req) : undefined
    let task = req.task
    let round = 1
    let workerMs = 0
    let changed: Array<{ path: string; change: string }> = []
    let diff: { files: number; insertions: number; deletions: number; entries: string[] } | undefined
    let verify: VerifyResult | undefined
    let last: WorkerResult | undefined
    const toolsUsed: string[] = []

    // 基线：树是干净的 base commit，这时候跑出来的红，是仓库本来就有的。
    // 不拍这一张，并行派活时每个树都会“测试没过”（它只修了一半），
    // 合并闸门就永远关着——闸门一直关等于没有闸门。
    let baseline: VerifyResult | undefined
    const verifyOnNow = (this.opts.verify ?? (process.env.UH_VERIFY === 'off' ? 'off' : 'auto')) !== 'off'
    if (verifyOnNow && req.worktree) {
      const cmd = detectTestCommand(req.dir)
      if (cmd) {
        const b = await runTests(req.dir, cmd, { timeoutMs: 300_000, signal: this.abortCtl.signal })
        baseline = b
        this.ev('verification/baseline', {
          command: b.command ?? cmd.display,
          ok: b.ok === true,
          exit_code: b.exitCode ?? null,
          duration_ms: b.durationMs ?? 0,
          worker: req.tag,
          branch: req.worktree.branch,
        }, 'environment', spawned?.id ?? null)
      }
    }

    while (true) {
      const roundStarted = Date.now()
      const res = await runWorker(req.agent, {
        task,
        cwd: req.dir,
        signal: this.abortCtl.signal,
        ...(req.model ? { model: req.model } : {}),
        ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
        ...(resumeId ? { resumeSessionId: resumeId } : {}),
        // 有独立树就只许在树里写：这是“各一棵树互不覆盖”从约定变成强制的唯一办法
        ...(req.worktree ? { sandboxDir: req.worktree.path } : {}),
        onEvent: (e) => {
          if (e.type === 'tool_use' && e.tool && !toolsUsed.includes(e.tool)) toolsUsed.push(e.tool)
        },
      })
      workerMs += Date.now() - roundStarted
      last = res

      if (req.worktree) {
        diff = await worktreeDiff(req.worktree)
        changed = diff.entries.map((e) => ({ path: e.slice(3).trim(), change: e.slice(0, 2).trim() }))
      } else if (before) {
        const after = snapshotDir(req.dir)
        const d = diffSnapshots(before, after)
        const relDir = nodePath.relative(this.workspace, req.dir).replace(/\\/g, '/') || '.'
        // 快照是相对 dir 的；账本要的是相对工作区。不换算的话，子目录里改的文件
        // 会被记成工作区根目录下的同名文件——产物清单里就是一条不存在的路径
        const toWorkspaceRel = (p: string): string => {
          const joined = nodePath.posix.join(relDir === '.' ? '' : relDir, p.replace(/\\/g, '/'))
          return joined.replace(/^\.\//, '')
        }
        changed = [
          ...d.added.map((p) => ({ path: toWorkspaceRel(p), change: 'added' })),
          ...d.modified.map((p) => ({ path: toWorkspaceRel(p), change: 'modified' })),
          ...d.removed.map((p) => ({ path: toWorkspaceRel(p), change: 'removed' })),
        ]
        // 认领：这些是“这次派活”造成的改动
        for (const t of changed) if (t.change !== 'removed') this.writtenThisRun.add(t.path)
      }

      this.ev('agent/finished', {
        agent: req.tag,
        // 哪个 CLI 干的：界面靠 agent 前缀认，日志读的人靠这个字段认
        worker: req.agent,
        steps: res.turns ?? 0,
        tokens: res.usage?.total ?? 0,
        duration_ms: Date.now() - roundStarted,
        stopped_by: res.ok ? 'model' : 'error',
        ...(res.sessionId ? { session_id: res.sessionId } : {}),
        /** 第几轮（1 起）：续修会再记一条，界面上看得出这是同一个 worker 的第二趟 */
        round,
        ...(res.sandbox ? { sandbox: res.sandbox } : {}),
        ...(resumeId ? { resumed: true } : {}),
        ...(!req.worktree ? { cwd: req.dir } : {}),
        changed: changed.length,
        ...(req.worktree ? { branch: req.worktree.branch } : {}),
        ...(res.error ? { error: res.error.slice(0, 200) } : {}),
      }, 'agent', spawned?.id ?? null)

      // 它说改完了。现在轮到证据：改过文件就替用户跑一遍这个仓库自己的测试。
      // 认不出命令 / 用户关了，就不跑——绝不编一个命令去跑别人的代码。
      // 顺序上是「完成 → 测试」：反过来读起来像“测试过了，然后才完成”。
      verify = undefined
      const verifyOn = verifyOnNow
      if (verifyOn && changed.length > 0) {
        const cmd = detectTestCommand(req.dir)
        if (cmd) {
          const v = await runTests(req.dir, cmd, { timeoutMs: 300_000, signal: this.abortCtl.signal })
          // 基线就红、现在也红：这条红不是这次派活造成的。标记而不是抹掉——
          // 报告里照样写“测试没过”，但合并闸门不该因此永远关着
          if (baseline?.ran && baseline.ok !== true && v.ok !== true) v.preExisting = true
          verify = v
          this.ev('verification/ran', {
            command: v.command ?? cmd.display,
            ok: v.ok === true,
            exit_code: v.exitCode ?? null,
            duration_ms: v.durationMs ?? 0,
            timed_out: v.timedOut === true,
            ...(v.preExisting ? { pre_existing: true } : {}),
            worker: req.tag,
            round,
            // 分支名：合并闸门要按分支查“这棵树验过没有”，
            // 只有 worker tag 的话，两棵树里哪棵过的分不清
            ...(req.worktree ? { branch: req.worktree.branch } : {}),
          }, 'environment', spawned?.id ?? null)
        }
      }

      // 红了就让它自己修：**续话**而不是重开。重开的 agent 不知道上一轮干了什么，
      // 只能把仓库再读一遍，然后常常换个地方改坏另一处。
      // 基线就红的不续修：它没法把别人的测试改绿，续了也是白烧钱
      const canRetry = round < maxRounds && verify?.ran === true && verify.ok !== true && !verify.preExisting &&
        res.ok && !!res.sessionId
      if (!canRetry) break

      resumeId = res.sessionId
      task = this.retryBrief(task, verify as VerifyResult, round + 1)
      this.ev('worker/retry', {
        worker: req.agent,
        tag: req.tag,
        round: round + 1,
        reason: 'tests',
        command: verify?.command ?? '',
        session_id: resumeId ?? null,
        ...(req.worktree ? { branch: req.worktree.branch } : {}),
      }, 'agent', spawned?.id ?? null)
      round++
    }

    return {
      agent: req.agent,
      ok: last?.ok ?? false,
      text: last?.text ?? '',
      durationMs: workerMs,
      changed,
      toolsUsed,
      worktree: req.worktree,
      rounds: round,
      ...(last?.sandbox ? { sandbox: last.sandbox } : {}),
      ...(diff ? { diff } : {}),
      ...(last?.error ? { error: last.error } : {}),
      ...(last?.sessionId ? { sessionId: last.sessionId } : {}),
      ...(last?.turns !== undefined ? { turns: last.turns } : {}),
      ...(last?.usage ? { usage: last.usage } : {}),
      ...(verify ? { verify } : {}),
    }
  }

  /**
   * 续修时的任务说明：把「上一轮为什么不算完」原样交给它。
   *
   * 只说“测试没过”它不知道该看哪儿；把命令、退出码和输出尾巴一起给，它才可能一次修对。
   */
  private retryBrief(original: string, v: VerifyResult, round: number): string {
    const tail = (v.output ?? '').slice(-3000)
    return [
      `这是第 ${round} 轮，同一个任务，接着上一轮继续改（你能看到自己上一轮做了什么）。`,
      '',
      `原任务：${original}`,
      '',
      `上一轮的结果：${v.command ?? 'tests'} 退出码 ${v.exitCode ?? '?'}，没通过。`,
      tail ? '输出（尾部）：' : '',
      tail,
      '',
      '只改必要的地方，不要再把已经能用的部分重写一遍。改完不要说“已经改好了”，让测试结果说话。',
    ].filter((l) => l !== '').join('\n')
  }

  /**
   * 这个 worker 在同一个分支/目录上最近一次的会话 id。
   *
   * 从事件里读而不是只在内存里记：run 结束后用户再派一次活，也该能“接着上次说”。
   */
  private lastWorkerSession(agent: string, req: { worktree: { path: string; branch: string } | null; dir: string }): string | undefined {
    if (!this.session) return undefined
    const evs = this.store.read(this.session.id)
    for (let i = evs.length - 1; i >= 0; i--) {
      const e = evs[i]
      if (!e || e.kind !== 'agent/finished') continue
      const p = e.payload as Record<string, unknown>
      if (p.worker !== agent) continue
      if (req.worktree ? p.branch !== req.worktree.branch : p.cwd !== req.dir) continue
      if (typeof p.session_id === 'string' && p.session_id) return p.session_id
    }
    return undefined
  }

  /** 单个 worker 的结果怎么念给模型听：结论、它用了什么、改了哪些文件、测试过没过 */
  private renderWorkerOutcome(r: WorkerTaskOutcome): string {
    const secs = (r.durationMs / 1000).toFixed(1)
    const tokens = r.usage?.total ?? 0
    const roundsNote = r.rounds && r.rounds > 1 ? ` · ${r.rounds} rounds (retried after failing tests)` : ''
    const sandboxNote = r.sandbox && r.sandbox !== 'none' ? ` · sandboxed (${r.sandbox})` : ''
    const summary = r.ok
      ? `[${r.agent} ok · ${secs}s${roundsNote}${sandboxNote}${r.turns ? ` · ${r.turns} turns` : ''}${tokens ? ` · ${tokens} tokens` : ''}` +
        `${r.toolsUsed.length ? ` · tools: ${r.toolsUsed.slice(0, 8).join(', ')}` : ''}]`
      : `[${r.agent} failed · ${secs}s${roundsNote}] ${r.error ?? 'unknown error'}`
    const changedBlock = r.changed.length
      ? `\n\nchanged ${r.changed.length} file(s):\n` +
        r.changed.slice(0, 40).map((t) => `  ${t.change}: ${t.path}`).join('\n')
      : '\n\n(no files changed)'

    // 测试结论放在最后：模型读到一段自述之后，最后看到的是「真的过了没有」。
    // 失败时带上输出的尾巴，否则它只会回一句“我再改改”，看不见第一处报错。
    let verifyBlock = ''
    if (r.verify?.ran) {
      const line = describeVerify(r.verify) + (r.verify.preExisting ? '（基线就是红的，没有被这次派活弄得更红）' : '')
      const tail = r.verify.ok ? '' : (r.verify.output ? `\n${r.verify.output.slice(-2500)}` : '')
      verifyBlock = `\n\n${line}${tail}`
      if (!r.verify.ok) {
        verifyBlock += '\n\n这不算完成：代码在盘上，但测试没过。要么修，要么把它改回原样，别对用户说已经改好了。'
      }
    }
    return `${summary}\n${r.text ? r.text.slice(0, 20000) : '(no text)'}${changedBlock}${verifyBlock}`
  }

  /**
   * native backend：把自己的 loop 包成一个 backend 对象。
   *
   * 包一层而不是“if (id === 'native') 走另一条路”，是因为两条路一定会分叉：
   * 分叉之后外部 backend 就悄悄少了检查点和产物归属，而那恰恰是我们的卖点。
   */
  private nativeBackend(): AgentBackend {
    return {
      id: 'native',
      role: 'driver',
      caps: () => NATIVE_CAPS,
      run: async (req) => this.runNativeLoop(req.spec as unknown as RunTaskOptions),
    }
  }

  /**
   * 外部 backend 能摸到的全部东西。
   *
   * 刻意很小：给它的是受约束的执行面，不是 Harness 实例。否则每个 backend 都会
   * 慢慢长出对私有状态的依赖，下一次改内核就得同时改三个第三方适配器。
   */
  private backendBridge(backend: AgentBackend): BackendBridge {
    return {
      id: backend.id,
      workspace: this.workspace,
      caps: this.backendCaps,
      signal: this.abortCtl.signal,
      ev: (kind, payload) => {
        if (!(SESSION_KINDS as readonly string[]).includes(kind)) {
          // 未登记的 kind 写进日志，一个 "我全支持" 的 backend 就能往证据链里
          // 塞任意形状的事件，回放和断言都会跟着一起坏
          this.log('warn', `backend ${backend.id} emitted unregistered event "${kind}" — dropped`)
          return
        }
        this.ev(kind as SessionKind, payload, 'agent')
      },
      log: (m) => this.log('info', `[${backend.id}] ${m}`),
      exec: async (argv, opts) => {
        const r = await this.exec({
          argv: [argv[0] ?? '', ...argv.slice(1)] as [string, ...string[]],
          ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
          signal: this.abortCtl.signal,
          source: 'model',
        })
        return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, isolation: r.isolation }
      },
      readFile: (rel) => {
        try {
          return fsSync.readFileSync(this.safeJoin(rel), 'utf8')
        } catch {
          return null
        }
      },
      writeFile: (rel, content) => {
        this.refuseIfReadOnly(rel)
        const abs = this.safeJoin(rel)
        const before = readMaybe(abs)
        fsSync.mkdirSync(nodePath.dirname(abs), { recursive: true })
        fsSync.writeFileSync(abs, content)
        this.recordEdit(rel, before, Buffer.from(content, 'utf8'))
      },
      // 一次取一条：一条插话只该被应用一次。全取走再丢给 backend，
      // 它中途崩了这些话就永远没人看见
      steer: () => this.steerQueue.shift()?.text ?? null,
      // 日预算还在就用日预算的余量；没设日预算就是「这一轮还剩多少」
      budgetLeft: () => {
        const b = this.budget()
        const perDay = b.perDay ?? 0
        const perRun = b.perRun ?? 0
        if (perDay > 0) return Math.max(0, perDay - this.todayUsage())
        return perRun > 0 ? perRun : 0
      },
    }
  }

  /** 沙箱内需要只读放行的目录：静态工具链 + 本次实际执行的程序所在树 */
  private sandboxRoots(argv: string[], workdir: string): string[] {
    const progs = [String(argv[0] ?? ''), ...shellInnerPrograms(argv)]
    const out: string[] = []
    for (const p of progs) {
      if (!p) continue
      out.push(...executableRoots(p, workdir))
    }
    return [...new Set(out)]
  }

  /** 把相对路径限制在工作区内（挡住 ../ 逃逸） */
  private safeJoin(rel: string): string {
    const abs = nodePath.resolve(this.workspace, rel)
    if (!abs.startsWith(nodePath.resolve(this.workspace))) {
      throw new Error(`E_PATH_ESCAPE: ${rel}`)
    }
    return abs
  }

  /**
   * 技能目录内的一次读取。
   *
   * 技能是装在 ~/.uh/skills/<name>/ 的，而工作区通常不是那里，所以普通
   * read_file 走到 safeJoin 就被 E_PATH_ESCAPE 拒了——上层再把它变成一句
   * 「no such file in workspace」。用户看到的是文件明明存在却被说没有。
   * 这里只放行「在某个技能根目录里面」的绝对路径，别的一概不动。
   */
  /**
   * read_file / 模型的路径解析：先工作区，再技能目录。
   * 公开是为了能被直接验证——路径判据出错时，症状是「文件明明存在却说没有」，
   * 这种 bug 只有单点测试才抓得住。
   */
  readSliceAnywhereFull(rel: string, offset: number, limit: number): ReadResult | null {
    let file: string
    try {
      file = this.safeJoin(rel)
    } catch {
      const inSkill = this.readInSkillDir(rel)
      if (!inSkill) return null
      file = inSkill
    }
    try {
      const buf = fsSync.readFileSync(file)
      if (looksBinary(buf)) return null
      return sliceLines(buf.toString('utf8'), offset, limit)
    } catch { return null }
  }

  readSliceAnywhere(rel: string, offset: number, limit: number): string | null {
    return this.readSliceAnywhereFull(rel, offset, limit)?.text ?? null
  }

  private readInSkillDir(rel: string): string | null {
    if (!nodePath.isAbsolute(rel)) return null
    const abs = nodePath.resolve(rel)
    const roots = skillRoots(this.workspace).map((r) => nodePath.resolve(r.dir))
    for (const root of roots) {
      if (abs === root || !abs.startsWith(root + nodePath.sep)) continue
      try {
        if (!fsSync.statSync(abs).isFile()) return null
        return abs
      } catch { return null }
    }
    return null
  }

  /**
   * 远端执行。
   *
   * 三条硬约束：
   *  1. **不经过本地沙箱**（SSH 要读私钥，而沙箱故意禁读 ~/.ssh）——所以隔离如实记 'none'
   *     并加 scope:'remote'，绝不冒充成 landlock。
   *  2. **默认只读**：写操作要这次运行显式授权，destructive 永远先拦。
   *  3. **每一次都留痕**，包括被拒绝的那次。
   */
  private async remoteExec(args: Record<string, unknown>): Promise<{ content: string }> {
    const hostName = String(args.host ?? '')
    const command = String(args.command ?? '')
    const hosts = loadHosts().hosts
    const host = hosts[hostName]

    if (!host) {
      throw new Error(`unknown host "${hostName}". Configured: ${Object.keys(hosts).join(', ') || '(none)'} — add one with \`uh host add\``)
    }
    if (!command.trim()) throw new Error('remote_exec: empty command')

    const risk = classify(command)
    const callEv = this.ev('tool/call', {
      tool: 'remote_exec', host: hostName, command, risk, scope: 'remote',
    }, 'agent')

    const allowed =
      risk === 'read' ||
      (risk === 'write' && this.opts.allowRemoteWrite === true) ||
      (risk === 'destructive' && this.opts.allowRemoteDestructive === true)

    if (!allowed) {
      const reason = risk === 'destructive'
        ? 'E_REMOTE_DESTRUCTIVE: refused (needs --allow-remote-destructive)'
        : 'E_REMOTE_WRITE: refused (needs --allow-remote-write)'
      this.ev('tool/result', {
        tool: 'remote_exec', host: hostName, status: 'error', refused: true,
        reason, risk, isolation: 'none', external: true, scope: 'remote',
      }, 'environment', callEv?.id ?? null)
      throw new Error(`${reason} — ran on ${hostName}: ${command.slice(0, 120)}`)
    }

    const started = Date.now()
    const r = await runRemote({ host, command, timeoutMs: this.opts.remoteTimeoutMs ?? 60_000 })
    const digest = createHash('sha256').update(r.stdout + r.stderr).digest('hex').slice(0, 16)

    this.ev('tool/result', {
      tool: 'remote_exec', host: hostName, status: r.exitCode === 0 ? 'ok' : 'error',
      exit_code: r.exitCode, stdout_digest: digest, risk,
      duration_ms: Date.now() - started, timed_out: r.timedOut,
      isolation: 'none', external: true, scope: 'remote',
    }, 'environment', callEv?.id ?? null)

    if (r.timedOut) throw new Error(`E_REMOTE_TIMEOUT: ${hostName} did not finish within ${this.opts.remoteTimeoutMs ?? 60_000}ms`)
    return { content: `${r.stdout}${r.stderr ? (r.stdout ? '\n' : '') + r.stderr : ''}` }
  }

  /** 调用已注册的工具（含 MCP 桥接工具） */
  async callTool(name: string, args: Record<string, unknown>): Promise<{ content: string }> {
    if (name === 'remote_exec') return await this.remoteExec(args)
    // 内置的派活工具：不进 registry（registry 是插件的地盘），但必须能被模型调到。
    // 漏掉这一行时症状是「模型调了、没报错、也没干活」——最贵的一种静默失败
    if (name === 'call_agent') return await this.callAgentTool(args)
    if (name === 'dispatch_agents') return await this.dispatchAgentsTool(args)

    const isMcp = this.mcp.has(name)
    const tool = this.toolRegistry.get(name)
    if (!tool && !isMcp) throw new Error(`tool not found: ${name}`)

    // MCP 调用发生在守护进程之外，隔离强度报 'none' —— 不能继承本地沙箱的假象
    const isolation = isMcp ? 'none' : this.isolation.enforced

    const callEv = this.ev('tool/call', {
      tool: name,
      args,
      ...(isMcp ? { external: true, transport: 'mcp' } : {}),
    }, 'agent')
    const started = Date.now()
    try {
      const res = isMcp ? await this.mcp.call(name, args) : await tool!.handler(args)
      const digest = createHash('sha256').update(res.content).digest('hex').slice(0, 16)
      this.ev('tool/result', {
        tool: name,
        status: 'ok',
        duration_ms: Date.now() - started,
        output_digest: digest,
        isolation,
        ...(isMcp ? { external: true } : {}),
      }, 'environment', callEv?.id ?? null)

      return res
    } catch (err) {
      this.ev('tool/result', {
        tool: name,
        status: 'error',
        duration_ms: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
        isolation,
        ...(isMcp ? { external: true } : {}),
      }, 'environment', callEv?.id ?? null)
      throw err
    }
  }

  /**
   * 这次写盘会不会和「本会话里还没合并的 worker 分支」撞车？
   *
   * 只读不写：扫事件拿到分支 → 找树 → `git status` 看它改了哪些文件。
   * 有交集就返回，让调用方把话带给模型——**不能沉默**，沉默的结果是同一个 bug 两份修法。
   */
  /** 主工作区里未提交的文件（相对路径，`.uh/` 之外）。树从 HEAD 建，这些改动它看不到。 */
  private dirtyBaseFiles(): string[] {
    try {
      const raw = execFileSync('git', ['-C', this.workspace, 'status', '--porcelain'], { encoding: 'utf8' }) as string
      return raw
        .split('\n')
        .map((l) => l.replace(/^..\s+/, '').trim())
        .filter((f) => f && !f.startsWith('.uh/'))
    } catch { return [] }
  }

  private writeClashesWithPendingBranch(name: string, args: Record<string, unknown>): { files: string[]; branches: string[] } | null {
    const targets = writtenPaths(name, args)
    if (targets.length === 0) return null

    const pending = this.pendingWorkerBranches()
    if (pending.length === 0) return null

    const rels = targets
      .map((t) => {
        try {
          const abs = nodePath.isAbsolute(t) ? t : nodePath.join(this.workspace, t)
          return nodePath.relative(this.workspace, abs).split(nodePath.sep).join('/')
        } catch { return '' }
      })
      .filter((r) => r && !r.startsWith('..'))
    if (rels.length === 0) return null

    const files: string[] = []
    const branches = new Set<string>()
    for (const rel of rels) {
      const hit = pending.filter((b) => b.files.includes(rel))
      if (hit.length === 0) continue
      files.push(rel)
      for (const b of hit) branches.add(b.branch)
    }
    return files.length ? { files, branches: [...branches] } : null
  }

  /** 本会话里派出去、还没合也没丢的分支，以及它们在树里改了哪些文件 */
  private pendingWorkerBranches(): Array<{ branch: string; path: string; files: string[] }> {
    if (!this.session) return []
    let events: Array<{ kind: string; payload: Record<string, unknown> }> = []
    try { events = this.store.read(this.session.id) as typeof events } catch { return [] }

    const gone = new Set<string>()
    for (const e of events) {
      const b = String(e.payload.branch ?? '')
      if (!b) continue
      if (e.kind === 'worker/merged' || e.kind === 'worker/discarded') gone.add(b)
    }
    const branches = new Set<string>()
    for (const e of events) {
      if (e.kind !== 'agent/finished') continue
      const b = String(e.payload.branch ?? '')
      if (b && !gone.has(b)) branches.add(b)
    }
    if (branches.size === 0) return []

    // 树在哪：`git worktree list --porcelain` 是唯一可信来源，别自己拼路径
    const out = execFileSync('git', ['-C', this.workspace, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
    const map = new Map<string, string>()
    let cur = ''
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) cur = line.slice('worktree '.length).trim()
      else if (line.startsWith('branch ')) {
        const b = line.slice('branch '.length).replace('refs/heads/', '').trim()
        if (b) map.set(b, cur)
      }
    }

    const res: Array<{ branch: string; path: string; files: string[] }> = []
    for (const b of branches) {
      const path = map.get(b)
      if (!path) continue
      try {
        const st = execFileSync('git', ['-C', path, 'status', '--porcelain'], { encoding: 'utf8' }) as string
        const files = st.split('\n').map((l) => l.slice(3).trim()).filter(Boolean)
        res.push({ branch: b, path, files })
      } catch { /* 树没了：当作没有 */ }
    }
    return res
  }

  /** 逆序释放所有注册（D3：可逆注册） */
  dispose(reason = 'disposed'): void {
    if (this.session) {
      try { this.store.end(this.session.id, reason) } catch { /* already closed */ }
      this.session = null
    }
    void this.mcp.close()
    for (const d of [...this.disposers].reverse()) {
      try { d() } catch { /* keep disposing */ }
    }
    this.disposers.length = 0
  }
}
