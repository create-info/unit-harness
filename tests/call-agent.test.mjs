/**
 * call_agent：把活派给本机的另一个 agent（claude），拿回结果和“它到底改了什么”。
 *
 * 用假的 claude（tests/fixtures/bin/claude）跑——真货需要订阅登录，CI 里不可能有。
 * 这里验证的是协议对齐、审批、产物归属、失败语义这四件事，不是模型质量。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpHome } from './helpers/tmp.mjs'

const FAKE_CLAUDE = join(process.cwd(), 'tests', 'fixtures', 'bin', 'claude')

/** 假模型：第一步调 call_agent，拿到工具结果后收尾 */
function startMock(toolArgs) {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {}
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
  const server = startMock(toolArgs)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    return await fn(server.address().port)
  } finally {
    server.close()
  }
}

test('派活成功：结果进上下文，它改的文件被认领', async () => {
  const home = tmpHome('uh-callagent-')
  await withMock({ agent: 'claude', task: 'write the marker file' }, async (port) => {
    const res = await runCli(
      ['run', 'delegate the marker file', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'mock',
        '--max-steps', '3', '--allow-unconfined', '--yes'],
      { UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok' },
    )
    assert.equal(res.code, 0, `should succeed\n${res.out}\n${res.err}`)

    // 结果进了主 agent 的上下文（屏幕上能看到交付物清单里那一条）
    const evs = eventsOf(home)
    const spawnEv = evs.find((e) => e.kind === 'agent/spawned' && e.payload.worker === 'claude')
    assert.ok(spawnEv, 'agent/spawned must record the dispatched worker')

    const finished = evs.find((e) => e.kind === 'agent/finished' && String(e.payload.agent) === 'worker:claude')
    assert.ok(finished, 'agent/finished must close the worker card')
    assert.equal(finished.payload.stopped_by, 'model')

    // 文件是 worker 写的，但归属要给这次派活——判据是前后快照，不是它自己的说法
    const art = evs.find((e) => e.kind === 'artifact/emitted' && e.payload.path === 'made-by-worker.txt')
    assert.ok(art, 'a file the worker wrote is attributed to this run')
    assert.equal(art.payload.source, 'tool', 'attribution comes from the dispatch, not from a guess')
    assert.ok(existsSync(join(sessionDirOf(home), '..', '..', '..', 'work', 'made-by-worker.txt'))
      || existsSync(join(home, 'work', 'made-by-worker.txt')), 'the file really exists on disk')

    const out = evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent')
    assert.match(String(out.payload.output), /done: wrote made-by-worker\.txt/)
    assert.match(String(out.payload.output), /changed 1 file/)
    assert.equal(evs.filter((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent').length, 1,
      'one tool call must leave exactly one output row — two rows read as two calls')
  })
})

test('没批准就不派：拒绝后 worker 一次都没跑起来', async () => {
  const home = tmpHome('uh-callagent-deny-')
  await withMock({ agent: 'claude', task: 'write the marker file' }, async (port) => {
    const res = await runCli(
      ['run', 'delegate the marker file', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'mock',
        '--max-steps', '3', '--allow-unconfined'],
      { UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok' },
    )
    assert.equal(res.code, 0, res.out + res.err)

    const evs = eventsOf(home)
    const asked = evs.find((e) => e.kind === 'approval/requested' && e.payload.kind === 'agent')
    assert.ok(asked, 'dispatching an agent must ask first')
    const resolved = evs.find((e) => e.kind === 'approval/resolved' && e.payload.kind === 'agent')
    assert.equal(resolved.payload.decision, 'deny', 'no gate + not --yes means deny')

    assert.ok(!evs.some((e) => e.kind === 'agent/spawned'), 'nothing may be spawned after a denial')
    assert.ok(!existsSync(join(home, 'work', 'made-by-worker.txt')), 'the worker must not have run')
  })
})

test('没登录时说人话，而不是“它什么都没干”', async () => {
  const home = tmpHome('uh-callagent-auth-')
  await withMock({ agent: 'claude', task: 'anything' }, async (port) => {
    const res = await runCli(
      ['run', 'delegate it', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'mock',
        '--max-steps', '3', '--allow-unconfined', '--yes'],
      { UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'notlogged' },
    )
    assert.equal(res.code, 0, res.out + res.err)
    const evs = eventsOf(home)
    const out = evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent')
    assert.match(String(out.payload.output), /E_WORKER_AUTH/)
    assert.match(String(out.payload.output), /claude 没登录/)
    const fin = evs.find((e) => e.kind === 'agent/finished' && String(e.payload.agent) === 'worker:claude')
    assert.equal(fin.payload.stopped_by, 'error')
  })
})

test('没装 claude 时工具表里没有 call_agent', async () => {
  const home = tmpHome('uh-callagent-absent-')
  await withMock({ agent: 'claude', task: 'x' }, async (port) => {
    const res = await runCli(
      ['run', 'do something', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'mock',
        '--max-steps', '2', '--allow-unconfined', '--yes'],
      { UH_HOME: home, UH_CLAUDE_BIN: join(home, 'no-such-claude') },
    )
    assert.equal(res.code, 0, res.out + res.err)
    const evs = eventsOf(home)
    // 不在工具表里，模型却硬调：必须拿到一句人话，而不是一个静默的空结果
    const out = evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'call_agent')
    assert.ok(out, 'an attempt must leave a trace in the log')
    assert.match(String(out.payload.output), /no worker named/)
    assert.ok(!evs.some((e) => e.kind === 'agent/spawned'), 'nothing can be spawned')
    // 工具表本身也不该把它介绍给模型
    const req = evs.find((e) => e.kind === 'llm/request')
    const names = JSON.stringify(req.payload.tools ?? [])
    assert.ok(!names.includes('call_agent'), 'unavailable worker must not be advertised')
  })
})
