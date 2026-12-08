/**
 * 选一个 backend：native | 本地文件 | npm 包。
 *
 * 校验放在这里而不是各家实现里：一个形状不对的 backend 会在 runTask 跑到一半
 * 才炸，那时 checkpoint 已经开了、事件日志已经写了几条，用户看到的是“跑着跑着
 * 没了”。宁可起跑前就把它拒掉，并把「一个 backend 该长什么样」写进错误里。
 */
import nodePath from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AgentBackend, BackendCaps, BackendRole } from './types.ts'

export type { AgentBackend, BackendBridge, BackendCaps, BackendResult, BackendRole, BackendRunRequest, BackendSpec } from './types.ts'
export { NATIVE_CAPS } from './types.ts'

/**
 * 打包器看不见这个 import。
 *
 * dist 是 CJS（SEA 要求），esbuild 会把 `import(x)` 改写成
 * `Promise.resolve().then(() => require(x))` —— 于是 .mjs 写的 backend 直接
 * 加载失败，而错误信息指向 require 和 ESM 的恩怨，完全不提打包这一层。
 * 用 Function 包一层，说明符就不在静态分析里了。
 */
const dynamicImport = new Function('s', 'return import(s)') as (s: string) => Promise<unknown>

const ROLES: BackendRole[] = ['driver', 'worker']
const APPROVALS: BackendCaps['approvals'][] = ['gate', 'remote', 'none']
const SURFACES: BackendCaps['toolSurface'][] = ['native', 'external']

function isFileish(id: string): boolean {
  return id.startsWith('.') || id.startsWith('/') || id.startsWith('file:')
}

function specifierOf(id: string): string {
  if (id.startsWith('file:')) return id
  if (isFileish(id)) return pathToFileURL(nodePath.resolve(process.cwd(), id)).href
  return id
}

/** 形状校验。返回一句人话说明哪里不对，通过则返回 null */
function shapeError(b: unknown): string | null {
  if (!b || typeof b !== 'object') return 'module must export a backend object (default export)'
  const o = b as Record<string, unknown>
  if (typeof o.id !== 'string' || !o.id.trim()) return 'backend.id must be a non-empty string'
  if (!ROLES.includes(o.role as BackendRole)) return `backend.role must be one of ${ROLES.join(' | ')}`
  if (typeof o.caps !== 'function') return 'backend.caps() is required — it is how we tell the user what this backend can and cannot enforce'
  if (typeof o.run !== 'function') return 'backend.run({ spec, harness }) is required'
  return null
}

export async function loadBackend(id: string | undefined, native: AgentBackend): Promise<AgentBackend> {
  if (!id || id === 'native') return native

  let mod: unknown
  try {
    mod = await dynamicImport(specifierOf(id))
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    throw new Error(
      `E_BACKEND_LOAD: cannot load backend "${id}": ${why}\n` +
      '  pass a built-in id (native), a path (./my-backend.mjs), or an installed package name.',
    )
  }

  const holder = (mod ?? {}) as Record<string, unknown>
  const backend = (holder.default ?? holder.backend ?? holder) as unknown
  const bad = shapeError(backend)
  if (bad) {
    throw new Error(
      `E_BACKEND_SHAPE: "${id}" is not a usable backend — ${bad}.\n` +
      '  a backend exports: { id, role: "driver"|"worker", caps(): BackendCaps, run({ spec, harness }) }',
    )
  }

  const b = backend as AgentBackend
  const caps = b.caps()
  if (!APPROVALS.includes(caps.approvals)) {
    throw new Error(`E_BACKEND_SHAPE: "${id}" caps().approvals must be one of ${APPROVALS.join(' | ')}`)
  }
  if (!SURFACES.includes(caps.toolSurface)) {
    throw new Error(`E_BACKEND_SHAPE: "${id}" caps().toolSurface must be one of ${SURFACES.join(' | ')}`)
  }
  return b
}
