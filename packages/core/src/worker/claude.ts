/**
 * 把一次任务交给本机上的另一个 agent（Claude Code）去干。
 *
 * 为什么是这个形状：
 *  - **用用户自己的登录态**。uh 不代持订阅凭据、不代理 token，也不把 key 写进日志。
 *    这不是偷懒，是商业上唯一能活的做法：转售别人订阅的产品一定被封。
 *  - **拿结构化事件**（`--output-format stream-json`），所以能看见它调了哪个工具、
 *    改了什么，而不是只拿到最后一句话。抓不到结构就只能“托管”，不能“指挥”。
 *  - **不假装能替它批审批**。claude 的工具是它自己跑的，我们的审批门拦不住；
 *    这一点由 backend/worker 的能力声明如实写出去（approvals: 'external'）。
 *
 * 这里只做协议翻译和生命周期，不做“更聪明的编排”——那是 native loop 的事。
 */
import { spawn } from 'node:child_process'

export interface WorkerEvent {
  type: 'init' | 'text' | 'tool_use' | 'tool_result' | 'result'
  /** 文本增量（type=text） */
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
  /** 失败原因（已翻成人话）；ok=true 时没有 */
  error?: string
  stderrTail?: string
}

export interface WorkerRunOptions {
  task: string
  cwd: string
  model?: string
  timeoutMs?: number
  signal?: AbortSignal
  onEvent?: (e: WorkerEvent) => void
}

/** 进程内探针缓存：每次 run 都 fork 一次 `claude --version` 太贵 */
const probeCache = new Map<string, { available: boolean; version?: string; why?: string }>()

/** 测试用：换了 PATH 之后必须能重新探 */
export function resetWorkerProbeCache(): void {
  probeCache.clear()
}

function claudeBin(): string {
  return process.env.UH_CLAUDE_BIN || 'claude'
}

function runProbe(argv: string[], timeoutMs = 5000): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let p
    try {
      p = spawn(argv[0] as string, argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ code: -1, out: '', err: e instanceof Error ? e.message : String(e) })
      return
    }
    const timer = setTimeout(() => { try { p.kill('SIGKILL') } catch { /* gone */ } }, timeoutMs)
    p.stdout?.on('data', (d) => (out += String(d)))
    p.stderr?.on('data', (d) => (err += String(d)))
    p.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: (err + String(e)).slice(0, 2000) }) })
    p.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out, err }) })
  })
}

/**
 * 探一下 claude 在不在。
 *
 * 缓存键带上 PATH：测试/用户换了 PATH 之后必须重新探，否则“明明装了却说没有”，
 * 而这类 bug 只在换了环境的机器上出现，最难查。
 */
export async function probeClaude(): Promise<{ available: boolean; version?: string; why?: string }> {
  const key = `${claudeBin()}|${process.env.PATH ?? ''}`
  const hit = probeCache.get(key)
  if (hit) return hit

  const r = await runProbe([claudeBin(), '--version'])
  const version = r.code === 0 ? (r.out.trim().split('\n')[0] ?? '').slice(0, 80) : undefined
  const res = r.code === 0
    ? { available: true, ...(version ? { version } : {}) }
    : { available: false, why: (r.err || r.out || `exit=${r.code}`).trim().slice(0, 200) }
  probeCache.set(key, res)
  return res
}

/**
 * claude 的 stream-json 事件 → 我们的事件。形状取自真实输出（claude 2.1.x）。
 * 一条 assistant 消息可能同时有文字和工具调用，所以返回数组——只返回第一个块
 * 会让“它调了哪个工具”在中途消失，最后只剩一段看不见过程的文字。
 */
function translate(line: string): WorkerEvent[] {
  let e: Record<string, unknown>
  try {
    e = JSON.parse(line) as Record<string, unknown>
  } catch {
    return [] // 非 JSON 行（调试输出）直接忽略，别让它变成“解析失败”把整轮打断
  }

  const type = String(e.type ?? '')
  if (type === 'system' && String(e.subtype ?? '') === 'init') return [{ type: 'init' }]
  if (type === 'assistant') {
    const msg = (e.message ?? {}) as Record<string, unknown>
    const blocks = Array.isArray(msg.content) ? msg.content as Array<Record<string, unknown>> : []
    const out: WorkerEvent[] = []
    for (const b of blocks) {
      if (b.type === 'text' && typeof b.text === 'string' && b.text) out.push({ type: 'text', text: b.text })
      if (b.type === 'tool_use') {
        out.push({
          type: 'tool_use',
          tool: String(b.name ?? '?'),
          summary: JSON.stringify(b.input ?? {}).slice(0, 200),
        })
      }
    }
    return out
  }
  if (type === 'user') {
    const msg = (e.message ?? {}) as Record<string, unknown>
    const blocks = Array.isArray(msg.content) ? msg.content as Array<Record<string, unknown>> : []
    const tr = blocks.find((b) => b.type === 'tool_result')
    if (tr) {
      const raw = typeof tr.content === 'string' ? tr.content : JSON.stringify(tr.content ?? '')
      return [{ type: 'tool_result', summary: raw.slice(0, 200), ok: tr.is_error !== true }]
    }
    return []
  }
  if (type === 'result') return [{ type: 'result', ok: e.is_error !== true }]
  return []
}

/**
 * 跑一次 claude。**不抛异常**：worker 失败是一种结果，不是宿主崩溃。
 *
 * 把所有失败都带上人话原因（没登录、超时、退出码、没有输出），因为这个函数
 * 的返回值会直接进模型上下文——模型看到 “exit=1” 只会瞎猜，看到
 * “claude 没登录” 才会停下来告诉用户去 /login。
 */
export async function runClaudeWorker(o: WorkerRunOptions): Promise<WorkerResult> {
  const started = Date.now()
  const argv = [
    claudeBin(), '-p', o.task,
    '--output-format', 'stream-json',
    // print 模式下 stream-json 需要 verbose，否则不给流式事件
    '--verbose',
    // 让它自己改文件：它跑在用户的目录里，边界由“交给哪个目录”决定，
    // 而不是靠它每次都弹一个没人能点的确认
    '--permission-mode', 'acceptEdits',
    ...(o.model ? ['--model', o.model] : []),
  ]

  return await new Promise<WorkerResult>((resolve) => {
    const child = spawn(argv[0] as string, argv.slice(1), {
      cwd: o.cwd,
      stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: '1' },
    })

    let buf = ''
    let text = ''
    let stderr = ''
    let sessionId: string | undefined
    let model: string | undefined
    let turns: number | undefined
    let usage: WorkerResult['usage']
    let costUsd: number | undefined
    let resultText: string | undefined
    let isError = false
    let settled = false

    const finish = (r: WorkerResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      finish({
        ok: false,
        text: text.trim(),
        durationMs: Date.now() - started,
        error: `E_WORKER_TIMEOUT: ${Math.round((o.timeoutMs ?? 0) / 1000)}s 内没有结束，已杀掉。把任务拆小一点再派。`,
        stderrTail: stderr.slice(-2000),
      })
    }, o.timeoutMs ?? 15 * 60_000)

    const onAbort = (): void => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      finish({
        ok: false,
        text: text.trim(),
        durationMs: Date.now() - started,
        error: 'E_WORKER_INTERRUPTED: 用户中断了这次运行。',
        stderrTail: stderr.slice(-2000),
      })
    }
    o.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (d) => {
      buf += String(d)
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
        if (!line.trim()) continue

        // 原始行里带着 session_id / usage / 工具参数——只有这里能拿到，
        // 后处理时再解析一遍等于把格式知识写两份
        try {
          const raw = JSON.parse(line) as Record<string, unknown>
          if (raw.type === 'system' && raw.session_id) sessionId = String(raw.session_id)
          if (raw.type === 'system' && raw.model) model = String(raw.model)
          if (raw.type === 'result') {
            if (typeof raw.result === 'string') resultText = raw.result
            if (raw.is_error === true) isError = true
            if (typeof raw.num_turns === 'number') turns = raw.num_turns
            if (typeof raw.total_cost_usd === 'number') costUsd = raw.total_cost_usd
            const u = (raw.usage ?? {}) as Record<string, number>
            if (u && typeof u.input_tokens === 'number') {
              const input = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
              const output = u.output_tokens ?? 0
              usage = { input, output, total: input + output }
            }
          }
        } catch { /* 非 JSON 行：交给 translate 忽略 */ }

        for (const ev of translate(line)) {
          // 正文增量：result 里那句是权威全文，中途的 text 只用来让界面有东西看
          if (ev.type === 'text' && ev.text) text += ev.text
          o.onEvent?.(ev)
        }
      }
    })

    child.stderr?.on('data', (d) => {
      // 只留尾部：claude 的 stderr 可能有整段调试输出，进上下文会淹掉真正的原因
      stderr = (stderr + String(d)).slice(-8000)
    })

    child.on('error', (e) => {
      finish({
        ok: false,
        text: text.trim(),
        durationMs: Date.now() - started,
        error: `E_WORKER_SPAWN: 起不来 ${argv[0]}：${e.message}`,
      })
    })

    child.on('close', (code) => {
      o.signal?.removeEventListener('abort', onAbort)
      const finalText = (resultText ?? text).trim()
      const tail = stderr.slice(-2000)

      // 没登录是最常见的失败，而且它的退出码是 0、只有在 result 文本里才看得出来。
      // 不专门认这一句，用户看到的就是“worker 什么都没干”。
      if (/not logged in|please run \/login|invalid api key/i.test(finalText)) {
        finish({
          ok: false, text: finalText, durationMs: Date.now() - started,
          error: 'E_WORKER_AUTH: 这台机器上的 claude 没登录（或 API key 无效）。' +
            '在终端里跑一次 `claude` 完成 /login 再试；uh 不会代持你的订阅凭据。',
          ...(sessionId ? { sessionId } : {}),
          ...(tail ? { stderrTail: tail } : {}),
        })
        return
      }

      if (code !== 0 || isError) {
        finish({
          ok: false, text: finalText, durationMs: Date.now() - started,
          error: `E_WORKER_FAILED: claude 退出码 ${code ?? '?'}${isError ? '（is_error）' : ''}。` +
            (finalText ? ` 它最后说的是：${finalText.slice(0, 300)}` : '') ,
          ...(sessionId ? { sessionId } : {}),
          ...(tail ? { stderrTail: tail } : {}),
        })
        return
      }

      finish({
        ok: true,
        text: finalText,
        durationMs: Date.now() - started,
        ...(sessionId ? { sessionId } : {}),
        ...(model ? { model } : {}),
        ...(turns !== undefined ? { turns } : {}),
        ...(usage ? { usage } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
      })
    })
  })
}

/** 当前可用的 worker（探针结果），键是给模型看的名字 */
export async function availableWorkers(): Promise<Array<{ name: string; version?: string }>> {
  const out: Array<{ name: string; version?: string }> = []
  if (process.env.UH_WORKERS === 'none') return out
  const c = await probeClaude()
  if (c.available) out.push({ name: 'claude', ...(c.version ? { version: c.version } : {}) })
  return out
}

export async function runWorker(
  name: string,
  o: WorkerRunOptions,
): Promise<WorkerResult> {
  if (name === 'claude') return runClaudeWorker(o)
  return {
    ok: false,
    text: '',
    durationMs: 0,
    error: `E_WORKER_UNKNOWN: 不认识的 worker "${name}"（目前支持 claude）`,
  }
}
