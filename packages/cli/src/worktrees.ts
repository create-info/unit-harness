/**
 * `uh worktrees` —— 跨会话看一眼：还有哪些树挂着。
 *
 * 派活留下的树和分支是**证据**，不该自动清；但会话一多，谁还欠一棵树就没人知道了。
 * 界面上只有「打开某条会话」时能看到它自己的待合并；这里回答的是另一个问题：
 * 这台机器上，我一共欠着几棵树、分别是哪条会话的、测试过没过。
 *
 * 只读。唯一会动盘的是 `--prune`，而它只清 git 元数据里**目录已经不在了**的残条
 * （`git worktree prune`）——不碰任何真目录、不删分支。
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { EventStore } from '@unit-harness/core'

export interface WorktreeRow {
  branch: string
  path: string
  /** 会话 id（按分支名里的 6 位短号对上的） */
  session: string
  files: number
  insertions: number
  deletions: number
  /** 最近一次 verification/ran 的结论；没跑过就是空 */
  verdict: '' | 'passed' | 'failed' | 'pre-existing' | 'unknown'
  command: string
  /** 分支是不是已经合进当前 HEAD 了（合过但树没删的情况） */
  merged: boolean
}

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
}

/** `git worktree list --porcelain` 里属于 uh 的那些 */
function uhWorktrees(ws: string): { branch: string; path: string }[] {
  const out: { branch: string; path: string }[] = []
  let raw = ''
  try { raw = git(ws, ['worktree', 'list', '--porcelain']) } catch { return out }
  for (const block of raw.split('\n\n')) {
    const p = /^worktree (.+)$/m.exec(block)
    const b = /^branch refs\/heads\/(.+)$/m.exec(block)
    if (!p || !b) continue
    const branch = b[1]!.trim()
    // 只认自己造的：uh/ 前缀，或者确实落在 .uh/worktrees 里
    if (!branch.startsWith('uh/') && !p[1]!.includes('/.uh/worktrees/')) continue
    out.push({ branch, path: p[1]!.trim() })
  }
  return out
}

/** 分支名里的 6 位短号 → 会话。分支是 `uh/<sid 后 6 位>-<序号>-<slug>` */
function sessionFor(branch: string, metas: { id: string; updated_at: string }[]): { id: string; updated_at: string } | null {
  const short = branch.replace(/^uh\//, '').split('-')[0] ?? ''
  if (short.length < 6) return null
  return metas.find((m) => m.id.endsWith(short)) ?? null
}

function numstat(dir: string): { files: number; insertions: number; deletions: number } {
  let files = 0
  let insertions = 0
  let deletions = 0
  try {
    // 新文件先登记成 intent-to-add，否则 diff 里根本看不见它们
    git(dir, ['add', '-A', '-N'])
    for (const line of git(dir, ['diff', '--numstat', 'HEAD']).split('\n')) {
      if (!line.trim()) continue
      const [a, d] = line.split('\t')
      files++
      insertions += a === '-' ? 0 : Number(a) || 0
      deletions += d === '-' ? 0 : Number(d) || 0
    }
  } catch { /* 数不出来不算错，别让命令整体失败 */ }
  return { files, insertions, deletions }
}

export function collectWorktrees(ws: string): WorktreeRow[] {
  const trees = uhWorktrees(ws)
  if (trees.length === 0) return []
  const store = new EventStore()
  const metas = store.list({ limit: 2000 }).map((m) => ({ id: m.id, updated_at: m.updated_at ?? m.created_at ?? '' }))

  return trees.map((t) => {
    const sess = sessionFor(t.branch, metas)
    const stat = existsSync(t.path) ? numstat(t.path) : { files: 0, insertions: 0, deletions: 0 }

    let verdict: WorktreeRow['verdict'] = ''
    let command = ''
    if (sess) {
      try {
        for (const e of store.read(sess.id, { kinds: ['verification/ran'] })) {
          const p = e.payload as Record<string, unknown>
          if (String(p.branch ?? '') !== t.branch) continue
          command = String(p.command ?? '')
          verdict = p.ok === true ? 'passed' : p.pre_existing === true ? 'pre-existing' : 'failed'
        }
      } catch { /* 会话读不出来就当没验过 */ }
    }

    // 「合了没有」不能只看分支是不是 HEAD 的祖先：worker 的改动默认是**未提交**的，
    // 分支尖端就是 HEAD 本身，于是每棵树都会显示成「已经合了」——恰恰相反。
    // 真正的判据：分支上没有新 commit，且树里也没有未提交的改动。
    let merged = false
    try {
      const ahead = Number(git(ws, ['rev-list', '--count', `HEAD..${t.branch}`]).trim() || '0')
      merged = ahead === 0 && stat.files === 0
    } catch { /* 没有 HEAD 就当没合 */ }

    return {
      branch: t.branch,
      path: t.path,
      session: sess?.id ?? '',
      ...stat,
      verdict,
      command,
      merged,
    }
  })
}

const VERDICT_TEXT: Record<WorktreeRow['verdict'], string> = {
  passed: '测试过',
  failed: '测试没过',
  'pre-existing': '基线红',
  unknown: '没跑测试',
  '': '没记录',
}

export function cmdWorktrees(args: string[]): void {
  const wsIdx = args.indexOf('--workspace')
  const ws = wsIdx >= 0 ? (args[wsIdx + 1] ?? process.cwd()) : process.cwd()

  if (args.includes('--prune')) {
    // 只清「目录已经不在了」的元数据：不碰真目录，不删分支
    try {
      git(ws, ['worktree', 'prune'])
      console.log('清掉了 git 里指向已不存在目录的记录（真目录和分支都没动）')
    } catch (e) {
      console.log('worktree prune 失败：' + (e instanceof Error ? e.message : String(e)))
    }
    return
  }

  const rows = collectWorktrees(ws)
  if (args.includes('--json')) {
    console.log(JSON.stringify({ workspace: ws, worktrees: rows }, null, 2))
    return
  }
  if (rows.length === 0) {
    console.log('没有挂着的树：这台仓库里 uh 派出去的活都收干净了')
    return
  }

  console.log(`${ws}`)
  console.log(`还挂着 ${rows.length} 棵（改完没合、也没丢的）`)
  for (const r of rows) {
    const stat = r.files === 0 ? '没有改动' : `${r.files} 个文件 +${r.insertions}/−${r.deletions}`
    const sess = r.session ? r.session : '（找不到对应会话）'
    console.log('')
    console.log(`  ${r.branch}`)
    console.log(`    ${stat} · ${VERDICT_TEXT[r.verdict]}${r.command ? `（${r.command}）` : ''}${r.merged ? ' · 已经合进当前分支了' : ''}`)
    console.log(`    ${sess}  ·  ${r.path}`)
  }
  console.log('')
  console.log('看某一棵的改动：  git -C ' + ws + ' diff HEAD...<branch>')
  console.log('合并 / 丢弃：     uh serve，在那条会话里点（合并前会先跑测试）')
}
