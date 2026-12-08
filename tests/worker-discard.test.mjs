/**
 * POST /api/worker-discard：从界面上丢掉一个 worker 的树。
 *
 * 破坏性动作，所以验四件事：
 *  1. 删得干净（worktree list 里没有它了、分支也没了）；
 *  2. 不碰别的树、更不碰主工作区；
 *  3. 坏输入在碰到 git 之前就被拒；
 *  4. 删之前把「原来有几个文件改动」记进日志——分支没了之后，只有日志还记得。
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

function startMock(tasks) {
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
                tool_calls: [{ id: 'c1', type: 'function', function: { name: 'dispatch_agents', arguments: JSON.stringify({ tasks }) } }],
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

function runCli(args, env, cwd) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, ...(cwd ? { cwd } : {}) })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (code) => resolve({ code, out, err }))
  })
}

async function waitUp(port) {
  for (let i = 0; i < 200; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/info`)
      if (r.ok) return
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error('serve did not come up')
}

test('丢弃一个 worker：树和分支都没了，别的不动，日志留一句', async () => {
  const home = mkdtempSync(join(tmpdir(), 'uh-wdis-'))
  const repo = join(home, 'work')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 't@e.com'])
  git(repo, ['config', 'user.name', 't'])
  writeFileSync(join(repo, 'parser.ts'), 'export const parse = (s) => s\n', 'utf8')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'init'])

  const mock = startMock([
    { agent: 'claude', task: 'change the parser' },
    { agent: 'claude', task: 'add tests' },
  ])
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  const mockPort = mock.address().port

  let server = null
  try {
    const run = await runCli(
      ['run', 'split it', '--base-url', `http://127.0.0.1:${mockPort}/v1`, '--model', 'mock',
        '--max-steps', '3', '--allow-unconfined', '--yes'],
      { UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok' },
      repo,
    )
    assert.equal(run.code, 0, run.out + run.err)

    const branches = git(repo, ['branch', '--list', 'uh/*']).split('\n')
      .map((l) => l.replace(/^[*+\s]+/, '').trim()).filter(Boolean)
    assert.equal(branches.length, 2)
    const [doomed, keeper] = branches

    let sid = ''
    let evPath = ''
    ;(function walk(d, depth) {
      if (sid || depth > 5) return
      let entries = []
      try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const p = join(d, e.name)
        if (e.isDirectory() && e.name.startsWith('ses_') && existsSync(join(p, 'events.jsonl'))) { sid = e.name; evPath = join(p, 'events.jsonl'); return }
        if (e.isDirectory()) walk(p, depth + 1)
      }
    })(join(home, 'sessions'), 0)
    assert.ok(sid, 'session id found')

    const port = 8350 + Math.floor(Math.random() * 30)   // 避开 settings(79xx) 那一段
    server = spawn(process.execPath, [CLI, 'serve', '--port', String(port), '--host', '127.0.0.1'], {
      env: { ...process.env, UH_HOME: home, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await waitUp(port)

    const post = (payload) => fetch(`http://127.0.0.1:${port}/api/worker-discard`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })

    // 坏输入：碰到 git 之前就该拒
    assert.equal((await post({ session: sid, branch: 'main' })).status, 400)
    assert.equal((await post({ session: sid, branch: 'uh/../../etc' })).status, 400)
    assert.equal((await post({ branch: doomed })).status, 400, 'session is required')

    // 不存在的分支：409，说人话
    const ghost = await post({ session: sid, branch: 'uh/nope' })
    assert.equal(ghost.status, 409)
    assert.match(String((await ghost.json()).error), /没找到/)

    const ok = await post({ session: sid, branch: doomed })
    assert.equal(ok.status, 200, JSON.stringify(await ok.clone().json()))
    const res = await ok.json()
    assert.equal(res.ok, true)
    assert.ok(res.changed >= 1, 'it says how much was thrown away')

    // 树没了、分支没了、另一棵还在
    assert.ok(!existsSync(res.removed), 'worktree directory is gone')
    const left = git(repo, ['branch', '--list', 'uh/*']).split('\n')
      .map((l) => l.replace(/^[*+\s]+/, '').trim()).filter(Boolean)
    assert.deepEqual(left, [keeper], 'only the discarded branch is gone')
    assert.ok(!git(repo, ['worktree', 'list', '--porcelain']).includes(doomed))
    assert.ok(git(repo, ['worktree', 'list', '--porcelain']).includes(keeper), 'the other tree is untouched')

    // 主分支与工作区文件没被动
    assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'master')
    assert.ok(existsSync(join(repo, 'parser.ts')))

    // 日志里留了一句：分支没了之后，这是唯一还记得的地方
    const evs = readFileSync(evPath, 'utf8')
      .trim().split('\n').map((l) => JSON.parse(l))
    const gone = evs.filter((e) => e.kind === 'worker/discarded')
    assert.equal(gone.length, 1)
    assert.equal(gone[0].payload.branch, doomed)
    assert.ok(gone[0].payload.changed >= 1)
  } finally {
    mock.close()
    server?.kill('SIGKILL')
  }
})
