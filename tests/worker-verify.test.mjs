/**
 * 派活之后替用户跑一遍仓库自己的测试。
 *
 * 验四件事：过了要说过了；没过要带出第一处报错并明说“这不算完成”；
 * 用户关了就不跑；认不出命令就干脆不跑（绝不编一个命令去跑别人的代码）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readdirSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CLI = join(process.cwd(), 'dist', 'uh.cjs')
const FAKE_CLAUDE = join(process.cwd(), 'tests', 'fixtures', 'bin', 'claude')

function startMock() {
  return http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (!body) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return }
      const parsed = JSON.parse(body)
      const hadTool = (parsed.messages ?? []).some((m) => m.role === 'tool')
      const payload = hadTool
        ? { model: 'mock', choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { total_tokens: 2 } }
        : {
            model: 'mock',
            choices: [{
              message: {
                role: 'assistant', content: '',
                tool_calls: [{ id: 'c1', type: 'function', function: { name: 'call_agent', arguments: JSON.stringify({ agent: 'claude', task: 'touch the file' }) } }],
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
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (code) => resolve({ code, out, err }))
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
        found = require$readFile(join(p, 'events.jsonl'))
        return
      }
      walk(p, depth + 1)
    }
  })(join(home, 'sessions'), 0)
  return found
}

// 单独抽出来，避免在 walk 里再 import 一次 fs
import { readFileSync } from 'node:fs'
function require$readFile(p) {
  return readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

/**
 * 工作区就是 UH_HOME/work（CLI 的默认），所以仓库必须建在里面——
 * 建在别处再传 cwd 是没用的，worker 压根不在那儿跑
 */
async function scenario(t, opts) {
  const home = mkdtempSync(join(tmpdir(), 'uh-verify-home-'))
  const repo = opts.repo ?? join(home, 'work')
  mkdirSync(repo, { recursive: true })
  if (opts.script) {
    writeFileSync(join(repo, 'package.json'),
      JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: opts.script } }, null, 2), 'utf8')
  }
  const mock = startMock()
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  const port = mock.address().port
  try {
    const res = await runCli({
      UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok', UH_TEST_URL: `http://127.0.0.1:${port}/v1`,
      ...(opts.verifyOff ? { UH_VERIFY: 'off' } : {}),
    }, repo)
    assert.equal(res.code, 0, res.out + res.err)
    return { res, evs: eventsOf(home), repo }
  } finally {
    mock.close()
  }
}

test('worker 改完文件后跑一遍仓库的测试：通过就明说通过', async () => {
  const { res, evs } = await scenario(null, { script: 'node -e "process.exit(0)"' })

  const ran = evs.filter((e) => e.kind === 'verification/ran')
  assert.equal(ran.length, 1, 'exactly one test run')
  assert.equal(ran[0].payload.ok, true)
  assert.equal(ran[0].payload.command, 'npm test')
  assert.equal(ran[0].source, 'environment', 'uh ran it, not the model')

  const out = evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent')
  assert.match(String(out.payload.output), /tests passed — npm test/, 'the model is told the tests passed')
  assert.match(res.out, /测试通过：npm test/, 'the console says it too')
})

test('测试没过：带出报错原文，并明确说“这不算完成”', async () => {
  const { evs } = await scenario(null, { script: 'node -e "console.error(\'boom: expected 1, got 2\'); process.exit(1)"' })

  const ran = evs.filter((e) => e.kind === 'verification/ran')
  assert.equal(ran.length, 1)
  assert.equal(ran[0].payload.ok, false)
  assert.equal(ran[0].payload.exit_code, 1)

  const out = String(evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent').payload.output)
  assert.match(out, /tests FAILED — npm test/, 'failure is stated plainly')
  assert.match(out, /boom: expected 1, got 2/, 'the first real error is right there')
  assert.match(out, /这不算完成/, 'the model must not report success')
})

test('UH_VERIFY=off：一句都不跑', async () => {
  const { evs } = await scenario(null, { script: 'node -e "process.exit(0)"', verifyOff: true })
  assert.equal(evs.filter((e) => e.kind === 'verification/ran').length, 0)
  const out = String(evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent').payload.output)
  assert.doesNotMatch(out, /tests/, 'nothing is claimed about tests')
})

test('认不出测试命令：不跑、不编、也不报错', async () => {
  const { res, evs } = await scenario(null, {})
  assert.equal(evs.filter((e) => e.kind === 'verification/ran').length, 0)
  assert.doesNotMatch(res.out, /测试/)
})
