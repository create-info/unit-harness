/**
 * 派活之后跑一遍这个仓库自己的测试。
 *
 * 为什么值得做：worker 说「改好了」是**自述**，不是事实。真正能收的证据只有两种——
 * 盘上的 diff（已经在看得到），和测试真的过了。前者说明它动了什么，后者说明它没弄坏
 * 什么。缺了后者，「可托付」就还是句口号。
 *
 * 三条纪律：
 *  1. **不猜命令就明说**：只认仓库里现成的配置（package.json / pyproject / go.mod /
 *     Cargo.toml / Makefile），认不出来就不跑，绝不拿一个自己编的命令去跑别人的代码。
 *  2. **有上限**：超时就杀，报告写「超时」而不是「失败」——这两件事的处置完全不同。
 *  3. **不装依赖**：跑测试不替你 npm install / pip install。装依赖是需要网络、
 *     会改盘、还可能触发 postinstall 脚本的事，得是人来决定。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface TestCommand {
  /** 跑什么（人也看得懂的形式） */
  display: string
  cmd: string
  args: string[]
}

export interface VerifyResult {
  ran: boolean
  /**
   * 这条红是**派活之前就有的**：基线跑出来的测试本来就是红的。
   * 并行派活时每个树都跑整套测试，各自只修一半，红的往往不是它弄坏的——
   * 不区分的话，“测试没过”永远是常量，合并闸门也就永远关着。
   */
  preExisting?: boolean
  /** 没跑的原因（没找到命令 / 用户关了 / 超时） */
  skipped?: 'no-command' | 'disabled'
  command?: string
  ok?: boolean
  exitCode?: number | null
  timedOut?: boolean
  durationMs?: number
  /** 输出的尾巴：失败时要能看见第一处报错，而不是只有 exit 1 */
  output?: string
}

function readJson(p: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

/** 包管理器从锁文件认，不按习惯猜：yarn 仓库里跑 npm test 会因为缺 lock 而装一遍依赖 */
function packageManager(dir: string): { cmd: string; run: string[] } {
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) return { cmd: 'pnpm', run: ['test'] }
  if (existsSync(join(dir, 'yarn.lock'))) return { cmd: 'yarn', run: ['test'] }
  if (existsSync(join(dir, 'bun.lockb'))) return { cmd: 'bun', run: ['test'] }
  return { cmd: 'npm', run: ['test'] }
}

/**
 * 认得出来的测试命令。顺序有讲究：一个 TS 仓库里同时有 package.json 和 Makefile 时，
 * package.json 才是这个仓库的真话（Makefile 里的 test 常常是别人顺手写的壳）。
 */
export function detectTestCommand(dir: string): TestCommand | null {
  const pkgPath = join(dir, 'package.json')
  if (existsSync(pkgPath)) {
    const pkg = readJson(pkgPath)
    const scripts = (pkg?.scripts ?? {}) as Record<string, unknown>
    const test = typeof scripts.test === 'string' ? scripts.test.trim() : ''
    // npm init 留下的占位符：跑它等于什么都没验，还白白骗人一条「测试通过」
    const placeholder = !test || /no test specified/i.test(test) || test === 'exit 1'
    if (!placeholder) {
      const pm = packageManager(dir)
      return { display: `${pm.cmd} ${pm.run.join(' ')}`, cmd: pm.cmd, args: pm.run }
    }
  }

  if (existsSync(join(dir, 'go.mod'))) return { display: 'go test ./...', cmd: 'go', args: ['test', './...'] }
  if (existsSync(join(dir, 'Cargo.toml'))) return { display: 'cargo test', cmd: 'cargo', args: ['test', '--quiet'] }

  const py = ['pyproject.toml', 'pytest.ini', 'setup.cfg', 'tox.ini'].some((f) => existsSync(join(dir, f)))
  if (py || existsSync(join(dir, 'tests'))) {
    // `python -m pytest` 比 `pytest` 稳：后者常指向另一个解释器的 bin
    const bin = existsSync(join(dir, '.venv', 'bin', 'python')) ? join(dir, '.venv', 'bin', 'python') : 'python3'
    return { display: 'pytest', cmd: bin, args: ['-m', 'pytest', '-q'] }
  }

  if (existsSync(join(dir, 'Makefile'))) {
    try {
      if (/^test:/m.test(readFileSync(join(dir, 'Makefile'), 'utf8'))) return { display: 'make test', cmd: 'make', args: ['test'] }
    } catch { /* 读不出来就当没有 */ }
  }
  return null
}

const TAIL = 4000

/** 跑它。不抛异常：跑不起来、超时、非零退出，都是要如实报告的**结果** */
export function runTests(
  dir: string,
  cmd: TestCommand,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<VerifyResult> {
  const started = Date.now()
  return new Promise((resolve) => {
    let out = ''
    let killedForTimeout = false

    const child = spawn(cmd.cmd, cmd.args, {
      cwd: dir,
      // CI=1：让不少工具（jest、vitest、npm）别去开 watch / 交互模式
      env: { ...process.env, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const push = (d: Buffer): void => {
      out += d.toString('utf8')
      if (out.length > TAIL * 4) out = out.slice(-TAIL * 2)
    }
    child.stdout?.on('data', push)
    child.stderr?.on('data', push)

    const timer = setTimeout(() => {
      killedForTimeout = true
      try { child.kill('SIGKILL') } catch { /* gone */ }
    }, opts.timeoutMs ?? 300_000)

    const onAbort = (): void => { try { child.kill('SIGKILL') } catch { /* gone */ } }
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    const done = (code: number | null): void => {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      resolve({
        ran: true,
        command: cmd.display,
        ok: code === 0 && !killedForTimeout,
        exitCode: code,
        ...(killedForTimeout ? { timedOut: true } : {}),
        durationMs: Date.now() - started,
        output: out.trim().split('\n').slice(-60).join('\n').slice(-TAIL),
      })
    }
    child.on('error', (err) => {
      // 命令不存在（比如仓库里没有 go）：这不算测试失败，是「跑不了」
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      resolve({
        ran: false,
        skipped: 'no-command',
        command: cmd.display,
        durationMs: Date.now() - started,
        output: `could not start ${cmd.display}: ${err.message}`,
      })
    })
    child.on('close', done)
  })
}

/** 派活之后该不该验：改了文件才验，别的都不劳烦人 */
export function shouldVerify(opts: { enabled: boolean; changed: number }): boolean {
  return opts.enabled && opts.changed > 0
}

/** 给模型/界面看的一句话：过了、崩了、超时、还是压根没跑 */
export function describeVerify(v: VerifyResult): string {
  if (!v.ran) return ''
  const secs = ((v.durationMs ?? 0) / 1000).toFixed(1)
  if (v.timedOut) return `tests TIMED OUT — ${v.command} · ${secs}s（没跑完，结论是没有结论）`
  return v.ok
    ? `tests passed — ${v.command} · ${secs}s`
    : `tests FAILED — ${v.command} · exit ${v.exitCode ?? '?'} · ${secs}s`
}
