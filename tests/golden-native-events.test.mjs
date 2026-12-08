/**
 * 特征测试：native 路径的事件序列必须逐字节稳定。
 *
 * 为什么需要它：`runTask` 里驱动一次完整运行的代码有几百行，而其他测试大多
 * 只断言退出码/输出文本——重构（比如抽 backend 层）之后行为悄悄变了，它们
 * 一条都不会红。这里把整条事件序列拍成快照，diff 为空才叫"行为没变"。
 *
 * 更新快照（只在确认差异是预期的时候）：
 *   UPDATE_GOLDEN=1 node --test tests/golden-native-events.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpHome } from './helpers/tmp.mjs'

const GOLDEN = join(process.cwd(), 'tests', 'golden', 'native.events.txt')

/** 固定的假模型：先调一次 run_command，看到 tool 结果后收尾 */
function startMock() {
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
                  function: { name: 'run_command', arguments: JSON.stringify({ argv: ['echo', 'golden'] }) },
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

/** 会话按 YYYY/MM/DD 分层：走到第一个带 meta.json 的目录 */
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

/**
 * 只记 kind + payload 的**键名**，不记值。
 *
 * 值里有时间戳、路径、耗时、sha256——记了它们，快照每次都不一样，等于没快照。
 * 键名能抓住"少了一个字段"这类真正的契约变化。
 */
function signature(raw) {
  return raw.trim().split('\n').filter(Boolean).map((line) => {
    const e = JSON.parse(line)
    const keys = Object.keys(e.payload ?? {}).sort().join(',')
    return `${e.kind}(${keys})`
  }).join('\n') + '\n'
}

test('native 运行的事件序列与快照一致', async () => {
  const server = startMock()
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const home = tmpHome('uh-golden-')

  try {
    const res = await runCli(
      ['run', 'say hello', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'mock',
        '--max-steps', '3', '--allow-unconfined'],
      { UH_HOME: home },
    )
    assert.equal(res.code, 0, `run should succeed\n${res.out}\n${res.err}`)

    const got = signature(readFileSync(join(sessionDirOf(home), 'events.jsonl'), 'utf8'))

    if (process.env.UPDATE_GOLDEN === '1') {
      mkdirSync(dirname(GOLDEN), { recursive: true })
      writeFileSync(GOLDEN, got, "utf8")
      return
    }

    const want = readFileSync(GOLDEN, 'utf8')
    assert.equal(got, want, '事件序列变了：确认是有意的，再用 UPDATE_GOLDEN=1 更新快照')
  } finally {
    server.close()
  }
})
