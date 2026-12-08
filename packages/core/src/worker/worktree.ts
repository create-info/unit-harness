/**
 * Git worktree 隔离：每个被派出去的 agent 在自己的一棵树里干活。
 *
 * 为什么值得做：
 *  - 并行多个 worker 时，同一个目录就是共享的可变状态，两边改同一个文件时
 *    谁赢取决于毫秒级时序，事后连“这是谁写的”都判不出来；
 *  - 有了独立的树，撤销一个 worker 的全部改动 = 删一个分支，不用靠快照回滚；
 *  - 汇合变成一次 code review（`git diff main...uh/xxx`），而不是“相信它说它做完了”。
 *
 * 不做的事：不自动 merge，不自动删。合并是人的决定——那正是“可托付”的边界。
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

function git(cwd: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 30_000 }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : (err ? 1 : 0)
      resolve({ code, out: String(stdout ?? ''), err: String(stderr ?? '') })
    })
  })
}

export async function isGitRepo(dir: string): Promise<boolean> {
  if (!existsSync(dir)) return false
  const r = await git(dir, ['rev-parse', '--is-inside-work-tree'])
  return r.code === 0 && r.out.trim() === 'true'
}

/** 有没有至少一个 commit：空仓库没法建 worktree，得先告诉用户，别抛一个 git 的英文报错 */
export async function hasCommit(dir: string): Promise<boolean> {
  const r = await git(dir, ['rev-parse', '--verify', 'HEAD'])
  return r.code === 0
}

export interface Worktree {
  path: string
  branch: string
  repo: string
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'task'
}

/**
 * 建一棵独立的树。命名带上会话与序号，出问题能在 `git worktree list` 里认出来源。
 * 失败一律返回 { error } 而不是抛：派活失败是一种结果，不该让整轮 run 崩掉。
 */
export async function createWorktree(
  repo: string,
  opts: { tag: string; task: string; base?: string },
): Promise<Worktree | { error: string }> {
  if (!(await isGitRepo(repo))) return { error: 'workspace is not a git repository' }
  if (!(await hasCommit(repo))) return { error: 'repository has no commit yet (worktree needs a base)' }

  const branch = `uh/${opts.tag}-${slug(opts.task)}`
  const path = join(repo, '.uh', 'worktrees', `${opts.tag}-${slug(opts.task)}`)

  // 同名分支/目录是上一次派活留下的：不覆盖用户的东西，换个后缀
  let unique = branch
  let uniquePath = path
  for (let i = 2; i < 20; i++) {
    const taken = existsSync(uniquePath) || (await git(repo, ['rev-parse', '--verify', unique])).code === 0
    if (!taken) break
    unique = `${branch}-${i}`
    uniquePath = `${path}-${i}`
  }

  // 两次派活可能**同时**进来（模型一个回合里连调两次 dispatch，tag 撞在一起），
  // 那时上面的查重两边都通过，真正 add 的时候才有一个报 “分支已存在”。
  // 这种失败必须重试换名字：退化成“在工作区里跑”就是两个 agent 抢同一个目录。
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await git(repo, ['worktree', 'add', '-b', unique, uniquePath, opts.base ?? 'HEAD'])
    if (r.code === 0) return { path: uniquePath, branch: unique, repo }
    const msg = (r.err || r.out).trim()
    const clash = /already exists|已经存在|missing but already registered|already registered/i.test(msg)
    if (!clash) return { error: `git worktree add failed: ${msg.split('\n').slice(-2).join(' ').slice(0, 300)}` }
    const suffix = `${Date.now().toString(36).slice(-4)}${attempt}`
    unique = `${branch}-${suffix}`
    uniquePath = `${path}-${suffix}`
  }
  return { error: 'git worktree add failed: 连续几次都撞名，放弃建树' }
}

export interface DiffStat {
  files: number
  insertions: number
  deletions: number
  /** `git status --porcelain` 的行：A/M/D + 路径（未提交的改动也看得见） */
  entries: string[]
}

/** worker 收工时，它在这棵树里到底改了什么 */
export async function worktreeDiff(wt: { path: string }): Promise<DiffStat> {
  // 用 status 而不是 diff：worker 可能只写了文件没 add，diff HEAD 会漏掉新文件
  const st = await git(wt.path, ['status', '--porcelain'])
  const entries = st.out.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 200)

  // 新文件默认是 untracked，`git diff HEAD` 看不见它们——于是报告里明明说“改了 1 个文件”
  // 却写着 +0/-0。-N（intent to add）只动索引、不提交，正好让 numstat 数到它们
  if (entries.some((e) => e.startsWith('??'))) await git(wt.path, ['add', '-A', '-N'])
  const numstat = await git(wt.path, ['diff', 'HEAD', '--numstat'])
  let insertions = 0
  let deletions = 0
  for (const line of numstat.out.split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(line.trim())
    if (!m) continue
    insertions += m[1] === '-' ? 0 : Number(m[1])
    deletions += m[2] === '-' ? 0 : Number(m[2])
  }
  return { files: entries.length, insertions, deletions, entries }
}

/** 删掉一棵树（默认不自动做；界面上的“丢弃这个 worker”才用它） */
export async function removeWorktree(wt: Worktree, opts: { deleteBranch?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
  const r = await git(wt.repo, ['worktree', 'remove', '--force', wt.path])
  if (r.code !== 0) return { ok: false, error: (r.err || r.out).trim().slice(0, 300) }
  if (opts.deleteBranch) await git(wt.repo, ['branch', '-D', wt.branch])
  return { ok: true }
}
