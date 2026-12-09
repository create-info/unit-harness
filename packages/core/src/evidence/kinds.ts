/**
 * 事件 kind 白名单与最小 payload 校验。
 *
 * 只登记 `session/*`（持久事实）。`agent/*` 是实时拦截面，**不落日志**
 * （见 docs/event-model.md §1）。
 */

export const SESSION_KINDS = [
  'session/start', 'session/resumed', 'session/compacted',
  // 这一轮是谁推进的：native（自己的 loop）还是外部 backend。
  // 必须落日志：同一个会话里两次 run 换过 driver 的话，事后追责要靠这一条
  'run/started',
  'session/end',
  'session/interrupted',
  'checkpoint/created', 'checkpoint/restored', 'checkpoint/file',
  // 成本预算：warn 是快到线（一次），exceeded 是到线停下
  'budget/warning', 'budget/exceeded',
  'turn/start', 'turn/end', 'step/start', 'step/end',
  // 排队 → 应用 / 撤回。撤回也是一条事实（谁把哪句话改掉了），
  // 否则日志里只剩「排过队」，看不出那句到底生效了没有
  'steering/message', 'steering/withdrawn',
  'assistant/chunk', 'assistant/message',
  'llm/request', 'llm/response',
  // tool/output 是工具真正返回的内容：过程行点开能看到「它拿什么调的、
  // 又拿回了什么」。和 tool/result 分开，是因为 result 是结论（ok/error），
  // output 可能很长，界面上要不要展开由用户决定。
  'tool/call', 'tool/result', 'tool/output',
  'artifact/emitted',
  'plan/updated',
  // 模型自己声称验过 vs uh 真的跑了测试：两件事必须分开记，
  // 否则事后看日志分不清"它说过了"和"真的过了"
  'verification/asserted', 'verification/ran',
  // 派活之前先跑一遍：这条红是仓库本来就有的，还是 worker 弄出来的
  'verification/baseline',
  'recipe/started', 'recipe/checked',
  'approval/requested', 'approval/resolved',
  'hook/execution',
  'scope/forked', 'scope/disposed',
  'agent/spawned', 'agent/finished',
  // 人把一棵 worker 的树丢了：不记下来，事后没人知道那些分支为什么没了
  'worker/discarded',
  // 合并也是事实：哪个分支、合成了哪个 commit、原来几棵树里少了哪一棵
  'worker/merged',
  // 续修：测试没过，同一个 agent 接着上一轮的会话再改一遍
  'worker/retry',
  // worker 跑到自己的树外面去了：树是 cwd，不是沙箱，越界必须留痕
  'worker/stray-writes',
  // native 要改的文件，某个未合并的分支里已经改过了：两份修法会打架
  'worker/overlap',
  // 建树时主工作区还有没提交的改动：树从 HEAD 起，看不到它们
  'worker/dirty-base',
  'protocol/received', 'protocol/sent',
  'error',
] as const

export type SessionKind = (typeof SESSION_KINDS)[number]

export type EventSource = 'agent' | 'user' | 'environment' | 'hook'

const REQUIRED: Partial<Record<SessionKind, string[]>> = {
  'session/start': ['workspace', 'harness_version'],
  'run/started': ['backend', 'role'],
  'session/end': ['reason'],
  'session/interrupted': ['steps'],
  // 日志式 checkpoint：没有 commit。这里的 label 说明这一批改动是怎么来的
  'checkpoint/created': ['label', 'files'],
  'checkpoint/file': ['path'],
  'recipe/started': ['name'],
  'recipe/checked': ['name', 'passed', 'failed'],
  'tool/call': ['tool'],
  'tool/result': ['tool', 'status', 'isolation'],
  'verification/asserted': ['assertion', 'result'],
  'verification/ran': ['command', 'ok'],
  'verification/baseline': ['command', 'ok'],
  'hook/execution': ['hook_name', 'event', 'decision'],
  'artifact/emitted': ['path', 'sha256', 'source'],
  'plan/updated': ['steps'],
  'worker/discarded': ['branch'],
  'worker/merged': ['branch', 'commit'],
  'worker/retry': ['worker', 'round'],
  'worker/stray-writes': ['files'],
  'worker/overlap': ['files'],
  'worker/dirty-base': ['files', 'count'],
  'error': ['message'],
  'llm/request': ['model'],
  'llm/response': ['model', 'usage'],
}

export function isSessionKind(k: string): k is SessionKind {
  return (SESSION_KINDS as readonly string[]).includes(k)
}

/** 校验失败抛错；未知 kind 由调用方决定（P1 一律拒绝写入） */
export function validatePayload(kind: SessionKind, payload: Record<string, unknown>): void {
  const need = REQUIRED[kind]
  if (!need) return
  const missing = need.filter((f) => !(f in payload))
  if (missing.length) {
    throw new Error(`E_EVENT_PAYLOAD: ${kind} missing fields: ${missing.join(', ')}`)
  }
}
