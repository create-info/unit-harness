/**
 * native 自己动手改文件的边界。
 *
 * 真机上发生过：两个 worker 在各自的树里把 bug 修好了，native 看主工作区的测试
 * 还是红的，好心又手工补了一遍——同一个 bug 于是有了两份互相冲突的修法，
 * 合并的时候必然打架。这里验的就是：这种情况模型必须当场被告知。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const FAKE_CLAUDE = join(process.cwd(), 'tests', 'fixtures', 'bin', 'claude')
const PATCH = [
  '*** Begin Patch',
  '*** Update File: parser.ts',
  '@@',
  ' export function parse(s) {',
  '-  return s',
  '+  return s.trim()',
  ' }',
  '*** End Patch',
].join('\n')

/** 只有两个动作：先派活，再自己去改同一个文件（用计数器，别猜消息形状） */
function startMock() {
  let round = 0
  return http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (!body) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      round++
      const call = round === 1
        ? { name: 'dispatch_agents', arguments: JSON.stringify({ tasks: [{ agent: 'claude', task: 'fix parser.ts' }] }) }
        : round === 2
          ? { name: 'apply_patch', arguments: JSON.stringify({ patch: PATCH }) }
          : null

      const payload = call
        ? {
            model: 'mock',
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: `c${round}`, type: 'function', function: call }],
              },
              finish_reason: 'tool_calls',
            }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }
        : {
            model: 'mock',
            choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    })
  })
}

function runCli(args, env, cwd) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [join(process.cwd(), 'dist', 'uh.cjs'), ...args], { env: { ...process.env, ...env }, cwd })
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

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'uh-overlap-'))
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  git(repo, ['config', 'user.name', 'test'])
  writeFileSync(join(repo, 'parser.ts'), 'export function parse(s) {\n  return s\n}\n', 'utf8')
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
      return readFileSync(join(next, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    }
    dir = next
  }
  return []
}

test('分支还没合，native 又去改同一个文件：当场说清楚，别留两份冲突的修法', async () => {
  const repo = makeRepo()
  const home = mkdtempSync(join(tmpdir(), 'uh-overlap-home-'))
  const server = startMock()
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  try {
    const res = await runCli(
      ['run', 'fix it', '--workspace', repo, '--base-url', `http://127.0.0.1:${port}/v1`,
        '--model', 'mock', '--max-steps', '6', '--allow-unconfined', '--yes'],
      { UH_HOME: home, UH_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_TOUCH: 'parser.ts' },
      repo,
    )
    assert.equal(res.code, 0, `${res.out}\n${res.err}`)

    const evs = eventsOf(home)
    const overlap = evs.find((e) => e.kind === 'worker/overlap')
    assert.ok(overlap, 'the clash is recorded')
    assert.deepEqual(overlap.payload.files, ['parser.ts'])
    assert.match(String(overlap.payload.branches?.[0] ?? ''), /^uh\//)

    // 模型看到的那条 tool 输出里必须有话，而不是只在日志里
    const out = evs.find((e) => e.kind === 'tool/output' && e.payload.tool === 'apply_patch')
    assert.ok(out, 'apply_patch actually ran')
    assert.match(String(out.payload.output ?? out.payload.truncated_output ?? ''), /还没合并|未合并|合并/)
  } finally {
    server.close()
  }
})
