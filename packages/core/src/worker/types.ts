/** worker 的公共形状：claude 与 codex 共用一套，界面和事件才不用记两套词汇 */

export interface WorkerEvent {
  /** thinking 只有 dsh 这类会单独发推理块的 CLI 才给；别家不发就是不发，不编 */
  type: 'init' | 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'result'
  /** 文本增量（type=text / thinking） */
  text?: string
  /** 工具名（tool_use / tool_result） */
  tool?: string
  /** 一句话摘要：工具参数或结果，截断到 200 字 */
  summary?: string
  ok?: boolean
}

export interface WorkerResult {
  ok: boolean
  text: string
  sessionId?: string
  model?: string
  turns?: number
  usage?: { input: number; output: number; total: number }
  costUsd?: number
  durationMs: number
  /** 实际施加的沙箱（'landlock-v6' / 'none'）：报告要写事实，不写意图 */
  sandbox?: string
  /** 失败原因（已翻成人话）；ok=true 时没有 */
  error?: string
  stderrTail?: string
}

export interface WorkerRunOptions {
  task: string
  cwd: string
  /**
   * 接着上一次的会话说。这是“同一个 agent 记住它为什么这么改”的唯一办法：
   * 重新起一个进程，它对自己上一轮做的事一无所知，只能把整个仓库再读一遍。
   */
  resumeSessionId?: string
  /**
   * 只许在这里面写（沙箱）。派活到独立树时就是那棵树——
   * 不传就等于没沙箱，报告里会如实写 none。
   */
  sandboxDir?: string
  model?: string
  timeoutMs?: number
  signal?: AbortSignal
  onEvent?: (e: WorkerEvent) => void
}

/** 探针缓存：键带上 PATH / bin 覆盖，换了环境必须重新探 */
export const probeCache = new Map<string, { available: boolean; version?: string; why?: string }>()

export function resetWorkerProbeCache(): void {
  probeCache.clear()
}
