/**
 * 把一次任务交给本机上的 Codex CLI 去干（`codex exec --json`）。
 *
 * 与 claude 适配器的区别，以及为什么这样处理：
 *  - codex 的事件是 `thread.started / turn.started / item.* / turn.completed`，
 *    形状取自它自己的 `codex-rs/exec/src/exec_events.rs`（已核对源码，不靠记忆）。
 *  - 它是**非交互**的：`codex exec` 收到审批请求会直接拒绝，所以这里显式传
 *    `approval_policy="never"`——与其让它卡在一个没人能点的确认上，不如让它
 *    碰到边界就停，把原因带回来。
 *  - 最终文本优先读 `-o/--output-last-message` 落的那份文件：它是 agent 的
 *    最后一条消息原文，不受 JSON 事件演进影响，比从事件流里猜稳。
 */
import { spawn } from 'node:child_process'
import { wrapWorker } from './sandbox.ts'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { probeCache } from './types.ts'
import type { WorkerEvent, WorkerResult, WorkerRunOptions } from './types.ts'

function codexBin(): string {
  return process.env.UH_CODEX_BIN || 'codex'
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

export async function probeCodex(): Promise<{ available: boolean; version?: string; why?: string }> {
  const key = `${codexBin()}|${process.env.PATH ?? ''}`
  const hit = probeCache.get(key)
  if (hit) return hit
  const r = await runProbe([codexBin(), '--version'])
  const version = r.code === 0 ? (r.out.trim().split('\n')[0] ?? '').slice(0, 80) : undefined
  const res = r.code === 0
    ? { available: true, ...(version ? { version } : {}) }
    : { available: false, why: (r.err || r.out || `exit=${r.code}`).trim().slice(0, 200) }
  probeCache.set(key, res)
  return res
}

/**
 * 一条 JSONL → 我们的 worker 事件。
 *
 * 注意 `item.started` 与 `item.completed` 是**同一件事的两端**：命令开始时只有
 * command，完成时才有 exit_code 和输出。只认 completed 会让长命令在界面上
 * 一直“没有开始”，只认 started 会让结果永远缺席。
 */
function translate(e: Record<string, unknown>): WorkerEvent[] {
  const type = String(e.type ?? '')

  if (type === 'thread.started') return [{ type: 'init' }]
  if (type === 'turn.completed') return [{ type: 'result', ok: true }]
  if (type === 'turn.failed') {
    const err = (e.error ?? {}) as Record<string, unknown>
    return [{ type: 'result', ok: false, summary: String(err.message ?? 'turn failed').slice(0, 200) }]
  }
  if (type === 'error') return [{ type: 'result', ok: false, summary: String(e.message ?? 'error').slice(0, 200) }]

  if (type !== 'item.started' && type !== 'item.completed' && type !== 'item.updated') return []
  const item = (e.item ?? {}) as Record<string, unknown>
  const it = String(item.type ?? '')
  const done = type !== 'item.started'

  if (it === 'agent_message') {
    const text = String(item.text ?? '')
    return text ? [{ type: 'text', text }] : []
  }
  if (it === 'reasoning') {
    // 思考摘要不进正文：它会被当成 worker 的结论塞进主 agent 的上下文
    return done ? [{ type: 'tool_result', tool: 'reasoning', summary: String(item.text ?? '').slice(0, 200), ok: true }] : []
  }
  if (it === 'command_execution') {
    const cmd = String(item.command ?? '')
    if (!done) return [{ type: 'tool_use', tool: 'shell', summary: cmd.slice(0, 200) }]
    const code = typeof item.exit_code === 'number' ? item.exit_code : undefined
    const out = String(item.aggregated_output ?? '')
    return [{
      type: 'tool_result',
      tool: 'shell',
      ok: code === undefined ? true : code === 0,
      summary: `exit=${code ?? '?'} ${out.slice(-200)}`.trim(),
    }]
  }
  if (it === 'file_change') {
    const changes = Array.isArray(item.changes) ? item.changes as Array<Record<string, unknown>> : []
    const files = changes.map((c) => `${String(c.kind ?? '?')}:${String(c.path ?? '?')}`)
    return [{
      type: done ? 'tool_result' : 'tool_use',
      tool: 'patch',
      ok: true,
      summary: files.join(', ').slice(0, 200),
    }]
  }
  if (it === 'mcp_tool_call' || it === 'collab_tool_call' || it === 'web_search') {
    return [{ type: done ? 'tool_result' : 'tool_use', tool: it, summary: JSON.stringify(item).slice(0, 200), ok: true }]
  }
  if (it === 'todo_list') return []
  if (it === 'error') {
    return [{ type: 'tool_result', tool: 'error', ok: false, summary: String(item.message ?? '').slice(0, 200) }]
  }
  return []
}

export async function runCodexWorker(o: WorkerRunOptions): Promise<WorkerResult> {
  const started = Date.now()
  const tmp = mkdtempSync(join(tmpdir(), 'uh-codex-'))
  const lastPath = join(tmp, 'last.txt')
  // 续话走 `codex exec resume <id> <prompt>`：全局 flag 必须在子命令**之前**，
  // 放后面 codex 会当成 resume 自己的参数报 unexpected argument
  const argv = o.resumeSessionId
    ? [
        codexBin(), 'exec', '--json',
        '-s', 'workspace-write',
        '-C', o.cwd,
        '--config', 'approval_policy="never"',
        '--skip-git-repo-check',
        '-o', lastPath,
        ...(o.model ? ['--model', o.model] : []),
        'resume', o.resumeSessionId, o.task,
      ]
    : [
    codexBin(), 'exec', o.task,
    '--json',
    '-s', 'workspace-write',
    '-C', o.cwd,
    // 非交互模式里等审批等于等死：宁可让它停，也不要它挂在那儿
    '--config', 'approval_policy="never"',
    // 工作区不一定是 git 仓库；这不是“放宽安全”，是让它在普通目录里能干活
    '--skip-git-repo-check',
    '-o', lastPath,
    ...(o.model ? ['--model', o.model] : []),
  ]

  // 树以外只读（landlock）；没有 helper 时原样跑，结果里记 none
  const wrapped = wrapWorker(argv, { dir: o.sandboxDir ?? o.cwd })

  return await new Promise<WorkerResult>((resolve) => {
    const child = spawn(wrapped.argv[0] as string, wrapped.argv.slice(1), {
      cwd: o.cwd,
      // stdin 用 pipe 并立刻关掉：codex 看到非 TTY 的 stdin 会把“读 stdin 直到 EOF”
      // 当成一次输入，`ignore`（/dev/null）在某些版本上会被它当成“再等等”
      stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CI: '1' },
    })
    try { child.stdin?.end() } catch { /* 已经关了 */ }

    let buf = ''
    let text = ''
    let stderr = ''
    let sessionId: string | undefined
    let usage: WorkerResult['usage']
    let turns = 0
    let failure: string | undefined
    /** 它自己报的错（reconnect / auth / 断流）。超时时要把这句带出去——
     *  只说「超时」等于把唯一能解释原因的那行扔了，用户只能猜 */
    const notes: string[] = []
    let reconnects = 0
    let settled = false

    const cleanup = (): string => {
      let last = ''
      try { last = readFileSync(lastPath, 'utf8').trim() } catch { /* 没写就是没写 */ }
      try { rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
      return last
    }

    const finish = (r: WorkerResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', onAbort)
      resolve(r)
    }

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
      const last = cleanup()
      const why = notes.slice(-2).join(' | ') || stderr.trim().split('\n').slice(-2).join(' | ')
      finish({
        ok: false, text: last || text, durationMs: Date.now() - started,
        error: `E_WORKER_TIMEOUT: ${Math.round((o.timeoutMs ?? 0) / 1000)}s 内没结束，已杀掉。` +
          (why ? ` 它最后的输出：${why.slice(0, 300)}` : '') +
          ' 把任务拆小一点再派。',
        ...(sessionId ? { sessionId } : {}),
        ...(stderr ? { stderrTail: stderr.slice(-2000) } : {}),
      })
    }, o.timeoutMs ?? 15 * 60_000)

    const onAbort = (): void => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
      const last = cleanup()
      finish({
        ok: false, text: last || text, durationMs: Date.now() - started,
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
          continue // 进度行/横幅，不是事件
        }
        if (raw.type === 'thread.started' && typeof raw.thread_id === 'string') sessionId = raw.thread_id
        if (raw.type === 'turn.started') turns++
        if (raw.type === 'turn.completed') {
          const u = (raw.usage ?? {}) as Record<string, number>
          const input = (u.input_tokens ?? 0) + (u.cached_input_tokens ?? 0) + (u.cache_write_input_tokens ?? 0)
          const output = u.output_tokens ?? 0
          usage = { input, output, total: input + output }
        }
        if (raw.type === 'error' && typeof raw.message === 'string') {
          notes.push(raw.message)
          // 连续重连 = 后端连不上（没登录/被墙/代理没配）。让它一直重试到超时，
          // 用户等 15 分钟才看到“超时”，而真相就在这几行 Reconnecting 里
          if (/reconnecting/i.test(raw.message)) {
            reconnects++
            if (reconnects >= 3) {
              try { child.kill('SIGKILL') } catch { /* gone */ }
              cleanup()
              finish({
                ok: false, text, durationMs: Date.now() - started,
                error: 'E_WORKER_NETWORK: codex 连不上自己的后端（' + raw.message.slice(0, 160) + '）。' +
                  '先在这台机器上跑一次 `codex login`，并确认能连上它的 API；uh 不会代持你的账号。',
                ...(sessionId ? { sessionId } : {}),
              })
              return
            }
          }
          // 连不上 / 没登录：立刻失败，别耗满整个超时。codex 在没登录时会一直
          // “Reconnecting...” 到超时，用户等了 15 分钟才被告知“超时”，而真正
          // 的原因在第一行就写着
          if (/not logged in|unauthorized|invalid api key/i.test(raw.message)) {
            try { child.kill('SIGKILL') } catch { /* gone */ }
            cleanup()
            finish({
              ok: false, text, durationMs: Date.now() - started,
              error: 'E_WORKER_AUTH: 这台机器上的 codex 没登录（或凭证失效）。' +
                '在终端里跑一次 `codex login` 再试；uh 不会代持你的账号。',
              ...(sessionId ? { sessionId } : {}),
            })
            return
          }
        }
        const item = (raw.item ?? {}) as Record<string, unknown>
        if (raw.type === 'item.completed' && String(item.type) === 'error' && typeof item.message === 'string') {
          notes.push(String(item.message))
        }

        for (const ev of translate(raw)) {
          if (ev.type === 'text' && ev.text) text += (text ? '\n' : '') + ev.text
          if (ev.type === 'result' && ev.ok === false && ev.summary) failure = ev.summary
          o.onEvent?.(ev)
        }
      }
    })

    child.stderr?.on('data', (d) => { stderr = (stderr + String(d)).slice(-8000) })

    child.on('error', (e) => {
      cleanup()
      finish({
        ok: false, text, durationMs: Date.now() - started,
        error: `E_WORKER_SPAWN: 起不来 ${argv[0]}：${e.message}`,
      })
    })

    child.on('close', (code) => {
      const last = cleanup()
      // `-o` 那份文件是权威全文；事件里的 agent_message 可能被分片成多条
      const finalText = (last || text).trim()

      if (/not logged in|please run .*login|invalid api key|401 unauthorized/i.test(`${stderr}\n${finalText}`)) {
        finish({
          ok: false, text: finalText, durationMs: Date.now() - started,
          error: 'E_WORKER_AUTH: 这台机器上的 codex 没登录（或凭证失效）。' +
            '在终端里跑一次 `codex login` 再试；uh 不会代持你的账号。',
          ...(sessionId ? { sessionId } : {}),
          ...(stderr ? { stderrTail: stderr.slice(-2000) } : {}),
        })
        return
      }

      if (code !== 0 || failure) {
        finish({
          ok: false, text: finalText, durationMs: Date.now() - started,
          error: `E_WORKER_FAILED: codex 退出码 ${code ?? '?'}${failure ? `：${failure.slice(0, 300)}` : ''}`,
          ...(sessionId ? { sessionId } : {}),
          ...(stderr ? { stderrTail: stderr.slice(-2000) } : {}),
        })
        return
      }

      finish({
        ok: true,
        text: finalText,
        durationMs: Date.now() - started,
        sandbox: wrapped.kind,
        ...(sessionId ? { sessionId } : {}),
        ...(turns ? { turns } : {}),
        ...(usage ? { usage } : {}),
      })
    })
  })
}
