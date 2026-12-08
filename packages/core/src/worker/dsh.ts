/**
 * 把一次任务交给本机上的 DeepSeek Harness 去干（`dsh --profile headless --json`）。
 *
 * 事件形状取自它自己的源码 `packages/bundle/headless/src/json-stream.ts`（核过，不靠记忆）：
 *
 *   session{sessionId,cwd}
 *   status{phase: turn_start|step_start|step_end|turn_end, turn, step?, usage?, reason?}
 *   thinking{text} / text{text}
 *   tool_call{callId, tool, input} / tool_result{callId, status, result, error?}
 *   final{sessionId, reason, text}        ← 最后一次，全文在这里
 *
 * 三条和别家不一样、必须专门处理的：
 *  1. **失败也退 0**。凭证缺失时它把原因塞进 `turn_end.reason` 和 `final.reason`
 *     （`kind:"error"`, `code:"MISSING_CREDENTIAL"`），进程照样正常退出。
 *     只看退出码会把“没 API key”记成“干完了但什么都没改”。
 *  2. **`--json` 是 NDJSON**，`final` 之前的 `text` 是**已提交**的片段，可以当流式进度用，
 *     但最终以 `final.text` 为准（分片拼接的顺序不保证）。
 *  3. **非交互**：`--approval-policy never` 显式给上，让它碰到边界就停并把原因带回来，
 *     而不是等一个没人能点的确认。
 */
import { spawn } from 'node:child_process'
import { probeCache } from './types.ts'
import { wrapWorker } from './sandbox.ts'
import type { WorkerEvent, WorkerResult, WorkerRunOptions } from './types.ts'

function dshBin(): string {
  return process.env.UH_DSH_BIN || 'dsh'
}

function runProbe(argv: string[], timeoutMs = 8000): Promise<{ code: number; out: string; err: string }> {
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

export async function probeDsh(): Promise<{ available: boolean; version?: string; why?: string }> {
  const key = `${dshBin()}|${process.env.PATH ?? ''}`
  const hit = probeCache.get(key)
  if (hit) return hit
  const r = await runProbe([dshBin(), '--version'])
  const version = r.code === 0 ? (r.out.trim().split('\n')[0] ?? '').slice(0, 80) : undefined
  const res = r.code === 0
    ? { available: true, ...(version ? { version } : {}) }
    : { available: false, why: (r.err || r.out || `exit=${r.code}`).trim().slice(0, 200) }
  probeCache.set(key, res)
  return res
}

/** 一条 NDJSON → 我们的 worker 事件 */
function translate(e: Record<string, unknown>): WorkerEvent[] {
  const type = String(e.type ?? '')

  if (type === 'thinking') {
    const t = String(e.text ?? '')
    return t ? [{ type: 'thinking', text: t }] : []
  }
  if (type === 'text') {
    const t = String(e.text ?? '')
    return t ? [{ type: 'text', text: t }] : []
  }
  if (type === 'tool_call') {
    const input = e.input
    const brief = typeof input === 'string' ? input : JSON.stringify(input ?? {})
    return [{
      type: 'tool_use',
      tool: String(e.tool ?? 'tool'),
      summary: brief.slice(0, 160),
    }]
  }
  if (type === 'tool_result') {
    const status = String(e.status ?? '')
    return [{
      type: 'tool_result',
      ok: status !== 'error',
      summary: String(e.error ?? e.result ?? '').slice(0, 160),
    }]
  }
  return []
}

/** `turn_end.reason` / `final.reason` 是不是一个错误，是的话把 message 和 code 拆出来 */
function reasonError(reason: unknown): { message: string; code?: string } | null {
  if (!reason || typeof reason !== 'object') return null
  const r = reason as Record<string, unknown>
  if (r.kind !== 'error') return null
  const err = (r.error ?? {}) as Record<string, unknown>
  return {
    message: String(err.message ?? 'run failed').slice(0, 300),
    ...(typeof err.code === 'string' ? { code: err.code } : {}),
  }
}

export function runDshWorker(o: WorkerRunOptions): Promise<WorkerResult> {
  const started = Date.now()
  return new Promise((resolve) => {
    const argv = [
      dshBin(), '--profile', 'headless', '--json',
      // 非交互：等审批等于等死
      '--approval-policy', 'never',
      // 和 codex 的 -s workspace-write 对齐：能改工作区，不越界
      '--permission-mode', 'workspace-write',
      // 续话：adopt 上一次的 Session（未知 id 它会报错，不会悄悄开新的）
      ...(o.resumeSessionId ? ['--session-id', o.resumeSessionId] : []),
      o.task,
    ]

    // 树以外只读：worker 再怎么按绝对路径写，内核也会拒绝
    const wrapped = wrapWorker(argv, { dir: o.sandboxDir ?? o.cwd })

    let child
    try {
      child = spawn(wrapped.argv[0] as string, wrapped.argv.slice(1), {
        cwd: o.cwd,
        stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, CI: '1', NO_COLOR: '1' },
      })
    } catch (e) {
      resolve({
        ok: false, text: '', durationMs: 0,
        error: `E_WORKER_FAILED: 起不来 dsh（${e instanceof Error ? e.message : String(e)}）`,
      })
      return
    }

    let buf = ''
    let stderr = ''
    let text = ''
    const parts: string[] = []
    let sessionId: string | undefined
    let usage: WorkerResult['usage']
    let steps = 0
    let failure: { message: string; code?: string } | null = null
    let settled = false

    const finish = (r: WorkerResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', onAbort)
      resolve(r)
    }

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
      const why = (failure?.message || stderr.trim().split('\n').slice(-2).join(' | ')).slice(0, 300)
      finish({
        ok: false, text: text || parts.join('\n'), durationMs: Date.now() - started,
        error: `E_WORKER_TIMEOUT: ${Math.round((o.timeoutMs ?? 0) / 1000)}s 内没结束，已杀掉。` +
          (why ? ` 它最后的输出：${why}` : '') + ' 把任务拆小一点再派。',
        ...(sessionId ? { sessionId } : {}),
      })
    }, o.timeoutMs ?? 15 * 60_000)

    const onAbort = (): void => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
      finish({
        ok: false, text: text || parts.join('\n'), durationMs: Date.now() - started,
        error: 'E_WORKER_INTERRUPTED: 用户中断了这次运行。',
        ...(sessionId ? { sessionId } : {}),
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
        let raw: Record<string, unknown>
        try {
          raw = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue // 不是事件（横幅/告警）
        }

        if (raw.type === 'session' && typeof raw.sessionId === 'string') sessionId = raw.sessionId
        if (raw.type === 'status') {
          const phase = String(raw.phase ?? '')
          if (phase === 'step_start') steps = Math.max(steps, Number(raw.step ?? 0))
          if (phase === 'step_end') {
            const u = (raw.usage ?? {}) as Record<string, number>
            if (typeof u.input === 'number' || typeof u.output === 'number') {
              const input = u.input ?? 0
              const output = u.output ?? 0
              const prev = usage ?? { input: 0, output: 0, total: 0 }
              const total = typeof u.total === 'number' ? u.total : input + output
              usage = { input: prev.input + input, output: prev.output + output, total: prev.total + total }
            }
          }
          if (phase === 'turn_end') {
            const err = reasonError(raw.reason)
            if (err) failure = err
          }
        }
        if (raw.type === 'final') {
          const err = reasonError(raw.reason)
          if (err) failure = err
          if (typeof raw.text === 'string' && raw.text.trim()) text = raw.text
          if (typeof raw.sessionId === 'string') sessionId = raw.sessionId

          const tail = stderr.trim().slice(-2000)
          if (failure) {
            const isAuth = failure.code === 'MISSING_CREDENTIAL' || /no api key|unauthorized|invalid.*key/i.test(failure.message)
            finish({
              ok: false,
              text: text || parts.join('\n'),
              durationMs: Date.now() - started,
              error: isAuth
                ? 'E_WORKER_AUTH: 这台机器上的 dsh 还没有 DeepSeek 的 API key。' +
                  '在启动它的环境里 export DEEPSEEK_API_KEY，或打开 dsh 的 Models 页存一次；uh 不会代持你的 key。'
                : `E_WORKER_FAILED: dsh 报告失败：${failure.message}`,
              ...(sessionId ? { sessionId } : {}),
              ...(tail ? { stderrTail: tail } : {}),
            })
            return
          }
          finish({
            ok: true,
            text: text || parts.join('\n'),
            durationMs: Date.now() - started,
            sandbox: wrapped.kind,
            ...(sessionId ? { sessionId } : {}),
            ...(steps ? { turns: steps } : {}),
            ...(usage ? { usage } : {}),
            ...(tail ? { stderrTail: tail } : {}),
          })
          return
        }

        for (const ev of translate(raw)) {
          if (ev.type === 'text' && ev.text) parts.push(ev.text)
          o.onEvent?.(ev)
        }
      }
    })

    child.stderr?.on('data', (d) => {
      stderr += String(d)
      if (stderr.length > 20_000) stderr = stderr.slice(-10_000)
    })

    child.on('error', (e) => {
      finish({
        ok: false, text: '', durationMs: Date.now() - started,
        error: `E_WORKER_FAILED: 起不来 dsh（${e.message}）。装一下：npm i -g @deepseek-ai/dsh@0.2.2-rc.5`,
      })
    })

    child.on('close', (code) => {
      // 有 final 时上面已经 resolve；走到这里说明它没给 final 就退了
      const why = (failure?.message || stderr.trim().split('\n').slice(-3).join(' | ') || '').slice(0, 400)
      finish({
        ok: false,
        text: text || parts.join('\n'),
        durationMs: Date.now() - started,
        error: `E_WORKER_FAILED: dsh 退出（code ${code ?? '?'}）但没有给出 final 结果` +
          (why ? `：${why}` : '。'),
        ...(sessionId ? { sessionId } : {}),
        ...(stderr ? { stderrTail: stderr.slice(-2000) } : {}),
      })
    })
  })
}
