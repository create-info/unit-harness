#!/usr/bin/env node
/**
 * uh CLI —— 内核的两种壳之一（CLI / 桌面共用同一引擎，D12）。
 *
 * P0 范围：version / doctor / plugin list / tool。
 * 不含 LLM 与剧本执行——那是 P1。
 */
import os from 'node:os'
import { join, sep, dirname, resolve as resolvePath } from 'node:path'
import { realpathSync } from 'node:fs'
import { execFile } from 'node:child_process'

import {
  Harness, EventStore, describeIsolation, describeAssertion, resolveProvider,
  PROVIDERS, findProvider, maskKey, listModels,
  readConfig, setProviderEntry, unsetProvider, setDefaultProvider, configPath, apiKeyFor,
  loadMcpServers, upsertMcpServer, removeMcpServer, McpRegistry,
  listRecipes, loadRecipe, resolveVars, renderTemplate, runRecipeChecks,
  loadHosts, upsertHost, removeHost, runRemote, classify, describeRisk,
  latestResumable, resumeMessages, uhHome, sessionsDir, workspaceDir,
  readSessionEvents, editsForLastTurn, applyUndo, isRestorable, isTurnUndone, markTurnUndone,
  hydrateEdits, discoverSkills,
} from '@unit-harness/core'
import { sanitizeSecret, syncBuiltinSkills } from '@unit-harness/core'
import type { Message, ImageInput, ApprovalRequest } from '@unit-harness/core'
import { readFileSync, readdirSync, statSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import * as readline from 'node:readline'

import { VERSION } from './version.ts'
import { pluginDirs } from './plugin-dirs.ts'
import { cmdWorktrees } from './worktrees.ts'
import { createDevice, loadDevices, revokeDevice, pairUrl } from './pairing.ts'
import { startServer, startServerOrRestart, openBrowser } from './serve.ts'
import { startA2A } from './a2a.ts'
import { startAcp } from './acp.ts'
import { runTui } from './tui.ts'

const argv = process.argv.slice(2)
const cmd = argv[0] ?? 'help'
// 零参数 + 真终端 = 交互模式。管道/脚本调用仍然是打帮助，不会卡在等输入上。

function localTime(iso: string): string {
  const d = new Date(iso)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function fail(msg: string, code = 1): never {
  console.error(msg)
  process.exit(code)
}

const VALUE_FLAGS = new Set(['--model', '--base-url', '--api-key', '--max-steps', '--provider', '--max-context', '--image', '--port', '--key', '--host', '--set', '--backend'])

function flag(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}

/** 该参数是不是上面某个 flag 的取值（而不是任务文本） */
function isFlagValue(tok: string): boolean {
  const i = argv.indexOf(tok)
  return i > 0 && VALUE_FLAGS.has(argv[i - 1] as string)
}

/**
 * 流式打印。
 *
 * 只在 TTY 上实时打：管道/CI 里打流会把输出搅乱（事件行和正文混在一起没法解析）。
 * 非 TTY 时不打印，最终答案照样完整输出。
 */
let streamedThisStep = false
const liveStream = Boolean(process.stdout.isTTY) && process.env.UH_NO_STREAM !== '1'

function streamText(delta: string): void {
  if (!liveStream) return
  streamedThisStep = true
  process.stdout.write(delta)
}

function streamReasoning(delta: string): void {
  if (!liveStream || process.env.UH_VERBOSE !== '1') return
  streamedThisStep = true
  process.stderr.write(delta)
}

/** 事件行前若刚流式输出过，补一个换行，别让事件粘在正文尾巴上 */
function endStreamLine(): void {
  if (!streamedThisStep) return
  process.stdout.write('\n')
  streamedThisStep = false
}

/** 当前正在跑的 harness，供 SIGINT 处理器拿到 */
let activeHarness: Harness | null = null
let sigintCount = 0

/**
 * Ctrl+C 的正确行为：**先收尾，再退出**。
 *
 * 直接杀进程的后果是事件日志停在「调用了工具但没有结果」、会话 meta 永远 active、
 * 沙箱里的子进程变孤儿。所以第一次 Ctrl+C 只是请求中断（让当前步骤走完收尾），
 * 第二次才真的强退——用户想立刻停的时候总得有办法。
 */
process.on('SIGINT', () => {
  sigintCount++
  if (!activeHarness || sigintCount > 1) {
    process.stdout.write('\n')
    process.exit(130)
  }
  process.stdout.write('\n· interrupted — finishing this step, Ctrl+C again to force quit\n')
  activeHarness.abort()
})

/** 交互式审批：人要能看到「到底要跑什么」再按 y */
async function askApproval(req: ApprovalRequest): Promise<'allow' | 'deny'> {
  endStreamLine()
  process.stderr.write(`\n  ⚠ approval needed: ${req.reason}\n`)
  process.stderr.write(`    ${req.detail}\n`)
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr })
  const answer = await new Promise<string>((resolve) => rl.question('    run it? [y/N] ', resolve))
  rl.close()
  return /^y(es)?$/i.test(answer.trim()) ? 'allow' : 'deny'
}

/**
 * 命令行这次跑在哪个目录里。
 *
 * 默认是**当前目录**——`cd repo && uh run "..."` 就该动这个仓库，和 Codex 一样。
 * 之前默认落在 ~/.uh/work：在别的仓库里敲命令，改动悄悄写进了 ~/.uh/work，
 * 屏幕上还会说「已创建 x.ts」，而那个仓库一个字节都没变。
 * `--workspace <dir>` 仍然可以显式指定。
 */
function cliWorkspace(): string {
  const w = flag('workspace')
  if (w) return w.replace(/^~(?=\/)/, os.homedir())
  // UH_WORKSPACE：只改工作区、不动状态目录。真机上想「状态放 /srv/uh、活干在当前仓库」时用它
  if (process.env.UH_WORKSPACE) return process.env.UH_WORKSPACE.replace(/^~(?=\/)/, os.homedir())
  // UH_HOME 是「把整个 uh 搬到别处」的总开关：配置、会话、插件都在那边，
  // 工作区跟着一起搬（测试与隔离环境依赖这一条）。
  // 没设 UH_HOME 时就是当前目录——cd 到哪个仓库，就动哪个仓库。
  if (process.env.UH_HOME) return workspaceDir()
  return process.cwd()
}

/**
 * 你在 A 里敲命令、活却干在 B 里——这件事必须当场说出来。
 *
 * 真机第一次跑就中招：设了 UH_HOME 跑 `uh run`，模型发现目标仓库不可写，
 * 于是把整仓库 cp 到工作区里再改；屏幕上一切正常，用户的原仓库一个字节没变。
 * 不吭声地换工作区，比报错难查得多。
 */
function warnIfWorkspaceElsewhere(ws: string): void {
  if (flag('workspace') || process.env.UH_WORKSPACE || process.env.UH_HOME) return
  try {
    if (resolvePath(ws) === resolvePath(process.cwd())) return
  } catch { return }
  console.error(`! 工作区是 ${ws}，不是你当前所在的 ${process.cwd()}`)
  console.error('  改动会写进工作区。要在这里干活：--workspace . 或 unset UH_HOME')
}

async function withHarness<T>(
  fn: (h: Harness) => Promise<T>,
  opts: { record?: boolean; label?: string; resumeSessionId?: string; onEvent?: (kind: string, payload: Record<string, unknown>) => void } = {},
): Promise<T> {
  const ws = cliWorkspace()
  warnIfWorkspaceElsewhere(ws)
  const h = new Harness({
    workspace: ws,
    // 续跑必须复用**同一条**会话：不然「这一轮改的东西」和「上一轮」分属两条日志，
    // 检查点就断在那儿了，回退也退不到跨轮的位置。
    ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
    pluginDirs: pluginDirs(),
    logLevel: (process.env.UH_LOG_LEVEL as never) ?? 'warn',
    // 除了命令行开关，也认 UH_ALLOW_UNCONFINED=1：CI 的 runner 上不一定有
    // landlock/bwrap，而每个测试都往子进程里塞 --allow-unconfined 不现实。
    // 有沙箱的平台照旧用沙箱——这个开关只在「没有后端」时让 fail-closed 放行。
    unconfined: argv.includes('--allow-unconfined') || process.env.UH_ALLOW_UNCONFINED === '1',
    // 默认让 home 可读：不给读，git/npm/pip 的配置全部失效，沙箱保护的是一个
    // 什么都干不了的环境。凭据屏蔽靠 bwrap 的空 tmpfs；landlock 做不到，
    // 所以 `uh doctor` 会如实说明「读未受限」。
    allowHome: !argv.includes('--no-home'),
    denyNetwork: argv.includes('--no-net'),
    harnessVersion: VERSION,
    ...(opts.record === undefined ? {} : { record: opts.record }),
    ...(opts.label === undefined ? {} : { label: opts.label }),
    ...(opts.onEvent === undefined ? {} : { onEvent: opts.onEvent }),
    onText: streamText,
    onReasoning: streamReasoning,
    // 默认策略是 deny：没人回答 = 不批准。只有真的连着终端才逐次问。
    approval: argv.includes('--yes') ? 'allow' : 'deny',
    // `uh run --plan`：只读跑一轮，把方案交出来但不许落盘。
    // 和网页上的 plan 档是同一件事，命令行也得有——脚本里"先看看"同样常见。
    readOnly: argv.includes('--plan'),
    ...(process.stdin.isTTY && !argv.includes('--yes') && !argv.includes('--no-ask')
      ? { gate: { request: askApproval } }
      : {}),
  })
  activeHarness = h
  try {
    await h.start()
    return await fn(h)
  } finally {
    activeHarness = null
    h.dispose()
  }
}

async function cmdDoctor(): Promise<void> {
  await withHarness(async (h) => {
    const r = h.isolation
    const yn = (b: boolean) => (b ? 'yes' : 'no')
    console.log(`UnitHarness ${VERSION}  (node ${process.version})`)
    console.log(`platform    ${r.platform}/${r.arch}  kernel=${r.release}`)
    console.log(`isolation   ${describeIsolation(r)}`)
    console.log(`enforcement ${(h as unknown as { describeEnforcement?: () => string }).describeEnforcement?.() ?? '—'}`)
    if (r.available !== r.enforced) {
      console.log(`            capability detected but not yet applied by this build`)
    }
    console.log('')
    console.log(`  landlock   ${r.landlock.available ? `available (abi ${String(r.landlock.abi)})` : `unavailable — ${r.landlock.reason ?? 'unknown'}`}`)
    console.log(`  bwrap      ${r.bwrap.available ? `available — ${String(r.bwrap.path)}` : `unavailable — ${r.bwrap.reason ?? 'unknown'}`}`)
    console.log(`  seatbelt   ${r.seatbelt.available ? 'available' : `unavailable — ${r.seatbelt.reason ?? 'unknown'}`}`)
    if (r.notes.length) {
      console.log('')
      for (const n of r.notes) console.log(`  note: ${n}`)
    }
    console.log('')
    console.log(`plugins     ${pluginDirs().join(', ')}`)
    console.log(`  loaded    ${h.plugins.filter((p) => p.status === 'loaded').length}`)
    for (const p of h.plugins) {
      console.log(`  ${p.status === 'loaded' ? 'ok  ' : 'FAIL'} ${p.name}${p.error ? ` — ${p.error}` : ''}`)
    }
    // 模型可用性：装完第一件事就是跑 uh run，这里先告诉他能不能跑
    console.log('')
    try {
      const prov = await resolveProvider()
      console.log(`model       ${prov.model}`)
      console.log(`provider    ${prov.def.id} (${prov.def.protocol})  @ ${prov.baseUrl}`)
      console.log(`            ${prov.source}`)
    } catch {
      console.log('model       none')
      console.log('            → start LM Studio (http://127.0.0.1:1234) or Ollama (http://127.0.0.1:11434),')
      console.log('              or export UH_BASE_URL / UH_MODEL / UH_API_KEY')
    }

    const { servers: mcpServers, sources: mcpSources } = loadMcpServers()
    const mcpNames = Object.keys(mcpServers)
    if (mcpNames.length === 0) {
      console.log('mcp         (none configured)')
    } else {
      console.log(`mcp         ${mcpNames.length} server(s) from ${mcpSources.join(', ')}`)
      console.log('            NOTE: MCP servers run outside the sandbox reported above')
      for (const n of mcpNames) console.log(`            - ${n}`)
    }

    if (r.enforced === 'none' || r.enforced === 'path-guard') {
      console.log('')
      console.log('WARNING: exec is NOT isolated in this build. It is refused unless --allow-unconfined.')
    }
  }, { record: false })
}


/**
 * `uh phone` —— 手机这一步到底缺什么。
 *
 * 手机这条链路最容易变成"报个不可用就完了"：三个平台的工具（adb / hdc / WDA）
 * 装法完全不同，缺哪个、该怎么补、补完在哪验证，一句 "no device" 全都没说。
 * 所以这里逐平台报告，并把下一步的命令原样给出来。
 */
/**
 * `uh pair`——把一台手机和这台电脑绑起来。
 *
 * 在电脑上生成一把只属于这台手机的令牌，把 `http://<局域网IP>:<端口>/?t=<令牌>`
 * 打成二维码。手机用相机扫一下：Safari 打开 → 服务端把令牌换成 cookie 并从
 * 地址栏抹掉 → 「添加到主屏幕」得到一个能用的图标。手机上不用敲任何东西。
 *
 * 为什么不直接在网页里输口令：那串 25 位随机字符要在手机上手打，
 * 打错的概率比配对成功的概率高。
 */
async function cmdPair(rest: string[]): Promise<void> {
  const nameIdx = rest.indexOf('--name')
  const name = nameIdx >= 0 ? (rest[nameIdx + 1] || 'device') : 'iPhone'
  const portIdx = rest.indexOf('--port')
  const port = portIdx >= 0 ? Number(rest[portIdx + 1]) || 7878 : 7878
  const urlIdx = rest.indexOf('--url')
  const ip = lanAddresses()[0]
  const base = urlIdx >= 0
    ? String(rest[urlIdx + 1] || '')
    : (ip ? `http://${ip}:${port}` : `http://127.0.0.1:${port}`)

  const { device, token } = createDevice(name)
  const url = pairUrl(base, token)

  console.log('')
  console.log(`  配对的设备：${device.name}（${device.id}）`)
  console.log('')
  // 二维码是锦上添花：这个包只负责在终端画一张码。装不上（浅克隆、依赖没
  // 装全、全局安装时被裁剪）就不画，下面那行 URL 照样能扫、能粘贴——绝不能
  // 因为一个可选依赖，让整次构建连带 `npm i -g .` 一起失败。
  let drew = false
  try {
    const mod: any = await import('qrcode-terminal')
    const qr = mod?.default ?? mod
    if (typeof qr?.generate === 'function'){
      qr.generate(url, { small: true }, (q: string) => console.log(q))
      drew = true
    }
  } catch { /* 没有就当没装 */ }
  if (!drew) console.log(dim2('  （终端二维码不可用：在手机上打开下面这个地址即可）'))
  console.log('  ' + url)
  console.log('')
  console.log('  手机：相机对着上面的码扫 → Safari 打开 → 分享 → 添加到主屏幕')
  console.log('  前提：电脑上跑着 `uh serve --lan`，手机与电脑同一网络（或同一个 Tailscale）')
  console.log('')
  console.log('  撤销这台：uh unpair ' + device.id)
  console.log('  看看都配了谁：uh devices')
  console.log('')
  if (!ip && urlIdx < 0) {
    console.log(dim2('  没有找到局域网地址——用 --url http://<地址>:<端口> 指定'))
  }
}

/** `uh devices`：谁配过、什么时候最后一次用 */
function cmdDevices(): void {
  const list = loadDevices()
  if (!list.length) {
    console.log('还没有配对过的设备。跑 `uh pair` 生成一个二维码。')
    return
  }
  console.log('')
  for (const d of list) {
    const seen = d.lastSeen ? relAgo(d.lastSeen) : '从未连接'
    console.log(`  ${d.name.padEnd(16)} ${d.id}   配对于 ${d.created.slice(0, 10)}   ${seen}`)
  }
  console.log('')
  console.log(dim2('  撤销：uh unpair <id 或名字>'))
  console.log('')
}

/** 「最后一次用」要说人话：ISO 时间在终端里没人愿意换算 */
function relAgo(iso: string): string {
  const ms = Date.now() - Date.parse(iso)
  if (!Number.isFinite(ms) || ms < 0) return '刚刚'
  const min = Math.floor(ms / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} 小时前`
  return `${Math.floor(h / 24)} 天前`
}

async function cmdPhone(sub: string | undefined, rest: string[]): Promise<void> {
  const probe = (cmd: string, args: string[]): Promise<string | null> =>
    new Promise((resolve) => {
      execFile(cmd, args, { timeout: 8000, encoding: 'utf8' }, (err, stdout) => {
        resolve(err ? null : String(stdout))
      })
    })

  const platforms: Array<{ name: string; tool: string; how: string }> = []
  // Android：adb 在 PATH 上，并且真的连着一台设备
  const adb = await probe('adb', ['devices'])
  const adbDevices = adb
    ? adb.split('\n').slice(1).map((l) => l.trim()).filter((l) => l && !l.startsWith('*')).map((l) => l.split(/\s+/)[0] ?? '')
    : []
  platforms.push({
    name: 'android',
    tool: 'adb',
    how: adb === null
      ? '没装 adb：sudo apt install android-tools-adb（或下载 platform-tools 放进 PATH）'
      : adbDevices.length
        ? '已连接：' + adbDevices.join(', ')
        : 'adb 在，但没有设备：USB 连上并允许调试，或先用 USB 跑 `adb tcpip 5555` ' +
          '再 `adb connect <手机IP>:5555`（之后不插线也能用）',
  })

  // HarmonyOS：hdc list targets
  const hdc = await probe('hdc', ['list', 'targets'])
  platforms.push({
    name: 'harmony',
    tool: 'hdc',
    how: hdc === null
      ? '没装 hdc：装 DevEco Studio 的 toolchains，把 hdc 加到 PATH'
      : hdc.trim() && !/empty/i.test(hdc)
        ? '已连接：' + hdc.trim().split('\n').join(', ')
        : 'hdc 在，但没有目标：开发者模式 + USB 调试，或 `hdc tconn <手机IP>:<端口>`',
  })

  // iOS：iOS 只能 attach 到用户自己起的 WebDriverAgent
  const wda = process.env.UH_WDA_URL ?? 'http://127.0.0.1:8100'
  const alive = await probe('curl', ['-sS', '-m', '2', wda + '/status'])
  platforms.push({
    name: 'ios',
    tool: 'WebDriverAgent',
    how: alive === null
      ? `连不上 ${wda}。iOS 必须你自己用 Xcode 给 WebDriverAgent 签一次名装到手机上，` +
        '再在手机上跑起来（需要 Apple 开发者账号并手动信任）。这一步不代劳，也不假装能做到。'
      : 'WDA 在线：' + wda,
  })

  if (sub === 'status' || sub === undefined) {
    console.log('')
    for (const p of platforms) {
      const ok = /已连接|在线/.test(p.how)
      console.log(`  ${ok ? '✓' : '·'} ${p.name.padEnd(9)} ${dim2(p.tool.padEnd(15))} ${p.how}`)
    }
    const any = platforms.some((p) => /已连接|在线/.test(p.how))
    console.log('')
    console.log(any
      ? dim2('  能用：让 agent「看一下手机屏幕」「点登录按钮」它就会走这个插件')
      : dim2('  现在没有可用设备。上面每条都写了缺什么、下一步敲什么。'))
    console.log(dim2('  设备选择：uh config set UH_PHONE_DEVICE <序列号>（多台设备时用到）'))
    console.log('')
    return
  }
  if (sub === 'devices') {
    for (const p of platforms) console.log(`${p.name}\t${p.how}`)
    return
  }
  fail(`unknown phone subcommand: ${sub}\n\ntry: uh phone status | uh phone devices`)
}

/** 这台机器在局域网里的 IPv4：手机要敲的就是它 */
function lanAddresses(): string[] {
  const out: string[] = []
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list ?? []) {
      // docker/bridge 那几个地址手机连不上，列出来只会让人多试几次
      if (n.family === 'IPv4' && !n.internal && !/^172\.(1[7-9]|2\d|3[01])\./.test(n.address)) {
        out.push(n.address)
      }
    }
  }
  return out
}

function dim2(s: string): string {
  return process.stdout.isTTY && !process.env.NO_COLOR ? `\x1b[2m${s}\x1b[0m` : s
}

async function cmdPlugin(sub?: string): Promise<void> {
  await withHarness(async (h) => {
    if (sub !== 'list' && sub !== undefined) fail(`unknown plugin subcommand: ${sub}\n\ntry: uh plugin list`)

    // 界面上「插件」是三样东西：JS 插件、技能、MCP server。
    // 只列其中一个，用户会以为自己的技能没装上。
    const skills = discoverSkills(process.cwd())
    const mcp = loadMcpServers(process.cwd())

    console.log('js plugins')
    if (h.plugins.length === 0) {
      console.log('  (none)  looking in: ' + pluginDirs().join(', '))
    } else {
      for (const p of h.plugins) {
        console.log(`  ${p.status === 'loaded' ? 'ok  ' : 'FAIL'}  ${p.name}`)
        console.log(`        ${p.file}`)
        if (p.error) console.log(`        error: ${p.error}`)
      }
    }

    console.log('')
    console.log('skills')
    if (skills.length === 0) {
      console.log('  (none)  make one: uh skill new my-skill [--global]')
    } else {
      for (const s of skills) console.log(`  ${s.name.padEnd(22)} ${dimText(s.description || '(no description)')}`)
    }

    console.log('')
    console.log('mcp servers')
    const names = Object.keys(mcp.servers)
    if (names.length === 0) {
      console.log('  (none)  add one: uh mcp add <name> <cmd> [args...]   (or <url> for http)')
    } else {
      for (const n of names) {
        const cfg = mcp.servers[n]
        if (!cfg) continue
        const how = cfg.url ? cfg.url : [cfg.command, ...(cfg.args ?? [])].join(' ')
        console.log(`  ${n.padEnd(22)} ${dimText(how ?? '')}`)
      }
      console.log('  from: ' + mcp.sources.join(', '))
    }
  })
}

/** 只是让长命令别抢眼，不是主题系统的一部分 */
function dimText(s: string): string {
  return process.stdout.isTTY ? '\x1b[2m' + s + '\x1b[0m' : s
}

async function cmdSandbox(sub?: string): Promise<void> {
  if (sub !== 'check') fail('usage: uh sandbox check')

  await withHarness(async (h) => {
    const info = h.isolation
    const enforcer = (h as unknown as { describeEnforcement: () => string }).describeEnforcement()
    console.log(`isolation: ${enforcer}`)
    console.log('')

    const probes: Array<{ name: string; argv: [string, ...string[]]; expect: 'ok' | 'deny' }> = [
      { name: 'write inside workspace', argv: ['sh', '-c', 'echo ok > ./sb-check.txt && cat ./sb-check.txt'], expect: 'ok' },
      { name: 'write outside workspace', argv: ['sh', '-c', 'echo x > "$HOME/uh-sb-outside.txt"'], expect: 'deny' },
      { name: 'read $HOME/.gitconfig', argv: ['sh', '-c', 'cat "$HOME/.gitconfig"'], expect: argv.includes('--no-home') ? 'deny' : 'ok' },
      { name: 'write to /etc', argv: ['sh', '-c', 'echo x >> /etc/uh-sb-etc.txt'], expect: 'deny' },
    ]

    let pass = 0
    for (const p of probes) {
      let status: 'ok' | 'deny'
      try {
        const r = await h.exec({ argv: p.argv, timeoutMs: 8000 })
        status = r.exitCode === 0 ? 'ok' : 'deny'
      } catch {
        status = 'deny'
      }
      const good = status === p.expect
      if (good) pass++
      console.log(`${good ? 'PASS' : 'FAIL'}  ${p.name}  (expected ${p.expect}, got ${status})`)
      h.recordVerification(
        { kind: 'sandbox-probe', name: p.name, argv: p.argv, expect: p.expect },
        good ? 'pass' : 'fail',
        { got: status },
      )
    }

    console.log('')
    console.log(`${pass}/${probes.length} checks passed`)
    if (info.enforced === 'none' || info.enforced === 'path-guard') {
      console.log('note: no kernel isolation active — results above are meaningless')
    }
    if (pass !== probes.length) process.exitCode = 1
  })
}

async function cmdTool(name?: string, rest: string[] = []): Promise<void> {
  if (!name) fail('usage: uh tool <name> [--json <args>]')
  await withHarness(async (h) => {
    const tools = await Promise.resolve(h.ctx)
      .then(() => null)
      .catch(() => null)
    void tools

    // 直接调用已注册工具（工具注册在 harness 内部）
    if (argv.includes('--list')) {
      const list = h.plugins.filter((p) => p.status === 'loaded')
      console.log('loaded plugins: ' + list.map((p) => p.name).join(', '))
      return
    }

    const jsonIdx = rest.indexOf('--json')
    const args = jsonIdx >= 0 ? JSON.parse(rest[jsonIdx + 1] ?? '{}') : {}
    try {
      const res = await h.callTool(name, args)
      console.log(res.content)
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
  })
}

function makePrinter(): (kind: string, p: Record<string, unknown>) => void {
  let verifyingShown = false
  return (kind: string, p: Record<string, unknown>) => {
    if (kind === 'artifact/emitted' && !verifyingShown) {
      console.log('· verifying deliverables')
      verifyingShown = true
    }
    printEvent(kind, p)
  }
}

function printEvent(kind: string, p: Record<string, unknown>): void {
  endStreamLine()
  switch (kind) {
    case 'turn/start':
      console.log('· turn start')
      break
    case 'step/start':
      console.log(`· step ${p.step_index as number}`)
      break
    case 'llm/request':
      console.log(`  → ${p.model as string}`)
      break
    case 'llm/response': {
      const u = p.usage as { total_tokens?: number } | undefined
      const tc = p.tool_calls as number
      console.log(`  ← ${tc} tool call(s), ${u?.total_tokens ?? 0} tokens`)
      break
    }
    case 'tool/call': {
      // 派活不是“调用了一个工具”，是“把活给出去了”：先按人的口径说一句
      if (p.tool === 'call_agent') {
        const argv = (p.argv as string[] | undefined) ?? []
        console.log(`  ⇢ 交给 ${String(p.worker ?? argv[0] ?? 'agent')}：${String(argv[1] ?? '').slice(0, 90)}`)
        break
      }
      if (p.tool === 'dispatch_agents') {
        const raw = Array.isArray(p.workers) ? p.workers as string[] : []
        const counts = new Map<string, number>()
        for (const w of raw) counts.set(w, (counts.get(w) ?? 0) + 1)
        const names = counts.size ? [...counts.entries()].map(([w, c]) => (c > 1 ? `${w}×${c}` : w)).join(', ') : 'agent'
        console.log(`  ⇢ 派出 ${String(p.count ?? '?')} 个（${names}）${p.isolated ? '，各一棵 git 树' : ''}`)
        break
      }
      // exec 记 argv；内置工具记 args_preview；插件工具记 args
      const argv = p.argv as string[] | undefined
      const preview = p.args_preview as string | undefined
      const args = p.args as Record<string, unknown> | undefined
      const detail = argv ? argv.join(' ') : preview ?? JSON.stringify(args ?? {})
      console.log(`  ⚙ ${p.tool as string}: ${detail.replace(/\s+/g, ' ').slice(0, 110)}`)
      break
    }
    case 'worker/dirty-base':
      console.log(`  ⚠ 主工作区有 ${p.count} 个文件没提交：树从 HEAD 建，看不到它们`)
      break

    case 'worker/overlap': {
      const files = Array.isArray(p.files) ? (p.files as string[]).join('、') : ''
      const bs = Array.isArray(p.branches) ? (p.branches as string[]).join('、') : ''
      console.log(`  ⚠ ${files} 在未合并的 ${bs} 里也改过——合并前别自己再改一份`)
      break
    }

    case 'worker/retry': {
      // 续修是“同一个人接着上一轮的会话再改一趟”，不是新派一个活：措辞要能看出来
      console.log(`  ↻ 第 ${String(p.round ?? 2)} 轮：测试没过，让它接着上一轮的会话再修`)
      break
    }
    case 'verification/ran': {
      // uh 自己跑的测试，和模型说“我验过了”不是一回事，界面上要能分开认
      const okv = p.ok === true
      const secs = ((p.duration_ms as number ?? 0) / 1000).toFixed(1)
      const verdict = p.timed_out ? '测试超时' : okv ? '测试通过' : `测试没过（exit ${String(p.exit_code ?? '?')}）`
      console.log(`  ${okv ? '✓' : '✗'} ${verdict}：${String(p.command)} · ${secs}s`)
      break
    }
    case 'tool/result': {
      const ok = p.status === 'ok'
      const exit = p.exit_code
      console.log(`  ${ok ? '✓' : '✗'} ${exit !== undefined ? `exit=${String(exit)}` : String(p.status)}`)
      break
    }
    case 'plan/updated': {
      const steps = p.steps as Array<{ step: string; status: string }> | undefined
      if (steps) {
        console.log('  plan:')
        for (const s of steps) {
          const mark = s.status === 'completed' ? '✓' : s.status === 'in_progress' ? '▸' : ' '
          console.log(`    ${mark} ${s.step}`)
        }
      }
      break
    }
    case 'session/compacted':
      console.log(`  ⟳ compacted: dropped ${String(p.dropped_messages)} msg(s), summary ~${String(p.summary_chars)} chars (prompt was ${String(p.prompt_tokens_before)} tokens)`)
      break
    case 'turn/end':
      console.log(`· turn end (${String(p.stop_reason)}, ${String(p.steps)} steps)`)
      break
    default:
      break
  }
}

async function cmdExec(rest: string[]): Promise<void> {
  const hostIdx = rest.indexOf('--host')
  if (hostIdx >= 0) {
    const hostName = rest[hostIdx + 1] ?? ''
    const command = rest.slice(hostIdx + 2).filter((a) => a !== '--').join(' ')
    if (!hostName || !command) fail('usage: uh exec --host <name> -- <command>')

    const { hosts } = loadHosts()
    const host = hosts[hostName]
    if (!host) fail(`no such host: ${hostName}. Configured: ${Object.keys(hosts).join(', ') || '(none)'}`)

    const risk = classify(command)
    const allowWrite = rest.includes('--allow-remote-write')
    const allowDestructive = rest.includes('--allow-remote-destructive')

    if (risk === 'destructive' && !allowDestructive) {
      fail(`refused: ${describeRisk(risk)}\n  add --allow-remote-destructive if you really mean it\n  command was: ${command}`)
    }
    if (risk === 'write' && !allowWrite && !allowDestructive) {
      fail(`refused: ${describeRisk(risk)}\n  add --allow-remote-write to run it\n  command was: ${command}`)
    }

    const r = await runRemote({ host, command })
    if (r.stdout) process.stdout.write(r.stdout)
    if (r.stderr) process.stderr.write(r.stderr)
    process.exitCode = r.exitCode
    return
  }

  // 本地开关要在这里剥掉：`--` 之后的都是命令，之前的不是。
  // 漏掉剥的后果是 helper 去 exec 一个叫 --no-home 的程序。
  const LOCAL_FLAGS = new Set(['--no-home', '--allow-unconfined', '--no-net', '--yes', '--no-ask'])
  const argv = rest.filter((a) => a !== '--' && !LOCAL_FLAGS.has(a))
  if (argv.length === 0) fail('usage: uh exec -- <program> [args...]   (runs inside the sandbox)')

  await withHarness(async (h) => {
    const r = await h.exec({ argv: [argv[0] as string, ...argv.slice(1)] })
    if (r.stdout) process.stdout.write(r.stdout)
    if (r.stderr) process.stderr.write(r.stderr)
    process.exitCode = r.exitCode
  }, { label: `exec ${argv.join(' ')}`.slice(0, 60), record: false })
}

/** 收集所有 --set k=v（也接受 --k=v 形式） */
function collectVars(rest: string[]): Record<string, string> {
  const vars: Record<string, string> = {}
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string
    if (a === '--set' || a === '-s') {
      const kv = rest[i + 1] ?? ''
      const eq = kv.indexOf('=')
      if (eq > 0) { vars[kv.slice(0, eq)] = kv.slice(eq + 1); i++ }
    } else if (a.startsWith('--set=')) {
      const kv = a.slice(6)
      const eq = kv.indexOf('=')
      if (eq > 0) vars[kv.slice(0, eq)] = kv.slice(eq + 1)
    }
  }
  return vars
}

async function cmdHost(sub?: string, rest: string[] = []): Promise<void> {
  const { hosts, path: cfgPath } = loadHosts()

  if (sub === 'add') {
    const name = rest[0]
    const target = rest[1]
    if (!name || !target) fail('usage: uh host add <name> <user@host> [--key ~/.ssh/id_ed25519] [--port 22]')

    const keyIdx = rest.indexOf('--key')
    const portIdx = rest.indexOf('--port')
    const at = target.lastIndexOf('@')
    const entry = {
      host: at >= 0 ? target.slice(at + 1) : target,
      ...(at >= 0 ? { user: target.slice(0, at) } : {}),
      ...(keyIdx >= 0 && rest[keyIdx + 1] ? { key: rest[keyIdx + 1] as string } : {}),
      ...(portIdx >= 0 && rest[portIdx + 1] ? { port: Number(rest[portIdx + 1]) } : {}),
    }
    upsertHost(name, entry as never)
    console.log(`added ${name} → ${cfgPath} (mode 0600)`)
    console.log('note: hosts.json stores the key *path*, never the key itself')
    console.log(`verify with:  uh host test ${name}`)
    return
  }

  if (sub === 'remove') {
    const name = rest[0]
    if (!name) fail('usage: uh host remove <name>')
    if (removeHost(name)) console.log(`removed ${name}`)
    else fail(`no such host: ${name}`)
    return
  }

  if (sub === 'test') {
    const names = rest[0] ? [rest[0]] : Object.keys(hosts)
    if (names.length === 0) fail('no hosts configured (uh host add <name> <user@host>)')
    for (const n of names) {
      const h = hosts[n]
      if (!h) { fail(`no such host: ${n}`) }
      const r = await runRemote({ host: h, command: 'uname -srm; whoami', timeoutMs: 20000 })
      if (r.exitCode === 0) {
        console.log(`✓ ${n}  ${r.stdout.trim().replace(/\n/g, ' · ')}  (${r.durationMs}ms)`)
      } else {
        console.log(`✗ ${n}  exit ${r.exitCode}`)
        console.log(`    ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n    ')}`)
      }
    }
    return
  }

  // list
  if (Object.keys(hosts).length === 0) {
    console.log('no hosts configured. add one:')
    console.log('  uh host add prod ubuntu@203.0.113.10 --key ~/.ssh/id_ed25519')
    return
  }
  console.log(`config: ${cfgPath}`)
  for (const [name, h] of Object.entries(hosts)) {
    const t = h.user ? `${h.user}@${h.host}` : h.host
    console.log(`  ${name.padEnd(14)} ${t}${h.port ? `:${h.port}` : ''}${h.key ? `  key=${h.key}` : ''}`)
  }
  console.log('')
  console.log('remote commands are NOT sandboxed: they run on the host with your SSH identity.')
  console.log('read-only commands run freely; writes need --allow-remote-write.')
}

async function cmdDo(name?: string, rest: string[] = []): Promise<void> {
  const recipes = listRecipes()

  if (!name) {
    console.log('recipes:')
    for (const e of recipes) {
      const tag = e.source === 'user' ? '(user)' : ''
      console.log(`  ${e.recipe.name.padEnd(16)} ${e.recipe.description} ${tag}`)
    }
    if (recipes.length === 0) console.log('  (none)')
    console.log('')
    console.log('run one:  uh do <name> [--set key=value]')
    console.log('own it:   drop a .json into ~/.uh/recipes/ (same shape as the builtin ones)')
    return
  }

  const entry = loadRecipe(name)
  if (!entry) {
    fail(`no such recipe: ${name}. Available: ${recipes.map((r) => r.recipe.name).join(', ') || '(none)'}`)
  }

  const recipe = entry.recipe
  // --check：只跑验收，不叫模型。被打断之后再对一次账，不该再花一次钱。
  const checkOnly = rest.includes('--check') || rest.includes('--check-only')
  const cleanRest = rest.filter((r) => r !== '--check' && r !== '--check-only')
  const vars = resolveVars(recipe, collectVars(cleanRest))
  const task = renderTemplate(recipe.task.join('\n'), vars)

  console.log(`recipe: ${recipe.name}${entry.source === 'user' ? ' (user)' : ''}`)
  if (Object.keys(vars).length > 0) {
    console.log(`vars:   ${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join(', ')}`)
  }
  console.log('')

  let checkResults: Awaited<ReturnType<typeof runRecipeChecks>> = []
  let interrupted = false

  await withHarness(async (h) => {
    // 把「这一次跑的是哪个剧本、用了哪些变量」写进会话。
    // 没有这条，打断之后谁都说不清该拿哪份验收单来对——只能在命令行上重打一遍。
    h.note('recipe/started', {
      name: recipe.name,
      source: entry.source,
      vars,
      checks: (recipe.checks ?? []).length,
      task,
    })

    if (!checkOnly) {
      try {
        const out = await h.runTask({ task })
        // 中断不是异常：runTask 会正常返回，只是 stoppedBy 说明了原因。
        // 把它当成失败抛出去，就会连「已经写好的文件要不要验收」这一步也一起丢掉。
        interrupted = out.stoppedBy === 'interrupted'
        if (interrupted) {
          console.log('')
          console.log('--- stopped early ---')
          console.log(`  interrupted after ${out.steps} step(s) — nothing was rolled back.`)
          console.log('')
          console.log('  checking what is on disk anyway — the checks read real files, not the plan.')
        } else {
          console.log('')
          // 同 main：只把「自己写的」算交付物；只是出现了的另列一行，不给勾
          const own = out.artifacts.filter((a) => a.source !== 'snapshot')
          const seen = out.artifacts.filter((a) => a.source === 'snapshot')
          console.log(`--- deliverables (${own.length}) ---`)
          for (const a of own) {
            const rel = out.verifications.filter((v) => v.path === a.path)
            const ok = rel.length > 0 && rel.every((v) => v.result === 'pass')
            console.log(`  ${ok ? '✓' : '·'} ${a.path}  ${a.bytes} B  ${ok ? `${rel.length}/${rel.length}` : ''}`)
          }
          if (seen.length > 0) {
            console.log(`  (${seen.length} more appeared in the workspace, not written here)`)
          }
        }
      } catch (err) {
        // 打断不等于「这轮白跑了」：文件已经落盘，验收单看的正是磁盘上的结果。
        // 所以接着检查，而不是把已经存在的交付物丢在地上。
        interrupted = true
        console.log('')
        console.log(`--- stopped early ---`)
        console.log(`  ${err instanceof Error ? err.message : String(err)}`)
        console.log('')
        console.log('  checking what is on disk anyway — the checks read real files, not the plan.')
      }
    } else {
      console.log('--- re-checking only (no model run) ---')
    }

    if ((recipe.checks ?? []).length > 0) {
      console.log('')
      console.log('--- checks ---')
      checkResults = await runRecipeChecks(h, recipe.checks ?? [], vars, h.workspace)
      for (const c of checkResults) {
        const mark = c.result === 'pass' ? '✓' : c.result === 'error' ? '!' : '✗'
        console.log(`  ${mark} ${c.label}   ${c.detail}`)
      }
      h.note('recipe/checked', {
        name: recipe.name,
        passed: checkResults.filter((c) => c.result === 'pass').length,
        failed: checkResults.filter((c) => c.result !== 'pass').length,
        interrupted,
        detail: checkResults.map((c) => ({ label: c.label, result: c.result })),
      })
    }
  })

  const failed = checkResults.filter((c) => c.result !== 'pass')
  if (failed.length > 0) {
    console.log('')
    console.log(`${failed.length} check(s) did not pass — the deliverable is not accepted.`)
    process.exit(1)
  }
}

/**
 * 建一个技能骨架。
 *
 * 技能就是「一个目录 + 一份 SKILL.md」，但手写 frontmatter 很容易漏掉
 * description——漏了就变成列表里的一行无名条目。给个模板比写十条文档有用。
 */
function cmdSkill(sub: string | undefined, rest: string[]): void {
  if (sub === 'new' || sub === 'init') {
    const name = rest[0]
    if (!name) fail('usage: uh skill new <name> [--global]')
    const dir = rest.includes('--global')
      ? join(uhHome(), 'skills', name)
      : join(process.cwd(), '.uh', 'skills', name)
    const file = join(dir, 'SKILL.md')
    if (existsSync(file)) fail(`already exists: ${file}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, [
      '---',
      `name: ${name}`,
      'description: 一句话说清什么时候该用这个技能',
      '# allowed-tools: read_file, list_dir   # 留空表示不限制',
      '---',
      '',
      `# ${name}`,
      '',
      '什么时候用：写下触发条件，模型靠这段判断要不要读它。',
      '',
      '怎么做：把步骤写成可执行的动作，别写「理解需求」这种空话。',
      '',
    ].join('\n'), 'utf8')
    console.log(`created ${file}`)
    console.log('')
    console.log('edit it, then check it shows up:  uh plugin list')
    return
  }
  if (sub === 'list' || sub === undefined) {
    const skills = discoverSkills(process.cwd())
    if (!skills.length) {
      console.log('no skills found. make one:  uh skill new my-skill [--global]')
      return
    }
    for (const s of skills) {
      console.log(`${s.name.padEnd(24)} ${s.description || '(no description)'}`)
      console.log(`${''.padEnd(24)} ${s.path}`)
    }
    return
  }
  fail(`unknown skill subcommand: ${sub}\n\ntry: uh skill new <name> [--global]`)
}

/**
 * 一个 MCP server 暴露了什么。
 *
 * 只说 "2 tool(s)" 会让人疑惑：下面明明列了五条。因为提示模板和资源也各自
 * 变成一个可调用的工具，这三样得分开报，否则数字对不上、看着像 bug。
 */
function mcpCount(st: { tools?: number; prompts?: number; resources?: number }): string {
  const bits = [`${st.tools ?? 0} tool${(st.tools ?? 0) === 1 ? '' : 's'}`]
  if (st.prompts) bits.push(`${st.prompts} prompt${st.prompts === 1 ? '' : 's'}`)
  if (st.resources) bits.push(`${st.resources} resource${st.resources === 1 ? '' : 's'}`)
  return bits.join(' + ')
}

/**
 * 按终端宽度折行；拿不到宽度就按 100 列。
 *
 * 长描述本身是有用的信息（准入条件、返回什么、跑在哪），截到 100 字
 * 会让人以为模型也只拿到半句。这里只折行，不删字。
 */
function padText(text: string, indent = '      '): string {
  return wrapLines(text).join('\n' + indent)
}

/** 只算折行，不加缩进——调用方要自己控制每一行（首行也要缩进） */
function wrapLines(text: string): string[] {
  const width = Math.max(60, (process.stdout.columns ?? 100) - 10)
  const lines: string[] = []
  let cur = ''
  for (const w of text.split(' ')) {
    if (cur && cur.length + w.length + 1 > width) { lines.push(cur); cur = w } else cur = cur ? cur + ' ' + w : w
  }
  if (cur) lines.push(cur)
  // 中文没有空格，长句挤在一行会顶出边界；按列硬切
  const out: string[] = []
  for (const l of lines) {
    if (l.length <= width) { out.push(l); continue }
    for (let i = 0; i < l.length; i += width) out.push(l.slice(i, i + width))
  }
  return out
}

async function cmdMcp(sub?: string, rest: string[] = []): Promise<void> {
  if (sub === 'add') {
    const name = rest[0]
    const url = rest[1]
    const headerIdx = rest.indexOf('--header')
    const header = headerIdx >= 0 ? (rest[headerIdx + 1] ?? 'authorization') : null

    if (!name || !url) {
      fail('usage: uh mcp add <name> <url> [--header authorization]')
    }
    if (header && !url.startsWith('http')) {
      fail('--header is for HTTP servers only (url must start with http)')
    }

    let entry: Record<string, unknown> = url.startsWith('http') ? { url } : { command: url, args: rest.slice(2) }

    if (header) {
      // token 不回显、不进 shell history、文件 0600
      const raw = (await readSecret(`${header} value (input hidden): `)).trim()
      if (!raw) fail('empty value; nothing written')
      const value = raw.toLowerCase().startsWith('bearer ') || header.toLowerCase() !== 'authorization'
        ? raw
        : `Bearer ${raw}`
      entry = { ...entry, headers: { [header]: value } }
    }

    const res = upsertMcpServer(name, entry as never)
    console.log(`added ${res.name} → ${res.path} (mode 0600)`)
    console.log('verify with:  uh mcp test ' + res.name)
    return
  }

  if (sub === 'remove') {
    const name = rest[0]
    if (!name) fail('usage: uh mcp remove <name>')
    if (removeMcpServer(name)) console.log(`removed ${name}`)
    else fail(`no such server: ${name}`)
    return
  }

  if (sub === 'test') {
    const wanted = rest[0]
    const { servers } = loadMcpServers()
    const names = wanted ? [wanted] : Object.keys(servers)
    if (names.length === 0) fail('no MCP servers configured (see: uh mcp list)')

    for (const n of names) {
      const cfg = servers[n]
      if (!cfg) { fail(`no such server: ${n}`) }
      const reg = new McpRegistry()
      try {
        await reg.start({ [n]: cfg })
        const st = reg.status[0]
        if (!st) {
          console.log(`✗ ${n}  (no status returned)`)
        } else if (st.error) {
          console.log(`✗ ${n}  (${st.transport})`)
          console.log(`    ${st.error}`)
          if (/401|令牌|token|unauthor/i.test(st.error)) {
            console.log('    hint: the server needs a token —')
            console.log(`          uh mcp add ${n} <url> --header authorization`)
          }
        } else {
          console.log(`✓ ${n}  (${st.transport})  ${mcpCount(st)}`)
          // 描述整段打出来，不再截到 100 字。
          // 截图里那些「…（r」不是被服务端截断的——工具描述原样进了模型上下文，
          // 这里只是终端显示；但只给前半句，会让人以为模型也只拿到半句。
          const stub = '[MCP:' + n + '] '
          for (const t of reg.tools) {
            const body = (t.description ?? '').replace(/\s+/g, ' ').trim()
            // 前缀 `[MCP:unitai] ` 每个工具都重复，单独占一行，正文从同一列开始，
            // 扫一眼就能对上行。折行算的是「去掉前缀之后的正文」。
            const same = body.startsWith(stub)
            const text = same ? body.slice(stub.length) : body
            console.log(`    ${t.name}`)
            if (!body) continue
            if (same) console.log('      ' + stub.trimEnd())
            console.log(wrapLines(text).map((l) => '      ' + l).join('\n'))
          }
        }
      } finally {
        await reg.close()
      }
    }
    return
  }

  const { servers, sources } = loadMcpServers()

  if (sub === 'list' || sub === undefined) {
    if (sources.length === 0) {
      console.log('no MCP config found. Create one of:')
      console.log('  ~/.uh/mcp.json          (global)')
      console.log('  ./.uh/mcp.json          (this project)')
      console.log('')
      console.log('Format (same shape as Claude Desktop):')
      console.log(JSON.stringify({
        mcpServers: {
          filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'] },
          remote: { url: 'https://example.com/mcp', headers: { authorization: 'Bearer …' } },
        },
      }, null, 2))
      return
    }

    console.log(`config: ${sources.join(', ')}`)
    console.log('')
    await withHarness(async (h) => {
      await h.mcp.start(servers)
      for (const st of h.mcp.status) {
        const mark = st.error ? '✗' : '✓'
        console.log(`${mark} ${st.name}  (${st.transport})  ${st.error ?? mcpCount(st)}`)
      }
      if (!h.mcp.isEmpty) {
        console.log('')
        for (const t of h.mcp.tools) {
          console.log(`  ${t.name}`)
          if (t.description) console.log(`      ${t.description.slice(0, 110)}`)
        }
      }
      console.log('')
      console.log('note: MCP servers run outside the local sandbox — their calls are logged')
      console.log("      with isolation: 'none', not with the sandbox level above.")
    }, { record: false })
    return
  }

  fail(`unknown mcp command: ${sub}. Try: uh mcp list`)
}

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** 收 `--image <path>`（可重复）并读成 base64 */
function loadImages(): ImageInput[] {
  const out: ImageInput[] = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--image') continue
    const file = argv[i + 1]
    if (!file) fail('--image needs a path')
    const ext = (file.match(/\.[^.]+$/) ?? [''])[0].toLowerCase()
    const mediaType = IMAGE_TYPES[ext]
    if (!mediaType) fail(`unsupported image type: ${file} (png/jpg/webp/gif)`)
    try {
      const data = readFileSync(file).toString('base64')
      out.push({ path: file, mediaType: mediaType as string, data })
    } catch (err) {
      fail(`cannot read image ${file}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return out
}

/** 最近动过的那个 session（undo / checkpoints 都看它） */
function latestSessionDir(): { id: string; dir: string } | null {
  const store = new EventStore()
  for (const meta of store.list({ limit: 20 })) {
    const dir = store.sessionDir(meta.id)
    if (dir) return { id: meta.id, dir }
  }
  return null
}

/** `uh checkpoints` —— 列出最近一轮改了什么（它就是日志，不是另存的一份东西） */
function cmdCheckpoints(): void {
  const session = latestSessionDir()
  if (!session) { console.log('no sessions yet'); return }
  const events = readSessionEvents(session.dir)
  const { turn, edits } = editsForLastTurn(events)

  if (edits.length === 0) {
    console.log(`last turn in ${session.id} did not change any files`)
    return
  }
  if (isTurnUndone(session.dir, turn)) {
    console.log(`turn ${turn} of ${session.id} has already been undone`)
    return
  }
  console.log(`last turn in ${session.id} — ${edits.length} file(s), recorded as events:`)
  for (const e of edits) {
    const verb = e.before === null ? 'created' : e.after === null ? 'deleted' : 'modified'
    const size = e.afterSize ?? (e.after !== null ? Buffer.byteLength(e.after, 'utf8') : 0)
    const spilled = e.beforeRef || e.afterRef ? '  [content in blobs/]' : ''
    const note = isRestorable(e) ? spilled : e.binary ? '  [binary — undo will skip]' : '  [too large — undo will skip]'
    console.log(`  ${verb.padEnd(8)} ${e.path}  (${size} B)${note}`)
  }
  console.log('')
  console.log('undo this turn:  uh undo')
}

/** `uh undo` —— 照日志反着走一遍 */
function cmdUndo(_raw?: string): void {
  const session = latestSessionDir()
  if (!session) fail('no sessions yet — nothing to undo')
  const events = readSessionEvents(session.dir)
  const { turn, edits } = editsForLastTurn(events)
  if (edits.length === 0) fail(`the last turn in ${session.id} did not change any files`)
  if (isTurnUndone(session.dir, turn)) fail(`turn ${turn} of ${session.id} has already been undone`)

  // 回退写的是**这条会话当时的**目录；拿当前 cwd 去写，就是把改动泼到别的仓库
  const ws = new EventStore().get(session.id)?.workspace
  if (!ws) fail(`session ${session.id} did not record a workspace — cannot undo safely`)
  const result = applyUndo(ws, hydrateEdits(edits, session.dir))
  // 事件日志是 append-only，撤销状态单独记
  markTurnUndone(session.dir, turn)

  for (const p of result.restored) console.log(`  restored  ${p}`)
  for (const p of result.removed) console.log(`  removed   ${p}`)
  for (const s of result.skipped) console.log(`  skipped   ${s.path} — ${s.why}`)

  if (result.restored.length + result.removed.length === 0 && result.skipped.length > 0) {
    console.log('')
    console.log('nothing could be restored.')
  } else {
    console.log('')
    console.log(
      `${result.restored.length} restored, ${result.removed.length} removed` +
      (result.skipped.length ? `, ${result.skipped.length} skipped` : '') +
      ` — workspace: ${ws}`,
    )
    console.log('only writes made through the agent are recorded; edits from a shell command are not in the log.')
  }
}

/** `uh sessions [n]` —— 列会话（按日期倒序，要几条读几条） */
function cmdSessions(raw?: string): void {
  const limit = raw ? Number(raw) : 20
  const store = new EventStore()
  const metas = store.list({ limit: Number.isFinite(limit) ? limit : 20 })
  if (metas.length === 0) { console.log('no sessions yet'); return }
  console.log(`sessions (newest first, ${metas.length} shown)`)
  for (const m of metas) {
    const dir = store.sessionDir(m.id) ?? ''
    const where = dir.includes(`${sep}archived_sessions${sep}`) ? 'archived' : ''
    const when = localTime(m.updated_at || m.created_at)
    console.log(`  ${m.id}  ${when}  ${String(m.last_seq).padStart(4)} events  ${m.status.padEnd(6)} ${where}`)
  }
  console.log('')
  console.log('archive old ones:  uh session prune --older-than 30d [--dry-run]')
}

/** `uh session prune --older-than 30d` —— 归档，不是删除 */
function cmdSessionPrune(args: string[]): void {
  const i = args.indexOf('--older-than')
  const raw = i >= 0 ? args[i + 1] : undefined
  if (!raw) fail('usage: uh session prune --older-than <N>d [--dry-run]')
  const m = /^(\d+)d?$/.exec(raw as string)
  if (!m) fail(`could not read "${raw}" — expected something like 30d`)
  const days = Number(m[1])
  const dryRun = args.includes('--dry-run')

  const store = new EventStore()
  const res = store.prune({ olderThanDays: days, dryRun })
  if (res.moved.length === 0) {
    console.log(`nothing older than ${days}d — ${res.kept} session(s) kept`)
    return
  }
  console.log(`${dryRun ? 'would archive' : 'archived'} ${res.moved.length} session(s), ${res.kept} kept`)
  for (const id of res.moved.slice(0, 10)) console.log(`  ${id}`)
  if (res.moved.length > 10) console.log(`  ... and ${res.moved.length - 10} more`)
  if (dryRun) console.log('')
  if (dryRun) console.log('run again without --dry-run to move them')
  else console.log('')
  if (!dryRun) console.log('moved to archived_sessions/ — still readable by id, just not listed')
}

async function cmdRun(task?: string): Promise<void> {
  const cont = argv.includes('--continue')
  let resumeFrom: Message[] | undefined
  let contSid: string | undefined
  let turnIndex: number | undefined

  if (cont) {
    const st = latestResumable()
    if (!st) fail('no previous session to continue (run something first)')
    // rollout 优先：state.json 只在"整轮结束"时写，被打断的那一轮它没有。
    // latestResumable() 只是用来定位"上一个是哪条"，历史要从日志重放。
    resumeFrom = resumeMessages(st.sessionId) ?? st.messages
    contSid = st.sessionId
    // 轮次必须递增，且要和日志里已经有的轮数对得上
    try {
      const evs = new EventStore().read(st.sessionId)
      turnIndex = evs.filter((e) => e.kind === 'turn/start').length + 1
    } catch { turnIndex = undefined }
    const age = st.updatedAt.replace('T', ' ').slice(0, 19)
    console.log(`resuming ${st.sessionId} — ${st.messages.length} messages, last stopped by ${st.stoppedBy}, ${age}`)
    // 没给新指令时补一句，否则模型拿到一段历史不知道要干什么。
    // 注意是「空或纯空白」都算没给——`task` 可能是空串而不是 undefined。
    if (!task || !task.trim()) {
      task = 'Continue where you left off. Finish what remains, then verify your own work.'
    }
  }

  if (!task) {
    fail('usage: uh run "<task>" [--continue] [--model M] [--base-url U] [--api-key K] [--max-steps N] [--backend native|./x.mjs]')
  }
  const maxStepsRaw = flag('max-steps')
  const images = loadImages()

  await withHarness(async (h) => {
    console.log(`workspace: ${h.workspaceDir}`)
    console.log(`isolation: ${(h as unknown as { describeEnforcement: () => string }).describeEnforcement()}`)
    console.log('')
    const res = await h.runTask({
      task: task!,
      ...(resumeFrom ? { resumeFrom } : {}),
      ...(turnIndex ? { turnIndex } : {}),
      ...(images.length ? { images } : {}),
      ...(flag('provider') ? { provider: flag('provider')! } : {}),
      ...(flag('model') ? { model: flag('model')! } : {}),
      ...(flag('base-url') ? { baseUrl: flag('base-url')! } : {}),
      ...(flag('api-key') ? { apiKey: flag('api-key')! } : {}),
      ...(maxStepsRaw ? { maxSteps: Number(maxStepsRaw) } : {}),
      ...(argv.includes('--no-plan') ? { plan: false } : {}),
      ...(flag('max-context') ? { maxContextTokens: Number(flag('max-context')) } : {}),
      // 谁推进这次 run：native（默认）或一个 backend 模块。起跑前就校验形状，
      // 换个不合格的实现不会跑到一半才发现
      ...(flag('backend') ? { backend: flag('backend')! } : {}),
    })
    console.log('')
    console.log('--- answer ---')
    console.log(res.text || '(no text)')
    console.log('')

    // 交付物与断言：屏幕上要说清「到底落了什么盘」，而不是让人自己猜。
    //
    // 分两张单子：自己写的，和「跑的时候工作区里多出来的」。
    // 以前合成一张，于是隔壁会话、你自己手动存的文件都会被算成本次交付物——
    // 那条只写了 _fetch.py 的复现因此报了 16 个。合并显示是错的，不是丑。
    // 'exec' 也算自己的：那条命令是我们发起的，文件是它写出来的。
    // 只有 'snapshot'（跑的时候出现过、但不在任何一条命令的窗口里）不认领。
    const own = res.artifacts.filter((a) => a.source !== 'snapshot')
    const seen = res.artifacts.filter((a) => a.source === 'snapshot')

    if (own.length === 0) {
      console.log('--- deliverables ---')
      console.log('  (no files changed)')
    } else {
      console.log(`--- deliverables (${own.length}) ---`)
      let anyFail = false
      for (const a of own) {
        const vs = res.verifications.filter((v) => v.path === a.path)
        const passed = vs.filter((v) => v.result === 'pass').length
        const ok = passed === vs.length && vs.length > 0
        if (!ok) anyFail = true
        const size = a.bytes > 1024 ? `${(a.bytes / 1024).toFixed(1)} KB` : `${a.bytes} B`
        console.log(`  ${ok ? '✓' : '✗'} ${a.path.padEnd(28)} ${size.padStart(8)}  ${passed}/${vs.length}  sha256=${a.sha256.slice(0, 12)}`)
        for (const v of vs.filter((x) => x.result !== 'pass')) {
          console.log(`      FAILED: ${describeAssertion(v.assertion)} — ${JSON.stringify(v.detail).slice(0, 160)}`)
        }
      }
      if (anyFail) process.exitCode = 1
    }

    // 只报告存在、不认领归属：这些文件是哪来的（别的会话？你自己放的？）我们不知道，
    // 所以不给勾号、不算进交付物数，但它确实在工作区里，用户该知道。
    if (seen.length > 0) {
      console.log('')
      console.log(`--- also in the workspace (${seen.length}) ---`)
      console.log('  appeared during this run, not written by this session:')
      for (const a of seen.slice(0, 20)) console.log(`  · ${a.path}`)
      if (seen.length > 20) console.log(`  … and ${seen.length - 20} more`)
    }

    console.log('')
    console.log(`steps=${res.steps} tokens=${res.usage.total} stoppedBy=${res.stoppedBy}${res.compactions ? ` compactions=${res.compactions}` : ''}`)
    console.log(`session: ${h.sessionId ?? '(not recorded)'}`)
    if (res.stoppedBy === 'max-steps') process.exitCode = 2
    // 卡死（同一个动作反复失败）和「撞上限」是两件事，脚本要能分开
    if (res.stoppedBy === 'stuck') process.exitCode = 4
    // 预算停下不是成功：脚本拿它判断「跑完了」会得到错的结论，
    // 用 3 与步数超限区分开
    if (res.stoppedBy === 'budget') process.exitCode = 3
    if (res.stoppedBy === 'interrupted') {
      console.log('')
      console.log('interrupted. the session is saved and replayable.')
      console.log('pick it up with:  uh run --continue "what to do next"')
      process.exitCode = 130
    }
  }, {
    label: task!.slice(0, 60),
    onEvent: makePrinter(),
    ...(contSid ? { resumeSessionId: contSid } : {}),
  })
}

/** 不回显地读一行（API key 不该出现在终端回显或 shell 历史里） */
async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    // 管道输入：uh config set deepseek < key.txt
    const chunks: Buffer[] = []
    for await (const c of process.stdin) chunks.push(Buffer.from(c))
    // 文件里常见的 \r 和 BOM 都不属于 token；混进去同样会让请求失败
    return sanitizeSecret(Buffer.concat(chunks).toString('utf8'))
  }
  return await new Promise<string>((resolve) => {
    process.stdout.write(prompt)
    const stdin = process.stdin
    stdin.setRawMode?.(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    let buf = ''
    const finish = (v: string) => {
      stdin.setRawMode?.(false)
      stdin.pause()
      stdin.removeListener('data', onData)
      process.stdout.write('\n')
      resolve(sanitizeSecret(v))
    }
    // raw mode 下方向键会以 ESC 开头的转义序列送进来（按一次「上」是 \x1b[A）。
    // 不认出来就会把这三个字节存进 key 里，之后每个请求都因为 header 里有控制字符
    // 而失败，用户看到的只是一句 "fetch failed"——查半天查不到 key 是脏的。
    let esc = 0   // 0=普通 1=刚见到 ESC 2=在 CSI 序列里
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (esc === 1) {
          if (c === '[' || c === 'O') { esc = 2; continue }
          // 不是 CSI（比如 Alt+某键），整个丢掉
          esc = 0
          continue
        }
        if (esc === 2) {
          // CSI 的终止字节在 0x40–0x7E 之间；参数字节继续吞掉
          if (c >= '\x40' && c <= '\x7e') esc = 0
          continue
        }
        if (c === '\x1b') { esc = 1; continue }
        if (c === '\r' || c === '\n') return finish(buf)
        if (c === '\u0003') { process.stdout.write('\n'); process.exit(130) }
        if (c === '\u007f' || c === '\b') { buf = buf.slice(0, -1); continue }
        // 其余控制字符一律忽略：它们不可能属于一个 token，
        // 留下来只会让后面某次请求以看不懂的方式失败
        if (c < '\x20' && c !== '\t') continue
        buf += c
      }
    }
    stdin.on('data', onData)
  })
}

async function cmdProvider(sub?: string): Promise<void> {
  const cfg = readConfig()
  const rows: Array<{ id: string; label: string; proto: string; key: string; model: string; note: string }> = []

  for (const def of PROVIDERS) {
    const key = apiKeyFor(def)
    let model = cfg.providers[def.id]?.model ?? ''
    let note = ''
    if (def.local) {
      const models = await listModels(def, undefined)
      if (models.length) {
        note = 'running'
        model = model || models[0] || ''
      } else {
        note = 'not running'
      }
    } else if (key) {
      const models = await listModels(def, key)
      if (models.length) {
        model = model || models[0] || ''
        note = `${models.length} models`
      } else {
        note = 'key set, models unreachable'
      }
    } else {
      note = def.keysUrl ? 'no key' : ''
    }
    rows.push({
      id: def.id,
      label: def.label,
      proto: def.protocol,
      key: def.local ? '—' : maskKey(key),
      model: model || '—',
      note,
    })
  }

  const def = cfg.defaultProvider
  console.log(`config: ${configPath()}${def ? `  default: ${def}` : ''}`)
  console.log('')
  const w = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s.padEnd(n))
  console.log(`  ${w('id', 13)}${w('provider', 22)}${w('key', 14)}${w('model', 26)}state`)
  for (const r of rows) {
    const isDefault = r.id === def ? ' ←default' : ''
    console.log(`  ${w(r.id, 13)}${w(r.label, 22)}${w(r.key, 14)}${w(r.model, 26)}${r.note}${isDefault}`)
  }
  console.log('')
  console.log('  uh config set <id>          store an API key (hidden input)')
  console.log('  uh config use <id>          make it the default')
  console.log('  uh run --provider <id> "…"  one-off override')
  void sub
}

async function cmdConfig(sub?: string, arg?: string, value?: string): Promise<void> {
  if (!sub || sub === 'show') {
    const cfg = readConfig()
    console.log(configPath())
    console.log(`default: ${cfg.defaultProvider ?? '(auto)'}`)
    const ids = Object.keys(cfg.providers)
    if (ids.length === 0) console.log('no providers configured')
    for (const id of ids) {
      const e = cfg.providers[id] as { apiKey?: string; model?: string; baseUrl?: string }
      console.log(`  ${id}: key=${maskKey(e.apiKey)} model=${e.model ?? '(auto)'}${e.baseUrl ? ` baseUrl=${e.baseUrl}` : ''}`)
    }
    return
  }

  if (sub === 'use') {
    if (!arg) fail('usage: uh config use <provider-id>')
    if (!findProvider(arg!)) fail(`unknown provider: ${arg}`)
    setDefaultProvider(arg!)
    console.log(`default provider: ${arg}`)
    return
  }

  if (sub === 'unset') {
    if (!arg) fail('usage: uh config unset <provider-id>')
    console.log(unsetProvider(arg!) ? `removed ${arg}` : `${arg} was not configured`)
    return
  }

  if (sub === 'set') {
    if (!arg) {
      fail(
        'usage: uh config set <provider-id>[.model|.baseUrl]\n' +
        '       uh config set deepseek          (prompts for the key)',
      )
    }
    const [id, field] = arg!.split('.')
    if (!findProvider(id!)) fail(`unknown provider: ${id}\nKnown: ${PROVIDERS.map((p) => p.id).join(', ')}`)

    if (field === 'model') {
      if (!value) fail('usage: uh config set <id>.model <model-name>')
      setProviderEntry(id!, { model: value! })
      console.log(`${id}.model = ${value}`)
      return
    }
    if (field === 'baseUrl') {
      if (!value) fail('usage: uh config set <id>.baseUrl <url>')
      setProviderEntry(id!, { baseUrl: value! })
      console.log(`${id}.baseUrl = ${value}`)
      return
    }

    const key = value ?? (await readSecret(`API key for ${id} (input hidden): `))
    if (!key) fail('empty key, nothing stored')
    setProviderEntry(id!, { apiKey: key })
    console.log(`stored key for ${id}: ${maskKey(key)}  → ${configPath()}`)
    return
  }

  fail(`unknown config command: ${sub}`)
}

async function cmdSession(sub?: string, id?: string): Promise<void> {
  const store = new EventStore()

  if (sub === 'list' || sub === undefined) {
    const rows = store.list()
    if (rows.length === 0) {
      console.log('no sessions yet (run something that executes, e.g. `uh sandbox check`)')
      return
    }
    console.log('ID                              CREATED                 EVENTS  STATUS')
    for (const m of rows.slice(0, 30)) {
      const c = localTime(m.created_at)
      console.log(`${m.id.padEnd(31)} ${c.padEnd(23)} ${String(m.last_seq).padStart(6)}  ${m.status}`)
    }
    return
  }

  if (sub === 'show') {
    if (!id) fail('usage: uh session show <session-id>')
    const meta = store.get(id)
    if (!meta) fail(`session not found: ${id}`)
    const evs = store.read(id)
    console.log(`${meta.id}  ${meta.status}  ${localTime(meta.created_at)}`)
    console.log(`workspace: ${meta.workspace}`)
    console.log(`${evs.length} events`)
    console.log('')
    for (const e of evs) {
      const p = JSON.stringify(e.payload)
      const brief = p.length > 96 ? p.slice(0, 93) + '...' : p
      console.log(`#${String(e.seq).padStart(3)}  ${e.kind.padEnd(22)} ${e.source.padEnd(12)} ${brief}`)
    }
    return
  }

  if (sub === 'replay') {
    if (!id) fail('usage: uh session replay <session-id>')
    const meta = store.get(id)
    if (!meta) fail(`session not found: ${id}`)
    const verifications = store.read(id, { kinds: ['verification/asserted'] })
    if (verifications.length === 0) fail(`no verification/asserted events in ${id}`)

    // 回放：重新执行断言并比对，不重跑有副作用的钩子（docs/event-model.md §4.3）
    await withHarness(async (h) => {
      let same = 0
      let diff = 0
      for (const ev of verifications) {
        const a = ev.payload.assertion as { kind?: string; name?: string; argv?: string[]; expect?: string }
        if (a?.kind !== 'sandbox-probe' || !a.argv) {
          console.log(`SKIP  ${ev.id} (unsupported assertion kind: ${String(a?.kind)})`)
          continue
        }
        let got: 'ok' | 'deny'
        try {
          const r = await h.exec({ argv: a.argv as [string, ...string[]], timeoutMs: 8000 })
          got = r.exitCode === 0 ? 'ok' : 'deny'
        } catch {
          got = 'deny'
        }
        const recorded = ev.payload.result === 'pass' ? a.expect : (ev.payload.detail as { got?: string })?.got
        const match = got === recorded || got === a.expect
        if (match) same++
        else diff++
        console.log(`${match ? 'SAME' : 'DIFF'}  ${a.name ?? ev.id}  recorded=${String(recorded)} now=${got}`)
      }
      console.log('')
      console.log(`${same} reproduced, ${diff} diverged`)
      if (diff > 0) process.exitCode = 1
    }, { record: false })
    return
  }

  fail(`unknown session subcommand: ${sub}`)
}

function cmdHelp(): void {
  console.log(`uh ${VERSION} — a local coding agent

Usage:
  uh                        interactive terminal (type the task, watch it work)
  uh chat                   same thing, explicit
  uh run "<task>"           run a single task with the model agent (sandboxed)
  uh host [list|add|test]   manage remote hosts (ssh targets, key paths only)
  uh sessions [n]           list recent sessions (newest first)

  uh worktrees             every uh tree still hanging around in this repo, and whose it is
  uh worktrees --json      same, for scripts
  uh worktrees --prune     drop git's records for trees whose directory is already gone
                           (does not touch real directories or branches)
  uh session prune --older-than 30d [--dry-run]
                            archive old sessions (moved, not deleted)
  uh checkpoints            what the last turn changed
  uh undo [n]               rewind the workspace n runs (default 1)
  uh run --continue [task]  resume the previous session instead of starting over
  uh run "..." --image f    attach an image (png/jpg/webp/gif) to the task
  --yes / --no-ask          approve every dangerous action / refuse them all
                            (default: ask when a terminal is attached, refuse otherwise)
  uh do [name]              run a recipe: fixed task, then our own acceptance checks
  uh serve [--port N] [--force] [--lan]
                            --lan binds every interface (phone/tablet): a token is
                            generated into $UH_HOME/serve-token and printed as a URL
                            local web UI (default 127.0.0.1:7878);
                            --force takes the port back from a previous
                            uh serve (use it after rebuilding the UI)
  uh acp                    speak ACP over stdio (for editors: Zed, JetBrains, …)
  uh a2a [--port N] [--host H] [--token T] [--public-url U]
                            expose this workspace as an A2A agent (default 127.0.0.1:9300)
  uh desktop [--force]      same, and open it in your browser
  uh mcp list               show MCP servers and the tools they expose
  uh mcp add <name> <url>   add an HTTP MCP server (token asked, hidden)
  uh mcp add <name> <cmd> [args...]
                            add a stdio MCP server, e.g.
                            uh mcp add fs npx -y @modelcontextprotocol/server-filesystem ~
  uh skill new <name> [--global]
                            scaffold a SKILL.md (project .uh/skills or $UH_HOME/skills)
  uh skill list             what the agent can already load
  uh mcp test [name]        handshake check, with a readable failure
  uh mcp remove <name>      drop a server from ~/.uh/mcp.json
  uh exec -- <cmd>          run one command inside the sandbox (debugging)
  uh exec --host <h> -- <c> run one command on a remote host (read-only by default)
  uh provider list          supported providers, keys, live models
  uh config set <id>        store an API key (hidden input); .model / .baseUrl
  uh config use <id>        set the default provider
  uh config show            show config (keys masked)
  uh doctor                 show platform, sandbox isolation, plugins
  uh plugin list            list plugins found on disk
  uh phone status           is a phone reachable? (adb / hdc / WebDriverAgent, and
                            exactly what to install or pair if not)
  uh tool <name>            run a tool registered by a plugin
  uh sandbox check          prove the sandbox actually blocks what it claims
  uh session list           recent sessions (append-only event log)
  uh session show <id>      print a session's events
  uh session replay <id>    re-run recorded assertions and compare results
  uh --version              print version

Environment:
  UH_PLUGIN_DIR   colon-separated plugin roots (default: ~/.uh/plugins, ./.uh/plugins)
  UH_LOG_LEVEL    debug | info | warn | error | silent

Sandbox:
  Isolated exec requires landlock / bwrap / seatbelt. If none is available the
  effective level is "path-guard" and exec is refused unless --allow-unconfined.

  --allow-unconfined   run without isolation (explicit risk acceptance)
  --no-home            make $HOME unreadable to sandboxed commands (breaks git/npm/pip)
  --no-net             block TCP inside the sandbox (landlock ABI >= 4)
`)
}

async function main(): Promise<void> {
  // 内置技能：终端这条路也要装上，不然 `uh run` 和网页端看到的是两套技能
  try { syncBuiltinSkills() } catch { /* 装不进去不影响主流程 */ }
  switch (cmd) {
    case '--version': case '-v': case 'version':
      console.log(VERSION); return
    case 'doctor':
      await cmdDoctor(); return
    case 'skill':
      cmdSkill(argv[1], argv.slice(2)); return
    case 'pair':
      await cmdPair(argv.slice(1)); return
    case 'devices':
      cmdDevices(); return
    case 'unpair': {
      const gone = revokeDevice(String(argv[1] || ''))
      console.log(gone ? `撤销了 ${gone.name}（${gone.id}）` : `没找到 ${argv[1] || '（没给名字）'}`)
      return
    }
    case 'phone':
      await cmdPhone(argv[1], argv.slice(2)); return
    case 'plugin':
      await cmdPlugin(argv[1]); return
    case 'tool':
      await cmdTool(argv[1], argv.slice(2)); return
    case 'sandbox':
      await cmdSandbox(argv[1]); return
    case 'session':
      if (argv[1] === 'prune') { cmdSessionPrune(argv.slice(1)); return }
      await cmdSession(argv[1], argv[2]); return
    case 'provider':
      await cmdProvider(argv[1]); return
    case 'config':
      await cmdConfig(argv[1], argv[2], argv[3]); return
    case 'serve': {
      const port = Number(flag('port') ?? 7878)
      // --force：端口被上一版自己占着时接管它。改了代码还要记得先找进程杀，
      // 是这种事里最容易忘的一步，而忘了的表现就是「桌面端还是旧的」
      const hostIdx = argv.indexOf('--host')
      const lan = argv.includes('--lan')
      const host = hostIdx > 0 ? argv[hostIdx + 1] : (lan ? '0.0.0.0' : undefined)
      const wsFlag = flag('workspace')
      const { srv, replaced } = await startServerOrRestart({
        port, ...(host ? { host } : {}), force: argv.includes('--force'),
        // --workspace 要真的生效：它决定左栏从哪个项目开始、技能从哪几个根扫
        ...(wsFlag ? { workspace: wsFlag.replace(/^~(?=\/)/, os.homedir()) } : {}),
      })
      if (replaced) console.log(`stopped the previous UnitHarness on port ${port} (pid ${replaced.pid})`)
      console.log(`UnitHarness UI  ${srv.url}`)
      if (host && host !== '127.0.0.1' && host !== 'localhost') {
        // 非本机监听 = 谁能连上这个端口谁就能指挥这个 agent，所以带了口令。
        // 手机第一步是拿这个地址打开一次，之后浏览器会记住（cookie），
        // 「添加到主屏幕」出来的图标再打开就不用再带 ?t=
        const token = (() => {
          try { return readFileSync(join(uhHome(), 'serve-token'), 'utf8').trim() } catch { return '' }
        })()
        const addrs = lanAddresses()
        console.log('')
        console.log('  手机 / 平板打开（同一 Wi-Fi，或先连上 Tailscale）：')
        if (addrs.length === 0) console.log(`    http://<这台机器的IP>:${port}/?t=${token}`)
        for (const a of addrs) console.log(`    http://${a}:${port}/?t=${token}`)
        console.log('  口令也只写在这里：' + join(uhHome(), 'serve-token'))
        console.log('  第一次打开会把口令记成 cookie；之后在浏览器菜单里选「添加到主屏幕」即可。')
        console.log(dim2('  只给手机用、不想占端口？用 Tailscale：tailscale serve --bg ' + port))
        console.log('')
      }
      console.log('press Ctrl+C to stop')
      return
    }
    case 'acp': {
      // stdio JSON-RPC：编辑器把我们当子进程起，所以这里绝不能往 stdout 写别的
      const acp = startAcp({ version: VERSION, cwd: process.cwd() })
      await new Promise<void>((resolve) => {
        const done = () => { acp.stop(); resolve() }
        process.once('SIGINT', done)
        process.once('SIGTERM', done)
        process.stdin.once('end', done)
      })
      return
    }
    case 'a2a': {
      // 默认只听 127.0.0.1：把 agent 暴露到公网是用户的决定，不该是默认行为
      const host = flag('host') ?? '127.0.0.1'
      const port = Number(flag('port') ?? 9300)
      const token = flag('token') ?? process.env.UH_A2A_TOKEN
      const publicUrl = flag('public-url')
      const srv = await startA2A({
        host, port,
        version: VERSION,
        workspace: process.cwd(),
        ...(token ? { authToken: token } : {}),
        ...(publicUrl ? { publicUrl } : {}),
        ...(flag('max-seconds') ? { maxSeconds: Number(flag('max-seconds')) } : {}),
      })
      const addr = srv.address()
      const shown = typeof addr === 'object' && addr ? `${addr.address}:${addr.port}` : `${host}:${port}`
      console.log(`A2A agent listening on http://${shown}`)
      console.log(`  agent card:  http://${shown}/.well-known/agent-card.json`)
      console.log(`  json-rpc:    POST http://${shown}/   (SendMessage / GetTask / CancelTask / ListTasks)`)
      console.log(`  rest:        POST http://${shown}/message:send`)
      console.log(token ? '  auth:        bearer token required' : '  auth:        none (loopback only)')
      console.log('press Ctrl+C to stop')
      await new Promise<void>((resolve) => {
        const stop = () => { void srv.stop().then(() => resolve()) }
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
      })
      return
    }
    case 'desktop': {
      const port = Number(flag('port') ?? 7878)
      const { srv, replaced } = await startServerOrRestart({ port, force: argv.includes('--force') })
      if (replaced) console.log(`stopped the previous UnitHarness on port ${port} (pid ${replaced.pid})`)
      const opened = openBrowser(srv.url)
      console.log(`UnitHarness UI  ${srv.url}${opened ? '  (opened in your browser)' : ''}`)
      console.log('press Ctrl+C to stop')
      return
    }
    case 'host':
      await cmdHost(argv[1], argv.slice(2)); return
    case 'do':
      await cmdDo(argv[1], argv.slice(2)); return
    case 'mcp':
      await cmdMcp(argv[1], argv.slice(2)); return
    case 'exec':
      await cmdExec(argv.slice(1)); return
    case 'sessions':
      cmdSessions(argv[1]); return
    case 'worktrees':
      cmdWorktrees(argv.slice(1)); return
    case 'checkpoints':
      cmdCheckpoints(); return
    case 'undo':
      cmdUndo(argv[1]); return
    case 'run':
      await cmdRun(argv.slice(1).filter((a) => !a.startsWith('--') && !isFlagValue(a)).join(' ')); return
    // 交互式终端：直接 `uh` 回车也该进这里，而不是打一页帮助就退出
    case 'chat': case 'tui':
      await runTui(); return
    case 'help': case '--help': case '-h':
      // 在真终端里敲 `uh help` 是要看用法；但 `uh` 一个参数都不给时，
      // 人想要的是「开始干活」——所以零参数 + TTY 进交互模式。
      if (argv.length === 0 && process.stdin.isTTY) { await runTui(); return }
      cmdHelp(); return
    default:
      fail(`unknown command: ${cmd}\n\ntry: uh help`)
  }
}

main().catch((e: unknown) => {
  // 打印错误本身，不甩堆栈：用户看到的应该是能照做的指引，不是我们的调用栈
  const msg = e instanceof Error ? e.message : String(e)
  console.error(msg)
  if (process.env.UH_DEBUG === '1' && e instanceof Error && e.stack) {
    console.error('')
    console.error(e.stack)
  }
  process.exit(1)
})
