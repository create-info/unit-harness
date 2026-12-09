/**
 * `uh worktrees`：机器上还欠着几棵树，分别是谁的。
 *
 * 盯三件容易说假话的事：
 *  - worker 的改动默认**未提交**，分支尖端就是 HEAD——只看 `--merged` 会把每棵树都报成“已合”；
 *  - 树里的改动要能数出来（+x/−y），否则等于只给了个分支名；
 *  - `--prune` 只清「目录已经不在了」的元数据，分支必须留着。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CLI = join(process.cwd(), 'dist', 'uh.cjs')
const FAKE_CLAUDE = join(process.cwd(), 'tests', 'fixtures', 'bin', 'claude')

function git(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
}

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
                  function: { name: 'dispatch_agents', arguments: JSON.stringify({ tasks: [{ agent: 'claude', task: 'touch the parser' }] }) },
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

function run(args, env, cwd) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, cwd })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (out += d))
    p.on('close', (code) => resolve({ code, out }))
  })
}

test('worktrees：列得出是哪条会话的、改了多少、测没测过；prune 不碰分支', async () => {
  const home = mkdtempSync(join(tmpdir(), 'uh-wt-'))
  const repo = join(home, 'work')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 't@e.com'])
  git(repo, ['config', 'user.name', 't'])
  writeFileSync(join(repo, 'parser.ts'), 'export const parse = (s) => s\n', 'utf8')
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }), 'utf8')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'init'])

  const mock = startMock()
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  const port = mock.address().port
  try {
    const r1 = await run(
      ['run', 'delegate', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'mock',
        '--max-steps', '3', '--allow-unconfined', '--yes'],
      { UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_TOUCH: 'parser.ts' },
      repo,
    )
    assert.equal(r1.code, 0, r1.out)
  } finally {
    mock.close()
  }

  const listed = await run(['worktrees', '--json'], { UH_HOME: home }, repo)
  assert.equal(listed.code, 0, listed.out)
  const data = JSON.parse(listed.out)
  assert.equal(data.worktrees.length, 1, listed.out)
  const w = data.worktrees[0]
  assert.match(w.branch, /^uh\//)
  assert.match(w.session, /^ses_/, 'the session it belongs to is named, not guessed')
  assert.ok(w.insertions > 0, 'the diff is counted')
  assert.equal(w.merged, false, 'uncommitted work is not "already merged"')
  assert.equal(w.verdict, 'passed', 'the test verdict travels with it')

  const sid = w.session
  assert.ok(readdirSync(join(home, 'sessions')).length > 0 && existsSync(join(home, 'sessions')), sid)

  // 把树目录删掉（模拟有人手工 rm）：`--prune` 应该清掉元数据，但分支必须还在
  rmSync(w.path, { recursive: true, force: true })
  const pruned = await run(['worktrees', '--prune'], { UH_HOME: home }, repo)
  assert.equal(pruned.code, 0, pruned.out)

  const after = await run(['worktrees', '--json'], { UH_HOME: home }, repo)
  assert.equal(JSON.parse(after.out).worktrees.length, 0, 'the dangling record is gone')
  assert.match(git(repo, ['branch', '--list', 'uh/*']), /uh\//, 'the branch itself is untouched')
})
