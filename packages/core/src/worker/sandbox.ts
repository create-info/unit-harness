/**
 * 给 worker 加一道**真的**写限制：树以外只读。
 *
 * 为什么需要：worktree 只是“从哪个目录跑”，不是沙箱。真机上 dsh 直接按绝对路径
 * 把仓库根的 left.js 也改了，树里反倒干净——「各一棵树、互不覆盖」于是成了谎话。
 * 事后检测（worker/stray-writes）只能告诉你出事了，管不住。
 *
 * 为什么是 landlock 而不是 bwrap：这台机器的 userns 被禁（`bwrap: setting up uid map:
 * Permission denied`），bwrap 根本起不来。landlock 是内核直接施加、不需要命名空间，
 * 而且仓库里已经有编译好的 helper（exec 工具那条路在用）。
 *
 * 语义要如实说：
 *  - **写**：只有树里（以及 home 下几个状态目录、临时目录、UH_HOME）可写，其余一律 EACCES；
 *  - **读**：`--ro /`，即整机可读。landlock 没法“给 / 再加一个例外目录之外的拒绝”，
 *    所以 ~/.ssh 这类东西仍然读得到。这是相对“完全没有沙箱”的净改善，但不是读隔离，
 *    报告和事件里都不能写成“隔离”。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findLandlockHelper } from '../sandbox/landlock.ts'
import type { LandlockHelper } from '../sandbox/landlock.ts'

let cached: LandlockHelper | null | undefined

function helper(): LandlockHelper | null {
  if (cached === undefined) cached = findLandlockHelper()
  return cached
}

/** 测试/排障用：UH_NO_WORKER_SANDBOX=1 关掉（关掉时事件里记 none，不冒充） */
export function workerSandboxKind(): string {
  if (process.env.UH_NO_WORKER_SANDBOX === '1') return 'none'
  const h = helper()
  return h ? `landlock-v${h.abi}` : 'none'
}

/**
 * 只给 home 下这几个**目录**写权限，不整个 home。
 *
 * 两个都踩过：
 *  - 规则只能是目录：给单个文件（claude 的 ~/.claude.json）会 EINVAL，helper 直接死；
 *  - 整个 home 会给穿：很多仓库就在 ~ 底下（~/code/xxx），给 home 等于给仓库，
 *    沙箱看起来装上了，实际拦不住。
 *
 * 代价：真的需要写 ~/.claude.json 这类 home 根文件的 CLI 会失败——报错会原样回传，
 * 那时再加一个目录，而不是把整个 home 松开。
 */
const HOME_STATE = ['.claude', '.codex', '.dsh', '.npm', '.cache', '.config', '.local', '.uh']

export function wrapWorker(
  argv: string[],
  opts: { dir: string },
): { argv: string[]; kind: string } {
  const kind = workerSandboxKind()
  if (kind === 'none') return { argv, kind }

  const h = helper() as LandlockHelper
  const home = os.homedir()
  const rw = new Set<string>([opts.dir])
  for (const d of HOME_STATE) {
    const p = path.join(home, d)
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) rw.add(p)
  }
  // 临时目录：node/python 都要写；TMPDIR 可能已经被换到别处
  for (const p of [os.tmpdir(), process.env.TMPDIR, '/tmp', '/dev/shm']) {
    if (p && fs.existsSync(p) && fs.statSync(p).isDirectory()) rw.add(p)
  }

  // `--ro /` = 整机可读可执行；后面的 `--rw` 在它之内把写着打开。
  // landlock 的规则是并集，所以顺序不重要，但先宽后窄读起来更清楚。
  const args: string[] = ['--ro', '/']
  for (const p of rw) args.push('--rw', p)
  args.push('--net', 'any', '--', ...argv)
  return { argv: [h.path, ...args], kind }
}
