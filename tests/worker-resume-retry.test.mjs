/**
 * 续话（resume）与续修（max_rounds）。
 *
 * 这是两件不同的事，但共用同一个前提：**同一个 agent 得记得自己上一轮干了什么**。
 *  - 续话：用户/模型说“接着上次改”，uh 从事件里找回那个 worker 的 session id 传下去；
 *  - 续修：测试没过时自动续一轮，把失败原文交给它自己修，而不是重开一个新 agent
 *    把仓库重读一遍（那样它常常换个地方又改坏一处）。
 *
 * 假 claude 的 FAKE_CLAUDE_FIX 模式专门复现这个过程：第一轮只写一个文件（测试红），
 * 带 --resume 回来的第二轮才补上 fixed.txt（测试绿）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CLI = join(process.cwd(), 'dist', 'uh.cjs')
const FAKE_CLAUDE = join(process.cwd(), 'tests', 'fixtures', 'bin', 'claude')

/** 按顺序把若干次工具调用喂给模型；每次都有 tool 结果后才走下一步 */
function startMock(toolCalls, seen = []) {
  const queue = [...toolCalls]
  return http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (!body) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return }
      const parsed = JSON.parse(body)
      seen.push(parsed)
      // 上一条工具调用已经拿到结果 → 把它从队列里摘掉，再发下一条
      if ((parsed.messages ?? []).some((m) => m.role === 'tool')) queue.shift()
      const next = queue[0]
      const payload = next
        ? {
            model: 'mock',
            choices: [{
              message: {
                role: 'assistant', content: '',
                tool_calls: [{ id: 'c1', type: 'function', function: { name: next.name, arguments: JSON.stringify(next.args) } }],
              },
              finish_reason: 'tool_calls',
            }],
            usage: { total_tokens: 5 },
          }
        : {
            model: 'mock',
            choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
            usage: { total_tokens: 5 },
          }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    })
  })
}

function runCli(env, cwd) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, 'run', 'go', '--base-url', env.UH_TEST_URL, '--model', 'mock', '--max-steps', '6',
      '--allow-unconfined', '--yes'], { env: { ...process.env, ...env }, cwd })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (out += d))
    p.on('close', (code) => resolve({ code, out }))
  })
}

function eventsOf(home) {
  let found = []
  ;(function walk(d, depth) {
    if (found.length || depth > 5) return
    let entries = []
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(d, e.name)
      if (!e.isDirectory()) continue
      if (e.name.startsWith('ses_') && existsSync(join(p, 'events.jsonl'))) {
        found = readFileSync(join(p, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
        return
      }
      walk(p, depth + 1)
    }
  })(join(home, 'sessions'), 0)
  return found
}

/** check.js 只在 fixed.txt 存在时才通过——「测试没过」这件事由盘上的事实决定 */
const CHECK = `import { existsSync } from 'node:fs'
if (!existsSync('fixed.txt')) { console.error('fixed.txt is missing'); process.exit(1) }
console.log('ok')
`

async function scenario(t, { toolCalls, env = {}, withTests = true }) {
  const home = mkdtempSync(join(tmpdir(), 'uh-resume-'))
  const repo = join(home, 'work')
  mkdirSync(repo, { recursive: true })
  if (withTests) {
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0', scripts: { test: 'node check.js' } }), 'utf8')
    writeFileSync(join(repo, 'check.js'), CHECK.replace("import { existsSync } from 'node:fs'", "const { existsSync } = require('node:fs')").replace('process.exit(1)', 'process.exit(1)'), 'utf8')
  }
  const mock = startMock(toolCalls)
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  const port = mock.address().port
  t.after(() => mock.close())
  const res = await runCli({
    UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, UH_TEST_URL: `http://127.0.0.1:${port}/v1`, ...env,
  }, repo)
  return { res, evs: eventsOf(home), repo, home }
}

test('续话：第二次派活带上第一次的 session id', async (t) => {
  const argvLog = join(mkdtempSync(join(tmpdir(), 'uh-argv-')), 'argv.jsonl')
  const { res, evs } = await scenario(t, {
    toolCalls: [
      { name: 'call_agent', args: { agent: 'claude', task: 'first pass' } },
      { name: 'call_agent', args: { agent: 'claude', task: 'keep going', resume: true } },
    ],
    env: { FAKE_CLAUDE_ARGV_LOG: argvLog, FAKE_CLAUDE_MODE: 'ok' },
  })
  assert.equal(res.code, 0, res.out)

  const argvs = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(argvs.length, 2, 'two worker processes')
  assert.ok(!argvs[0].includes('--resume'), 'the first call starts a fresh session')
  const second = argvs[1]
  assert.ok(second.includes('--resume'), 'the second call resumes')
  assert.equal(second[second.indexOf('--resume') + 1], 'fake-session', 'resumes the session the first call reported')

  const finished = evs.filter((e) => e.kind === 'agent/finished')
  assert.equal(finished.length, 2)
  assert.equal(finished[1].payload.resumed, true)
  assert.equal(finished[1].payload.session_id, 'fake-session')
})

test('续修：测试没过 → 同一个 agent 续一轮修好 → 停在绿的那次', async (t) => {
  const { res, evs, repo } = await scenario(t, {
    toolCalls: [{ name: 'call_agent', args: { agent: 'claude', task: 'make the tests pass', max_rounds: 2 } }],
    env: { FAKE_CLAUDE_FIX: '1' },
  })
  assert.equal(res.code, 0, res.out)

  const rounds = evs.filter((e) => e.kind === 'agent/finished').map((e) => e.payload.round)
  assert.deepEqual(rounds, [1, 2], 'two rounds, same worker')

  const retry = evs.filter((e) => e.kind === 'worker/retry')
  assert.equal(retry.length, 1, 'one retry was recorded')
  assert.equal(retry[0].payload.round, 2)
  assert.equal(retry[0].payload.reason, 'tests')

  const verifs = evs.filter((e) => e.kind === 'verification/ran').map((e) => e.payload.ok)
  assert.deepEqual(verifs, [false, true], 'failed once, then passed')

  assert.ok(existsSync(join(repo, 'fixed.txt')), 'the fix actually landed')

  const out = String(evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent').payload.output)
  assert.match(out, /2 rounds/, 'the report says it took a retry')
  // 给模型看的是英文（describeVerify 的输出），中文那行是界面渲染——别断言错层
  assert.match(out, /tests passed/, 'and ends on the green result')
})

test('续修用完还是红：停在 max_rounds，不假装完成', async (t) => {
  const { res, evs } = await scenario(t, {
    toolCalls: [{ name: 'call_agent', args: { agent: 'claude', task: 'impossible', max_rounds: 2 } }],
    // 不给 FAKE_CLAUDE_FIX：两轮都写不出 fixed.txt
    env: {},
  })
  assert.equal(res.code, 0, res.out)

  const finished = evs.filter((e) => e.kind === 'agent/finished')
  assert.equal(finished.length, 2, 'stops at max_rounds, no runaway loop')

  const out = String(evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent').payload.output)
  assert.match(out, /这不算完成/, 'it says plainly that this is not done')
  assert.match(out, /fixed\.txt is missing/, 'and hands over the real failure')
})
