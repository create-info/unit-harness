/**
 * call_agent → codex 的端到端：协议翻译、产物归属、失败语义。
 *
 * 用假 codex（事件形状照 codex-rs/exec/src/exec_events.rs），真货需要登录，
 * CI 里不可能有。这里验的是“我们有没有听懂它”，不是它有多聪明。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpHome } from './helpers/tmp.mjs'

const FAKE_CODEX = join(process.cwd(), 'tests', 'fixtures', 'bin', 'codex')

function startMock(toolArgs, seen = []) {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {}
      // 客户端会先发一个空 body 的探测请求；把它算进 seen，测试就会去查一个没有 tools 的请求
      if (body) seen.push(parsed)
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
                  function: { name: 'call_agent', arguments: JSON.stringify(toolArgs) },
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

function runCli(args, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [join(process.cwd(), 'dist', 'uh.cjs'), ...args], {
      env: { ...process.env, ...env },
    })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (code) => resolve({ code, out, err }))
  })
}

function sessionDirOf(home) {
  let dir = join(home, 'sessions')
  for (let depth = 0; depth < 5; depth++) {
    let sub = []
    try { sub = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) } catch { return dir }
    if (sub.length === 0) return dir
    const next = join(dir, sub[0])
    if (existsSync(join(next, 'meta.json'))) return next
    dir = next
  }
  return dir
}

function eventsOf(home) {
  return readFileSync(join(sessionDirOf(home), 'events.jsonl'), 'utf8')
    .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

async function withMock(toolArgs, fn) {
  const seen = []
  const server = startMock(toolArgs, seen)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    return await fn(server.address().port, seen)
  } finally {
    server.close()
  }
}

test('派给 codex：事件、thread id、用量、改动的文件都对上', async () => {
  const home = tmpHome('uh-codex-')
  await withMock({ agent: 'codex', task: 'create the marker file' }, async (port) => {
    const res = await runCli(
      ['run', 'delegate to codex', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'mock',
        '--max-steps', '3', '--allow-unconfined', '--yes'],
      {
        UH_HOME: home,
        UH_CLAUDE_BIN: join(home, 'no-such-claude'),   // 只留 codex，验证探针各自独立
        UH_CODEX_BIN: FAKE_CODEX,
        FAKE_CODEX_MODE: 'ok',
      },
    )
    assert.equal(res.code, 0, `${res.out}\n${res.err}`)

    const evs = eventsOf(home)
    const spawnEv = evs.find((e) => e.kind === 'agent/spawned' && e.payload.worker === 'codex')
    assert.ok(spawnEv, 'codex must be recorded as the dispatched worker')

    const fin = evs.find((e) => e.kind === 'agent/finished' && String(e.payload.agent) === 'worker:codex')
    assert.ok(fin, 'the worker card must close')
    assert.equal(fin.payload.stopped_by, 'model')
    assert.equal(fin.payload.session_id, 'fake-thread-1234', 'codex thread id is kept for resume')
    // 100 input + 40 cached + 20 output
    assert.equal(fin.payload.tokens, 160, 'token usage comes from turn.completed')

    const out = evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent')
    assert.match(String(out.payload.output), /done: created made-by-codex\.txt/)
    assert.match(String(out.payload.output), /changed 1 file/)

    const art = evs.find((e) => e.kind === 'artifact/emitted' && e.payload.path === 'made-by-codex.txt')
    assert.ok(art, 'the file codex wrote is attributed to this run')
  })
})

test('codex 没登录时说人话', async () => {
  const home = tmpHome('uh-codex-auth-')
  await withMock({ agent: 'codex', task: 'anything' }, async (port) => {
    const res = await runCli(
      ['run', 'delegate', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'mock',
        '--max-steps', '3', '--allow-unconfined', '--yes'],
      {
        UH_HOME: home,
        UH_CLAUDE_BIN: join(home, 'no-such-claude'),
        UH_CODEX_BIN: FAKE_CODEX,
        FAKE_CODEX_MODE: 'notlogged',
      },
    )
    assert.equal(res.code, 0, res.out + res.err)
    const out = eventsOf(home).find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent')
    assert.match(String(out.payload.output), /E_WORKER_AUTH/)
    assert.match(String(out.payload.output), /codex 没登录/)
  })
})

test('流断了（turn.failed）不会被当成成功', async () => {
  const home = tmpHome('uh-codex-fail-')
  await withMock({ agent: 'codex', task: 'anything' }, async (port) => {
    await runCli(
      ['run', 'delegate', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'mock',
        '--max-steps', '3', '--allow-unconfined', '--yes'],
      {
        UH_HOME: home,
        UH_CLAUDE_BIN: join(home, 'no-such-claude'),
        UH_CODEX_BIN: FAKE_CODEX,
        FAKE_CODEX_MODE: 'fail',
      },
    )
    const evs = eventsOf(home)
    const out = evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent')
    assert.match(String(out.payload.output), /E_WORKER_FAILED/)
    assert.match(String(out.payload.output), /stream disconnected/)
    const fin = evs.find((e) => e.kind === 'agent/finished' && String(e.payload.agent) === 'worker:codex')
    assert.equal(fin.payload.stopped_by, 'error')
  })
})

test('两家都装了：工具描述里都列出来', async () => {
  const home = tmpHome('uh-codex-both-')
  await withMock({ agent: 'codex', task: 'x' }, async (port, seen) => {
    const res = await runCli(
      ['run', 'delegate', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'mock',
        '--max-steps', '2', '--allow-unconfined', '--yes'],
      {
        UH_HOME: home,
        UH_CLAUDE_BIN: join(process.cwd(), 'tests', 'fixtures', 'bin', 'claude'),
        UH_CODEX_BIN: FAKE_CODEX,
      },
    )
    // 模型看到的是什么，才是它会不会用 codex 的唯一原因：查请求体，不查事件
    const tools = (seen.find((x) => (x.tools ?? []).length)?.tools ?? [])
    const tool = tools.find((t) => (t.function?.name ?? t.name) === 'call_agent')
    assert.ok(tool, `call_agent must be advertised\n${res.out}\n${res.err}`)
    const blob = JSON.stringify(tool)
    assert.match(blob, /claude/, 'claude must be listed for the model')
    assert.match(blob, /codex/, 'codex must be listed for the model')
  })
})
