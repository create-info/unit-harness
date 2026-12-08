/**
 * Backend：一次 run 的“谁来推进下一步”。
 *
 * 抽这一层的目的不是支持更多 agent，而是把 uh 从“agent”变成“宿主”：
 * 会话外壳（事件日志、审批门、检查点、产物归属、验证）只有一个实现，
 * 推进对话的那部分可以换人。native（自己的 loop）只是其中一个 backend，
 * 不许因为它存在就让外部 backend 少走任何一道闸。
 */

/** 谁在主导这次 run：driver 自己说话；worker 被我们的 native agent 当工具调用 */
export type BackendRole = 'driver' | 'worker'

/**
 * 能力声明。**这是给用户看的，不是给代码看的**——付费用户第一句话就是
 * “它管不管得住我的机器”，所以要能如实回答，不许润色。
 */
export interface BackendCaps {
  /** 是否流式输出正文（false = 只在结束时给一段文本） */
  streaming: boolean
  /**
   * 危险动作由谁点头：
   *  gate   = 走 uh 的审批门（能拦）
   *  remote = 由对面的界面/用户应答（ACP 那种）
   *  none   = 它自己决定，uh 拦不住 —— 界面必须写出来，不许显示成“已审批”
   */
  approvals: 'gate' | 'remote' | 'none'
  /** 能否拿回会话 id 续话（不能就得每轮重新交代上下文） */
  resume: boolean
  /** 工具由谁执行：native = 我们的工具表 + 沙箱；external = 它自己的 */
  toolSurface: 'native' | 'external'
  /** 事件是结构化的，还是只能抓屏幕（抓屏幕的不能“指挥”，只能“托管”） */
  structured: boolean
  subagents: 'native' | 'own' | 'none'
}

/** 一次 run 的输入。刻意和 RunTaskOptions 同形状，免得调用方翻译一遍 */
export interface BackendSpec {
  task: string
  displayTask?: string
  maxSteps?: number
  maxSeconds?: number
}

/** 交给 backend 的宿主能力。**只有这些**——它不该能摸到 Harness 私有成员 */
export interface BackendBridge {
  readonly id: string
  readonly workspace: string
  readonly caps: BackendCaps
  /** 记一条已登记事件；未登记的 kind 会被丢掉并告警，不许悄悄塞进日志 */
  ev(kind: string, payload: Record<string, unknown>): void
  log(msg: string): void
  /** 受沙箱与审批门约束的命令执行。外部 backend 想让我们跑命令时走这里 */
  exec(argv: string[], opts?: { timeoutMs?: number }): Promise<{
    exitCode: number
    stdout: string
    stderr: string
    isolation: string
  }>
  readFile(rel: string): string | null
  writeFile(rel: string, content: string): void
  /** 取走一条积压的插话（用户边跑边说的话） */
  steer(): string | null
  /** 剩余预算 token；0 = 不限 */
  budgetLeft(): number
  signal: AbortSignal
}

/** backend 必须返回的形状：就是 native 的 RunResult，别发明第二套 */
export interface BackendResult {
  text: string
  steps: number
  usage: { prompt: number; completion: number; total: number }
  stoppedBy: 'model' | 'max-steps' | 'timeout' | 'interrupted' | 'budget' | 'stuck'
  messages: unknown[]
  plan?: unknown[]
  compactions?: number
}

export interface BackendRunRequest {
  spec: BackendSpec
  harness: BackendBridge
}

export interface AgentBackend {
  readonly id: string
  readonly role: BackendRole
  caps(): BackendCaps
  run(req: BackendRunRequest): Promise<BackendResult>
}

export const NATIVE_CAPS: BackendCaps = {
  streaming: true,
  approvals: 'gate',
  resume: true,
  toolSurface: 'native',
  structured: true,
  subagents: 'native',
}
