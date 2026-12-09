/**
 * Stop：停的是「这一轮」，包括它派出去的 worker。
 *
 * 真机上踩过一次：看着屏幕上 15 分钟没动静，实际上是一个 dsh 在慢慢改，
 * 点 Stop 之后如果不杀子进程，token 还在烧，人却以为停了。
 * 这条测试盯的就是：Stop 之后 **worker 的子进程真的不在了**，
 * 树和分支留着（半成品也是证据），事件里写明是被打断的。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CLI = join(process.cwd(), 'dist', 'uh.cjs')
const FAKE_CLAUDE = join(process.cwd(), 'tests', 'fixtures', 'bin', 'claude')

function git(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
}

/** 第一次问就派活，之后什么都不说（worker 会 sleep 5s，够我们按 Stop） */
function startMock() {
  return http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (!body) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return }
      const parsed = JSON.parse(body)
      const hadTool = (parsed.messages ?? []).some((m) => m.role === 'tool')
      const payload = hadTool
        ? { model: 'mock', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 2 } }
        : {
            model: 'mock',
            choices: [{
              message: {
                role: 'assistant', content: '',
                tool_calls: [{
                  id: 'c1', type: 'function',
                  function: {
                    name: 'dispatch_agents',
                    arguments: JSON.stringify({ tasks: [{ agent: 'claude', task: 'slow change' }] }),
                  },
                }],
              },
              finish_reason: 'tool_calls',
            }],
            usage: { total_tokens: 2 },
          }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    })
  })
}

async function waitUp(port, ms = 30000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/info`)).ok) return } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 120))
  }
  throw new Error('serve did not come up')
}

/** 还在跑的假 claude（按 cmdline 找，不靠 pid 传递） */
function fakeClaudeRunning() {
  try {
    const out = execFileSync('pgrep', ['-af', FAKE_CLAUDE], { encoding: 'utf8' })
    return out.split('\n').filter((l) => l.trim() && !l.includes('pgrep')).length > 0
  } catch { return false }
}

function findSession(home) {
  let sid = ''
  let evPath = ''
  ;(function walk(d, depth) {
    if (sid || depth > 5) return
    let entries = []
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(d, e.name)
      if (!e.isDirectory()) continue
      if (e.name.startsWith('ses_') && existsSync(join(p, 'events.jsonl'))) { sid = e.name; evPath = join(p, 'events.jsonl'); return }
      walk(p, depth + 1)
    }
  })(join(home, 'sessions'), 0)
  return { sid, evPath }
}

test('Stop 之后 worker 的子进程要真的不在，树和分支留着', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'uh-stop-'))
  const repo = join(home, 'work')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 't@e.com'])
  git(repo, ['config', 'user.name', 't'])
  writeFileSync(join(repo, 'parser.ts'), 'export const parse = (s) => s\n', 'utf8')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'init'])

  const mock = startMock()
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  const mockPort = mock.address().port

  const port = 8440 + Math.floor(Math.random() * 20)
  const server = spawn(process.execPath, [CLI, 'serve', '--port', String(port), '--host', '127.0.0.1'], {
    env: {
      ...process.env, UH_HOME: home, NO_COLOR: '1',
      UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'slow',
      UH_TEST_URL: `http://127.0.0.1:${mockPort}/v1`,
    },
    cwd: repo,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let srvErr = ''
  server.stderr.on('data', (d) => (srvErr += d))
  server.stdout.on('data', (d) => (srvErr += d))
  t.after(() => { server.kill('SIGKILL'); mock.close() })
  await waitUp(port)

  // 第一次 run 会 428：serve 的默认 provider 没配。绕过它——直接在别的会话里跑，
  // 所以这里先写一个最小 provider 配置。
  const cfgPath = join(home, 'config.json')
  writeFileSync(cfgPath, JSON.stringify({
    defaultProvider: 'deepseek',
    // 这条测试测的是 Stop，不是审批门：让它一路放行
    approval: 'allow',
    providers: { deepseek: { model: 'mock', apiKey: 'x', baseUrl: `http://127.0.0.1:${mockPort}/v1` } },
  }), 'utf8')

  const start = await fetch(`http://127.0.0.1:${port}/api/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: 'delegate the slow change', maxSteps: 3 }),
  }).then((r) => r.json())
  assert.ok(start.sessionId, JSON.stringify(start))

  // 等 worker 真的起来了：分支出现 = 树已经建好、子进程已经在跑
  let branch = ''
  for (let i = 0; i < 100 && !branch; i++) {
    await new Promise((r) => setTimeout(r, 100))
    branch = git(repo, ['branch', '--list', 'uh/*']).split('\n').map((l) => l.replace(/^[*+\s]+/, '')).filter(Boolean)[0] ?? ''
  }
  if (!branch) {
    const { evPath } = findSession(home)
    const evs = existsSync(evPath) ? readFileSync(evPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
    const tail = evs.slice(-6).map((e) => e.kind + ' ' + JSON.stringify(e.payload).slice(0, 160)).join('\n')
    assert.fail('no branch\n--- events ---\n' + tail + '\n--- serve ---\n' + srvErr.slice(-1200))
  }
  assert.equal(fakeClaudeRunning(), true, 'the fake worker is alive before stop')

  const stop = await fetch(`http://127.0.0.1:${port}/api/stop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: start.sessionId }),
  }).then((r) => r.json())
  assert.equal(stop.ok, true)

  // 给它一点时间收尾，然后必须真的没人还在跑
  let alive = true
  for (let i = 0; i < 40 && alive; i++) {
    await new Promise((r) => setTimeout(r, 100))
    alive = fakeClaudeRunning()
  }
  assert.equal(alive, false, 'stop must kill the worker child, not just the brain')

  // 半成品也是证据：树和分支都留着，等人决定合还是丢
  assert.equal(git(repo, ['branch', '--list', 'uh/*']).trim().length > 0, true, 'branch kept')
  const trees = git(repo, ['worktree', 'list', '--porcelain'])
  assert.match(trees, /uh\//, 'worktree kept')

  const { evPath } = findSession(home)
  const evs = readFileSync(evPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  // 被打断这件事要落在事件里，而不是只在屏幕上一闪
  const finished = evs.filter((e) => e.kind === 'agent/finished')
  assert.ok(finished.length >= 1, 'the interrupted worker is recorded')
  assert.match(JSON.stringify(finished.map((e) => e.payload)), /interrupt|cancel|abort|E_WORKER/i)
})
