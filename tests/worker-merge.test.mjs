/**
 * POST /api/worker-merge：把一棵树并进主分支。
 *
 * 四条路都要走一遍，因为合并是**不可逆**的那一步：
 *  - 该合的合进去（内容真的进了主分支，树和分支清掉，日志留 sha）
 *  - 测试没过 → 不许合（这是「可托付」的最后一道闸）
 *  - 主工作区脏 → 不许合（无人值守的合并不该卷进用户正写的东西）
 *  - 冲突 → 自动撤回，主分支和那棵树都保持原样
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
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
                  function: {
                    name: 'dispatch_agents',
                    arguments: JSON.stringify({ tasks: [{ agent: 'claude', task: 'change the parser' }] }),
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

function runCli(env, cwd) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, 'run', 'go', '--base-url', env.UH_TEST_URL, '--model', 'mock',
      '--max-steps', '3', '--allow-unconfined', '--yes'], { env: { ...process.env, ...env }, cwd })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (out += d))
    p.on('close', (code) => resolve({ code, out }))
  })
}

async function waitUp(port, ms = 30000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/info`)
      if (r.ok) return
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error('serve did not come up')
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

/** 一个仓库 + 一次真实的 dispatch + 一个跑着的 serve */
async function setup(t, { testScript, env = {} }) {
  const home = mkdtempSync(join(tmpdir(), 'uh-merge-'))
  const repo = join(home, 'work')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 't@e.com'])
  git(repo, ['config', 'user.name', 't'])
  writeFileSync(join(repo, 'parser.ts'), 'export const parse = (s) => s\n', 'utf8')
  if (testScript) {
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0', scripts: { test: testScript } }), 'utf8')
    writeFileSync(join(repo, 'test.js'), 'console.log("ok")\n', 'utf8')
  }
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'init'])

  const mock = startMock()
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  const mockPort = mock.address().port
  const run = await runCli({
    UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_TOUCH: 'parser.ts',
    UH_TEST_URL: `http://127.0.0.1:${mockPort}/v1`, ...env,
  }, repo)
  assert.equal(run.code, 0, run.out)
  mock.close()

  const branches = git(repo, ['branch', '--list', 'uh/*']).split('\n')
    .map((l) => l.replace(/^[*+\s]+/, '').trim()).filter(Boolean)
  assert.equal(branches.length, 1, 'one worktree branch')

  const { sid, evPath } = findSession(home)
  assert.ok(sid, 'session found')

  const port = 8390 + Math.floor(Math.random() * 40)
  const server = spawn(process.execPath, [CLI, 'serve', '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, UH_HOME: home, NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await waitUp(port)
  t.after(() => server.kill('SIGKILL'))

  const merge = () => fetch(`http://127.0.0.1:${port}/api/worker-merge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: sid, branch: branches[0] }),
  })

  return { home, repo, branch: branches[0], sid, evPath, merge }
}

test('测试过了就合：内容进主分支，树和分支清场，日志留 sha', async (t) => {
  const s = await setup(t, { testScript: 'node test.js' })

  const r = await s.merge()
  const body = await r.json()
  assert.equal(r.status, 200, JSON.stringify(body))
  assert.equal(body.ok, true)
  assert.equal(body.target, 'master')
  assert.match(body.commit, /^[0-9a-f]{40}$/)

  // 主分支上真的有 worker 那行
  assert.match(readFileSync(join(s.repo, 'parser.ts'), 'utf8'), /touched by the worker/)
  // 树和分支都没了（git 会把空的父目录留下，这不叫没清）
  const wtRoot = join(s.repo, '.uh', 'worktrees')
  assert.equal(existsSync(wtRoot) ? readdirSync(wtRoot).length : 0, 0, 'worktree cleaned up')
  assert.equal(git(s.repo, ['worktree', 'list', '--porcelain']).includes(s.branch), false)
  assert.equal(git(s.repo, ['branch', '--list', 'uh/*']).trim(), '', 'branch deleted after merge')

  const evs = readFileSync(s.evPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const merged = evs.filter((e) => e.kind === 'worker/merged')
  assert.equal(merged.length, 1)
  assert.equal(merged[0].payload.commit, body.commit)
  assert.equal(merged[0].payload.verified, true)
  assert.equal(body.postMerge.ran, true, 'the merged result is tested again')
  assert.equal(body.postMerge.ok, true)
})

test('每棵树各自绿，合起来不一定绿：合并后在结果上再跑一次', async (t) => {
  // 这条测试在“树里”是绿的（HEAD 只有 1 个 commit），合并之后才变红（HEAD 变成 2 个）。
  // 真实的翻车长这样：A 和 B 各自把测试改绿，两边的修法互相抵消。
  const s = await setup(t, {
    testScript: 'node -e "const n=+require(\'node:child_process\').execSync(\'git rev-list --count HEAD\').toString().trim();process.exit(n>1?1:0)"',
  })

  const r = await s.merge()
  const body = await r.json()
  assert.equal(r.status, 200, JSON.stringify(body))
  // 合并本身是成功的：闸门看的是树里的那份结果
  assert.equal(body.ok, true)
  assert.equal(body.branchDeleted, true)
  // 但合并结果没能通过测试——这件事必须一起返回，不能报个 ok 就完事
  assert.equal(body.postMerge.ran, true)
  assert.equal(body.postMerge.ok, false)

  const evs = readFileSync(s.evPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const post = evs.filter((e) => e.kind === 'verification/ran' && e.payload.phase === 'post-merge')
  assert.equal(post.length, 1, 'post-merge run is recorded')
  assert.equal(post[0].payload.ok, false)
})

test('这次是它把测试弄红的：不许合，主分支和树都保持原样', async (t) => {
  // 基线绿、worker 写了个坏文件 → 红是它造成的，闸门必须拦
  const s = await setup(t, {
    testScript: 'node -e "process.exit(require(\'node:fs\').existsSync(\'bad.txt\')?1:0)"',
    env: { FAKE_CLAUDE_BREAK: '1' },
  })
  const before = git(s.repo, ['rev-parse', 'HEAD'])

  const r = await s.merge()
  const body = await r.json()
  assert.equal(r.status, 409)
  assert.equal(body.gate, 'tests')
  assert.match(body.error, /不能合并/)

  assert.equal(git(s.repo, ['rev-parse', 'HEAD']), before, 'master untouched')
  assert.ok(git(s.repo, ['branch', '--list', 'uh/*']).includes(s.branch), 'branch still there')
  assert.ok(!readFileSync(join(s.repo, 'parser.ts'), 'utf8').includes('touched by the worker'))
})

test('主工作区脏：不许合，并说清是哪几个文件', async (t) => {
  const s = await setup(t, { testScript: 'node test.js' })
  writeFileSync(join(s.repo, 'notes.txt'), 'my half-written stuff\n', 'utf8')

  const r = await s.merge()
  const body = await r.json()
  assert.equal(r.status, 409)
  assert.equal(body.gate, 'dirty')
  assert.ok(body.files.some((f) => f.includes('notes.txt')))
})

test('冲突：自动撤回，主分支和那棵树都没被弄坏', async (t) => {
  const s = await setup(t, { testScript: 'node test.js' })
  // 主分支上也改同一行：一定会冲突
  writeFileSync(join(s.repo, 'parser.ts'), 'export const parse = (s) => Date.parse(s)\n', 'utf8')
  git(s.repo, ['add', 'parser.ts'])
  git(s.repo, ['commit', '-q', '-m', 'conflicting change'])
  const before = git(s.repo, ['rev-parse', 'HEAD'])

  const r = await s.merge()
  const body = await r.json()
  assert.equal(r.status, 409)
  assert.equal(body.gate, 'conflict')
  assert.match(body.error, /已经撤回/)

  assert.equal(git(s.repo, ['rev-parse', 'HEAD']), before, 'HEAD did not move')
  // 半路撤回要真的撤干净：没有 MERGE_HEAD，也没有未合并路径（.uh 是树目录，不算）
  assert.ok(!existsSync(join(s.repo, '.git', 'MERGE_HEAD')), 'no merge in progress')
  const dirty = git(s.repo, ['status', '--porcelain']).split('\n').map((l) => l.trim()).filter((l) => l && !l.includes('.uh/'))
  assert.deepEqual(dirty, [], 'no leftover conflict state')
  assert.ok(git(s.repo, ['branch', '--list', 'uh/*']).includes(s.branch), 'branch kept for another try')
  assert.ok(existsSync(join(s.repo, '.uh', 'worktrees')), 'worktree kept')
})

test('仓库基线就是红的：它的红不该冻住合并', async (t) => {
  // 测试脚本永远失败（代表仓库里本来就有的坏测试），worker 只改 parser.ts。
  // 不区分基线的话，这种仓库永远合不进去——闸门一直关等于没有闸门。
  const s = await setup(t, { testScript: 'node -e "process.exit(1)"' })

  const r = await s.merge()
  const body = await r.json()
  assert.equal(r.status, 200, JSON.stringify(body))
  assert.equal(body.ok, true)
  assert.match(readFileSync(join(s.repo, 'parser.ts'), 'utf8'), /touched by the worker/)

  const evs = readFileSync(s.evPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const baseline = evs.filter((e) => e.kind === 'verification/baseline')
  assert.equal(baseline.length, 1, 'the baseline was measured before the worker ran')
  assert.equal(baseline[0].payload.ok, false)
  const ran = evs.filter((e) => e.kind === 'verification/ran')
  assert.ok(ran.every((e) => e.payload.pre_existing === true), 'the red is marked as pre-existing')
})
