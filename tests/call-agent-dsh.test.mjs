/**
 * dsh（DeepSeek Harness）作为一个 worker：协议翻译、错误语义、产物归属。
 *
 * 这条测试最重要的一条断言是「**退出码 0 也可能是失败**」——真 dsh 在没 API key
 * 时就是正常退出，原因写在 final.reason.error 里。适配器如果只看 code，用户会以为
 * 活干完了。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CLI = join(process.cwd(), 'dist', 'uh.cjs')
const FAKE_DSH = join(process.cwd(), 'tests', 'fixtures', 'bin', 'dsh')

function startMock(toolArgs, seen = []) {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (!body) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return }
      const parsed = JSON.parse(body)
      seen.push(parsed)
      const hadTool = (parsed.messages ?? []).some((m) => m.role === 'tool')
      const payload = hadTool
        ? { model: 'mock', choices: [{ message: { role: 'assistant', content: 'finished' }, finish_reason: 'stop' }], usage: { total_tokens: 12 } }
        : {
            model: 'mock',
            choices: [{
              message: {
                role: 'assistant', content: '',
                tool_calls: [{ id: 'c1', type: 'function', function: { name: 'call_agent', arguments: JSON.stringify(toolArgs) } }],
              },
              finish_reason: 'tool_calls',
            }],
            usage: { total_tokens: 15 },
          }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    })
  })
  return server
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

async function scenario(t, { mode, agent = 'dsh', env = {} }) {
  const home = mkdtempSync(join(tmpdir(), 'uh-dsh-'))
  const work = join(home, 'work')
  mkdirSyncFor(work)
  const mock = startMock({ agent, task: 'write a file' })
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  const port = mock.address().port
  try {
    const res = await runCli(
      ['run', 'delegate', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'mock',
        '--max-steps', '3', '--allow-unconfined', '--yes'],
      {
        UH_HOME: home, UH_DSH_BIN: FAKE_DSH, FAKE_DSH_MODE: mode,
        UH_CLAUDE_BIN: work + '/none', UH_CODEX_BIN: work + '/none',
        ...env,
      },
      work,
    )
    return { res, evs: eventsOf(home), work }
  } finally {
    mock.close()
  }
}

import { mkdirSync } from 'node:fs'
function mkdirSyncFor(p) { mkdirSync(p, { recursive: true }) }

test('dsh 派活成功：文本、轮数、用量、产物都落到 native 的账本上', async () => {
  const { res, evs, work } = await scenario(null, { mode: 'ok' })
  assert.equal(res.code, 0, res.out + res.err)

  const out = String(evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent').payload.output)
  assert.match(out, /\[dsh ok/)
  assert.match(out, /done: write a file/, 'the final text comes through')
  assert.match(out, /tools: write/, 'tool use is reported')
  assert.match(out, /changed 1 file\(s\)/, 'the file it wrote is attributed')

  const fin = evs.find((e) => e.kind === 'agent/finished' && e.payload.worker === 'dsh')
  assert.ok(fin, 'worker finish is recorded')
  assert.equal(fin.payload.session_id, 'session-fake-ok', 'session id is kept for resume')
  assert.equal(fin.payload.steps, 2, 'step count from step_start events')
  assert.equal(fin.payload.tokens, 200, 'usage accumulates across steps (150 + 50)')

  assert.ok(existsSync(join(work, 'made-by-worker.txt')))
})

test('没 API key：退出码是 0，但必须判成 E_WORKER_AUTH', async () => {
  const { evs, res } = await scenario(null, { mode: 'nocreds' })
  assert.equal(res.code, 0, 'the run itself does not crash')

  const out = String(evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent').payload.output)
  assert.match(out, /E_WORKER_AUTH/, 'exit 0 does not mean success')
  assert.match(out, /DEEPSEEK_API_KEY/, 'it says what to do')
})

test('它自己报错：原文带回来，不吞', async () => {
  const { evs } = await scenario(null, { mode: 'fail' })
  const out = String(evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent').payload.output)
  assert.match(out, /E_WORKER_FAILED/)
  assert.match(out, /permission denied/, 'the real reason, not a generic message')
})

test('没有 final 就退了：判失败并说明', async () => {
  const { evs } = await scenario(null, { mode: 'nofinal' })
  const out = String(evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent').payload.output)
  assert.match(out, /没有给出 final/)
})

test('三家都装了：工具描述里都列出来', async () => {
  const home = mkdtempSync(join(tmpdir(), 'uh-dsh-all-'))
  const work = join(home, 'work')
  mkdirSync(work, { recursive: true })
  const seen = []
  const mock = startMock({ agent: 'dsh', task: 'x' }, seen)
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  const port = mock.address().port
  try {
    await runCli(
      ['run', 'hi', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'mock', '--max-steps', '1',
        '--allow-unconfined', '--yes'],
      {
        UH_HOME: home,
        UH_DSH_BIN: FAKE_DSH,
        UH_CLAUDE_BIN: join(process.cwd(), 'tests', 'fixtures', 'bin', 'claude'),
        UH_CODEX_BIN: join(process.cwd(), 'tests', 'fixtures', 'bin', 'codex'),
      },
      work,
    )
  } finally {
    mock.close()
  }
  const tools = seen.find((x) => (x.tools ?? []).length)?.tools ?? []
  const callAgent = tools.find((t) => t.function?.name === 'call_agent')
  assert.ok(callAgent, 'call_agent is offered')
  const desc = String(callAgent.function.description)
  for (const name of ['claude', 'codex', 'dsh']) assert.match(desc, new RegExp(name))
})
