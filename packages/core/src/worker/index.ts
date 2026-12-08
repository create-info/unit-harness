/**
 * worker 的分发口：谁在本机装了，就允许 native agent 把活派给谁。
 *
 * 探针在这一层做一次、进程内缓存。没装的不进工具表——挂着一个永远失败的
 * `call_agent`，模型会一直试，然后向你解释“我做不到”。
 */
import { probeClaude, runClaudeWorker } from './claude.ts'
import { probeCodex, runCodexWorker } from './codex.ts'
import { probeDsh, runDshWorker } from './dsh.ts'
import type { WorkerResult, WorkerRunOptions } from './types.ts'

export { resetWorkerProbeCache } from './types.ts'
export type { WorkerEvent, WorkerResult, WorkerRunOptions } from './types.ts'

export type WorkerName = 'claude' | 'codex' | 'dsh'

export interface WorkerInfo {
  name: WorkerName
  version?: string
  /** 一句人话：它能干什么、边界在哪（会进 call_agent 的工具描述） */
  note: string
}

/** UH_WORKERS=none 关掉全部；UH_WORKERS=claude,codex 只留这些 */
function enabled(): Set<string> | null {
  const raw = (process.env.UH_WORKERS ?? '').trim()
  if (!raw) return null
  if (raw === 'none') return new Set()
  return new Set(raw.split(/[,\s]+/).filter(Boolean))
}

export async function availableWorkers(): Promise<WorkerInfo[]> {
  const allow = enabled()
  if (allow && allow.size === 0) return []

  const out: WorkerInfo[] = []
  const want = (n: string): boolean => !allow || allow.has(n)

  if (want('claude')) {
    const c = await probeClaude()
    if (c.available) out.push({ name: 'claude', ...(c.version ? { version: c.version } : {}), note: 'edits files in the given directory' })
  }
  if (want('codex')) {
    const c = await probeCodex()
    if (c.available) out.push({ name: 'codex', ...(c.version ? { version: c.version } : {}), note: 'runs shell commands in a workspace-write sandbox' })
  }
  if (want('dsh')) {
    const d = await probeDsh()
    if (d.available) out.push({ name: 'dsh', ...(d.version ? { version: d.version } : {}), note: 'DeepSeek Harness headless — same sandboxed workspace-write presets as its CLI' })
  }
  return out
}

export async function runWorker(name: string, o: WorkerRunOptions): Promise<WorkerResult> {
  if (name === 'claude') return runClaudeWorker(o)
  if (name === 'codex') return runCodexWorker(o)
  if (name === 'dsh') return runDshWorker(o)
  return {
    ok: false,
    text: '',
    durationMs: 0,
    error: `E_WORKER_UNKNOWN: 不认识的 worker "${name}"（支持 claude、codex、dsh）`,
  }
}

/** 给工具描述用的一句话：装了什么、各自擅长什么 */
export function describeWorkers(list: WorkerInfo[]): string {
  return list.map((w) => `${w.name}${w.version ? ` (${w.version})` : ''} — ${w.note}`).join('; ')
}
