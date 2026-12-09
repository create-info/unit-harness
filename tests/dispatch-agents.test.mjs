/**
 * dispatch_agents：一次派多个 worker，各自一棵 git worktree。
 *
 * 这条测试验的是“并行”真正值钱的那部分：两个 worker 改同一个文件名也不会互相
 * 覆盖，而且每个结果都能当 diff 审。用假 claude（协议照真货）跑，CI 不需要订阅。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const FAKE_CLAUDE = join(process.cwd(), 'tests', 'fixtures', 'bin', 'claude')

function startMock(toolArgs) {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {}
      if (!body) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      const hadTool = (parsed.messages ?? []).some((m) => m.role === 'tool')
      const payload = hadTool
        ? {
            model: 'mock',
            choices: [{ message: { role: 'assistant', content: 'finished' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          }
        : {
            model: 'mock',
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'dispatch_agents', arguments: JSON.stringify(toolArgs) },
                }],
              },
              finish_reason: 'tool_calls',
            }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    })
  })
  return server
}

function runCli(args, env, cwd) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [join(process.cwd(), 'dist', 'uh.cjs'), ...args], {
      env: { ...process.env, ...env },
      ...(cwd ? { cwd } : {}),
    })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (code) => resolve({ code, out, err }))
  })
}

function git(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
}

/** 一个有 commit 的仓库：worktree 需要基线，空仓库建不出来 */
function makeRepo(base) {
  const repo = mkdtempSync(join(base ?? tmpdir(), 'uh-dispatch-'))
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  git(repo, ['config', 'user.name', 'test'])
  writeFileSync(join(repo, 'README.md'), '# demo\n', 'utf8')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'init'])
  return repo
}

function eventsOf(home) {
  let dir = join(home, 'sessions')
  for (let depth = 0; depth < 5; depth++) {
    let sub = []
    try { sub = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) } catch { return [] }
    if (sub.length === 0) return []
    const next = join(dir, sub[0])
    if (existsSync(join(next, 'meta.json'))) {
      return readFileSync(join(next, 'events.jsonl'), 'utf8')
        .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    }
    dir = next
  }
  return []
}

const TWO_TASKS = {
  tasks: [
    { agent: 'claude', task: 'write the parser change' },
    { agent: 'claude', task: 'write the tests change' },
  ],
}

test('两个 worker 各在一棵树里干活，互相不覆盖，结果按分支可审', async () => {
  const repo = makeRepo()
  const home = mkdtempSync(join(tmpdir(), 'uh-dispatch-home-'))
  mkdirSync(join(home, 'work'), { recursive: true })
  // UH_HOME 下没有 work 时 CLI 会自己建；这里换成直接把仓库当工作区
  const server = startMock(TWO_TASKS)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  try {
    const res = await runCli(
      ['run', 'split the work', '--workspace', repo, '--base-url', `http://127.0.0.1:${port}/v1`,
        '--model', 'mock', '--max-steps', '3', '--allow-unconfined', '--yes'],
      { UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok' },
      repo,
    )
    assert.equal(res.code, 0, `${res.out}\n${res.err}`)

    const branches = git(repo, ['branch', '--list', 'uh/*']).split('\n').filter(Boolean)
    assert.equal(branches.length, 2, `expected two worker branches, got:\n${branches.join('\n')}`)

    // 两个 worker 写的是同名文件：没有隔离时后写的会盖掉先写的
    const trees = readdirSync(join(repo, '.uh', 'worktrees'))
    assert.equal(trees.length, 2, 'one worktree per task')
    for (const t of trees) {
      const f = join(repo, '.uh', 'worktrees', t, 'made-by-worker.txt')
      assert.ok(existsSync(f), `worker output missing in ${t}`)
    }

    const evs = eventsOf(home)
    assert.equal(evs.filter((e) => e.kind === 'agent/spawned' && e.payload.worker === 'claude').length, 2)
    const fins = evs.filter((e) => e.kind === 'agent/finished' && String(e.payload.agent).startsWith('worker:claude#'))
    assert.equal(fins.length, 2)
    assert.ok(fins.every((e) => e.payload.stopped_by === 'model'))
    assert.ok(fins.every((e) => typeof e.payload.branch === 'string'), 'each result names its branch')

    // 一次审批，不是两次：N 次弹窗会让人闭眼按同意。
    // --yes 下不记 requested（那会假装“问过人了”），所以数 resolved 的自动批准次数
    const approvals = evs.filter((e) => e.kind === 'approval/resolved' && e.payload.kind === 'agent')
    assert.equal(approvals.length, 1, 'the batch is approved once, not once per worker')

    const out = evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'dispatch_agents')
    assert.match(String(out.payload.output), /派出去 2 个，完成 2 个/)
    assert.match(String(out.payload.output), /uh\//, 'the report tells you how to review')
    // 新写的文件必须算进增删行数：只说“1 个文件 +0/-0”等于没报告
    assert.doesNotMatch(String(out.payload.output), /\+0\/-0/, 'new files must count as additions')
  } finally {
    server.close()
  }
})

test('不是 git 仓库时不假装隔离：照跑，但不出现分支', async () => {
  const plain = mkdtempSync(join(tmpdir(), 'uh-dispatch-plain-'))
  const home = mkdtempSync(join(tmpdir(), 'uh-dispatch-home2-'))
  const server = startMock(TWO_TASKS)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  try {
    const res = await runCli(
      ['run', 'split the work', '--workspace', plain, '--base-url', `http://127.0.0.1:${port}/v1`,
        '--model', 'mock', '--max-steps', '3', '--allow-unconfined', '--yes'],
      { UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok' },
      plain,
    )
    assert.equal(res.code, 0, `${res.out}\n${res.err}`)
    assert.ok(!existsSync(join(plain, '.uh', 'worktrees')), 'no worktrees without a repository')

    const evs = eventsOf(home)
    const fins = evs.filter((e) => e.kind === 'agent/finished' && String(e.payload.agent).startsWith('worker:claude#'))
    assert.equal(fins.length, 2)
    assert.ok(fins.every((e) => !e.payload.branch), 'no branch is claimed when there is none')
  } finally {
    server.close()
  }
})

test('模型顺手给个 cwd: "." 不能把隔离关掉——那是“在仓库里干活”，不是“别建树”', async () => {
  const repo = makeRepo()
  const home = mkdtempSync(join(tmpdir(), 'uh-dispatch-dot-'))
  // 真机上 qwen 就是这么写的：每个任务都带一个 cwd，隔离悄悄没了，
  // 两个 worker 抢同一个目录，日志还写着「各一棵 git 树」
  const server = startMock({
    tasks: [
      { agent: 'claude', task: 'fix the parser', cwd: '.' },
      { agent: 'claude', task: 'fix the tests', cwd: './' },
    ],
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  try {
    const res = await runCli(
      ['run', 'split the work', '--workspace', repo, '--base-url', `http://127.0.0.1:${port}/v1`,
        '--model', 'mock', '--max-steps', '3', '--allow-unconfined', '--yes'],
      { UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok' },
      repo,
    )
    assert.equal(res.code, 0, `${res.out}\n${res.err}`)

    const branches = git(repo, ['branch', '--list', 'uh/*']).split('\n').filter(Boolean)
    assert.equal(branches.length, 2, `cwd "." must not disable isolation:\n${branches.join('\n')}`)

    const evs = eventsOf(home)
    const call = evs.find((e) => e.kind === 'tool/call' && e.payload.tool === 'dispatch_agents')
    assert.equal(call.payload.isolated, true, 'the log says what actually happened')

    // 工作区自己一个文件都不该多出来：改动只在树里
    assert.ok(!existsSync(join(repo, 'made-by-worker.txt')), 'the workspace stays clean')
  } finally {
    server.close()
  }
})

test('worker 跑到树外面写：要报出来，不能假装“各一棵树互不影响”', async () => {
  const repo = makeRepo()
  const home = mkdtempSync(join(tmpdir(), 'uh-dispatch-stray-'))
  const server = startMock({ tasks: [{ agent: 'claude', task: 'fix the parser' }] })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  try {
    const res = await runCli(
      ['run', 'delegate', '--workspace', repo, '--base-url', `http://127.0.0.1:${port}/v1`,
        '--model', 'mock', '--max-steps', '3', '--allow-unconfined', '--yes'],
      {
        UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok',
        // 树在 .uh/worktrees/<tag>，往上三级就是仓库根
        FAKE_CLAUDE_STRAY: '../../../STRAY.txt',
        // 这条测的是“没有沙箱时的兜底检测”：显式关掉沙箱
        UH_NO_WORKER_SANDBOX: '1',
      },
      repo,
    )
    assert.equal(res.code, 0, `${res.out}\n${res.err}`)

    const evs = eventsOf(home)
    const stray = evs.find((e) => e.kind === 'worker/stray-writes')
    assert.ok(stray, 'the escape is recorded as an event')
    assert.ok(stray.payload.files.some((f) => f.includes('STRAY.txt')))

    const out = evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'dispatch_agents')
    assert.match(String(out.payload.output), /主工作区/, 'the report says where it landed')
  } finally {
    server.close()
  }
})

test('有 landlock 时：往树外写会被内核拒绝，报告写明沙箱', async (t) => {
  // 实验室默认仓库建在 TMPDIR 里，而 TMPDIR 本身是要给 worker 写的——
  // 那等于把仓库放进了允许区，测不出沙箱。换到 /var/tmp。
  const repo = makeRepo('/var/tmp')
  const home = mkdtempSync(join(tmpdir(), 'uh-dispatch-box-'))
  const server = startMock({ tasks: [{ agent: 'claude', task: 'fix the parser' }] })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  try {
    const res = await runCli(
      ['run', 'delegate', '--workspace', repo, '--base-url', `http://127.0.0.1:${port}/v1`,
        '--model', 'mock', '--max-steps', '3', '--allow-unconfined', '--yes'],
      { UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_STRAY: '../../../STRAY.txt' },
      repo,
    )
    assert.equal(res.code, 0, `${res.out}\n${res.err}`)

    const evs = eventsOf(home)
    const fin = evs.find((e) => e.kind === 'agent/finished' && e.payload.worker === 'claude')
    const kind = String(fin.payload.sandbox ?? '')
    if (kind === 'none' || !kind) {
      t.skip('this host has no landlock helper — the sandbox path cannot be exercised')
      return
    }

    assert.ok(!existsSync(join(repo, 'STRAY.txt')), 'a write outside the worktree must be denied by the kernel')
    assert.equal(evs.filter((e) => e.kind === 'worker/stray-writes').length, 0, 'and nothing escapes to report')

    const out = evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'dispatch_agents')
    assert.match(String(out.payload.output), /沙箱内/)
  } finally {
    server.close()
  }
})

test('主工作区有没提交的改动：树看不到它们，先在报告里说清楚', async () => {
  const repo = makeRepo()
  // 人在派活之前正改到一半：这个改动在 HEAD 里没有，树里也不会有
  writeFileSync(join(repo, 'README.md'), '# demo\n\nwip from the human\n', 'utf8')

  const home = mkdtempSync(join(tmpdir(), 'uh-dirty-'))
  const server = startMock({ tasks: [{ agent: 'claude', task: 'fix the parser' }] })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  try {
    const res = await runCli(
      ['run', 'delegate', '--workspace', repo, '--base-url', `http://127.0.0.1:${port}/v1`,
        '--model', 'mock', '--max-steps', '3', '--allow-unconfined', '--yes'],
      { UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok' },
      repo,
    )
    assert.equal(res.code, 0, `${res.out}\n${res.err}`)

    const evs = eventsOf(home)
    const ev = evs.find((e) => e.kind === 'worker/dirty-base')
    assert.ok(ev, 'the dirty base is recorded')
    assert.deepEqual(ev.payload.files, ['README.md'])

    const out = evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'dispatch_agents')
    assert.match(String(out.payload.output), /没提交/)
    assert.match(String(out.payload.output), /看不到这些改动/)

    // 树里确实是干净的 HEAD：人没提交的东西没被搬进去
    assert.doesNotMatch(readFileSync(join(repo, 'README.md'), 'utf8'), /^# demo$/, 'the human file is untouched')
  } finally {
    server.close()
  }
})
