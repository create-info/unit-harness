/**
 * backend 缝隙的端到端验证：换一个 driver，外壳（事件日志、检查点、产物归属、
 * 断言、能力披露）必须一样在。
 *
 * 这一条测试同时是第二步接 claude/codex 的加载路径验证——它们和 fake 走的是
 * 同一个 loader、同一个 bridge。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpHome } from './helpers/tmp.mjs'

const FAKE = './tests/fixtures/fake-backend.mjs'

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

test('外部 backend 跑完，外壳的事件/产物/检查点照常', async () => {
  const home = tmpHome('uh-backend-')
  const res = await runCli(
    ['run', 'write a marker file', '--backend', FAKE, '--allow-unconfined'],
    { UH_HOME: home },
  )

  assert.equal(res.code, 0, `should succeed\n${res.out}\n${res.err}`)
  assert.match(res.out, /fake backend finished/, 'the backend result text reaches the user')

  const evs = readFileSync(join(sessionDirOf(home), 'events.jsonl'), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l))
  const kind = (k) => evs.filter((e) => e.kind === k)

  // 1) 这一轮是谁跑的，必须落日志
  const started = kind('run/started')[0]
  assert.ok(started, 'run/started must be logged')
  assert.equal(started.payload.backend, 'fake')
  assert.equal(started.payload.role, 'driver')
  assert.equal(started.payload.approvals, 'none', 'caps must be recorded as declared, not smoothed over')

  // 2) backend 自己发的事件进了同一条事件流
  assert.ok(kind('tool/call').some((e) => e.payload.tool === 'fake/exec'), 'backend tool events land in the same log')

  // 3) 外壳的收尾还在：检查点 + 产物归属 + 断言
  assert.ok(kind('checkpoint/created').length >= 1, 'checkpoint is still sealed by the shell')
  const arts = kind('artifact/emitted').map((e) => e.payload.path)
  assert.ok(arts.includes('fake.txt'), 'a file created through harness.exec is still attributed')
  assert.ok(arts.includes('fake-written.txt'), 'a file written through harness.writeFile is attributed too')
  assert.ok(kind('checkpoint/file').some((e) => e.payload.path === 'fake-written.txt'))

  // 4) 能力披露：不许把“拦不住审批”说成“已审批”
  const said = `${res.out}\n${res.err}`
  assert.match(said, /approvals NOT gated by uh/, 'the run must warn that this backend is not gated')
})

test('加载失败的 backend 在起跑前就被拒掉，并说清怎么修', async () => {
  const home = tmpHome('uh-backend-bad-')
  const res = await runCli(['run', 'x', '--backend', './nope-does-not-exist.mjs', '--allow-unconfined'], { UH_HOME: home })
  assert.notEqual(res.code, 0)
  assert.match(`${res.out}\n${res.err}`, /E_BACKEND_LOAD/, 'must name the failure mode')
  assert.match(`${res.out}\n${res.err}`, /pass a built-in id|package name/, 'must say what a backend can be')
})

test('形状不对的 backend 被拒，错误里带着“该长什么样”', async () => {
  const home = tmpHome('uh-backend-shape-')
  const bad = join(home, 'not-a-backend.mjs')
  writeFileSync(bad, 'export default { id: "x", role: "driver" }\n', 'utf8')
  const res = await runCli(['run', 'x', '--backend', bad, '--allow-unconfined'], { UH_HOME: home })
  assert.notEqual(res.code, 0)
  assert.match(`${res.out}\n${res.err}`, /E_BACKEND_SHAPE/)
  assert.match(`${res.out}\n${res.err}`, /caps\(\)/, 'the error must tell the author what is missing')
})
