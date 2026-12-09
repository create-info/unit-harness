/**
 * /api/worker-diff：界面上点一个 worker，能看到它那棵树里的全部改动。
 *
 * 两个容易做错、也正好是这条测试盯着的点：
 *  1. worker 的改动是**未提交**的，按分支尖端 diff 永远是空的；
 *  2. 分支名来自事件，不能直接拼进命令——白名单 + 参数数组，别给 shell 任何机会。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, existsSync, writeFileSync, rmSync, unlinkSync } from 'node:fs'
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

test('能看一个 worker 分支的全部改动；坏分支名被拒', async () => {
  const home = mkdtempSync(join(tmpdir(), 'uh-wdiff-'))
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
  const port = mock.address().port

  try {
    const run = await runCli(
      ['run', 'split it', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'mock',
        '--max-steps', '3', '--allow-unconfined', '--yes'],
      { UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_TOUCH: 'parser.ts' },
      repo,
    )
    assert.equal(run.code, 0, run.out + run.err)

    // `git branch` 会给「已签出到某个 worktree」的分支加 '+ ' 前缀，去掉再当分支名用
    const branches = git(repo, ['branch', '--list', 'uh/*']).split('\n')
      .map((l) => l.replace(/^[*+\s]+/, '').trim()).filter(Boolean)
    assert.equal(branches.length, 2)

    // 找会话 id
    let sid = ''
    ;(function walk(d, depth) {
      if (sid || depth > 5) return
      let entries = []
      try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const p = join(d, e.name)
        if (e.isDirectory() && e.name.startsWith('ses_') && existsSync(join(p, 'events.jsonl'))) { sid = e.name; return }
        if (e.isDirectory()) walk(p, depth + 1)
      }
    })(join(home, 'sessions'), 0)
    assert.ok(sid, 'session id found')

    // 端口要避开别的测试文件用的段：settings 用 7911–7991，serve-remote 用 7930–7970，
    // 撞上就会有一个 serve 绑不上，那边的 5 条测试一起红（吃过一次）
    const servePort = 8310 + Math.floor(Math.random() * 30)
    const server = spawn(process.execPath, [CLI, 'serve', '--port', String(servePort), '--host', '127.0.0.1'], {
      env: { ...process.env, UH_HOME: home, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    try {
      await waitUp(servePort)
      const branch = branches[0]

      const ok = await fetch(`http://127.0.0.1:${servePort}/api/worker-diff?session=${encodeURIComponent(sid)}&branch=${encodeURIComponent(branch)}`)
        .then((r) => r.json())
      assert.ok(ok.diff, 'diff must not be empty — workers do not commit, so it has to read the worktree\n' + JSON.stringify(ok).slice(0, 500))
      assert.match(ok.diff, /parser\.ts/, 'the modified file is in the diff')
      assert.match(ok.diff, /touched by the worker/, 'the actual edit is visible, not just a file name')
      assert.match(ok.diff, /made-by-worker\.txt/, 'new files show up too')
      assert.ok(ok.insertions > 0, 'insertions are counted (untracked files included)')

      const bad = await fetch(`http://127.0.0.1:${servePort}/api/worker-diff?session=${encodeURIComponent(sid)}&branch=${encodeURIComponent('main; rm -rf /')}`)
      assert.equal(bad.status, 400, 'anything that is not a worker branch name is refused before git runs')

      const missing = await fetch(`http://127.0.0.1:${servePort}/api/worker-diff?session=${encodeURIComponent(sid)}&branch=${encodeURIComponent('uh/does-not-exist')}`)
      assert.equal(missing.status, 404)
    } finally {
      server.kill('SIGKILL')
    }
  } finally {
    mock.close()
  }
})

test('待合并清单：关掉页面再回来，也知道还有几棵树没处理', async () => {
  const home = mkdtempSync(join(tmpdir(), 'uh-pending-'))
  const repo = join(home, 'work')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 't@e.com'])
  git(repo, ['config', 'user.name', 't'])
  writeFileSync(join(repo, 'parser.ts'), 'export const parse = (s) => s\n', 'utf8')
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e "process.exit(0)"' } }), 'utf8')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'init'])

  const mock = startMock([{ agent: 'claude', task: 'change the parser' }])
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  const port = mock.address().port

  try {
    const run = await runCli(
      ['run', 'split it', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'mock',
        '--max-steps', '3', '--allow-unconfined', '--yes'],
      { UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_TOUCH: 'parser.ts' },
      repo,
    )
    assert.equal(run.code, 0, run.out + run.err)

    let sid = ''
    ;(function walk(d, depth) {
      if (sid || depth > 5) return
      let entries = []
      try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const p = join(d, e.name)
        if (e.isDirectory() && e.name.startsWith('ses_') && existsSync(join(p, 'events.jsonl'))) { sid = e.name; return }
        if (e.isDirectory()) walk(p, depth + 1)
      }
    })(join(home, 'sessions'), 0)
    assert.ok(sid, 'session id found')

    const servePort = 8380 + Math.floor(Math.random() * 20)
    const server = spawn(process.execPath, [CLI, 'serve', '--port', String(servePort), '--host', '127.0.0.1'], {
      env: { ...process.env, UH_HOME: home, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    try {
      await waitUp(servePort)
      const data = await fetch(`http://127.0.0.1:${servePort}/api/pending?session=${encodeURIComponent(sid)}`).then((r) => r.json())
      assert.equal(data.branches.length, 1, JSON.stringify(data))
      const b = data.branches[0]
      assert.match(b.branch, /^uh\//)
      assert.equal(b.tree, true, 'the worktree is still there')
      assert.ok(b.insertions > 0, 'the diff is counted, not just the branch name')
      assert.equal(b.verified, true, 'the test result travels with the branch')
      assert.equal(b.blocked, '', 'nothing is blocking the merge yet')

      // 人手里还有没提交的改动 → 清单上就要说“先提交”，别让人点进去才被拒
      writeFileSync(join(repo, 'wip.txt'), 'half done\n', 'utf8')
      const dirty = await fetch(`http://127.0.0.1:${servePort}/api/pending?session=${encodeURIComponent(sid)}`).then((r) => r.json())
      assert.equal(dirty.branches[0].blocked, 'dirty')
      unlinkSync(join(repo, 'wip.txt'))

      // 合并之后这条就该从清单里消失：人处理完了，界面不能还挂着
      const merged = await fetch(`http://127.0.0.1:${servePort}/api/worker-merge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: sid, branch: b.branch }),
      }).then((r) => r.json())
      assert.equal(merged.ok, true, JSON.stringify(merged).slice(0, 300))

      const after = await fetch(`http://127.0.0.1:${servePort}/api/pending?session=${encodeURIComponent(sid)}`).then((r) => r.json())
      assert.equal(after.branches.length, 0, 'merged branches are not "pending" anymore')
    } finally {
      server.kill('SIGKILL')
    }
  } finally {
    mock.close()
  }
})
