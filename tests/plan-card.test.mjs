/**
 * 计划卡：一张，原地改写。
 *
 * 以前 `plan/updated` 每来一次就往过程流里贴一整份清单（`procRow('dim','plan:')`
 * 加上每步一行）。长任务里同一份计划会被抄十几遍，往上翻全它的残影 —— 而计划
 * 本来是「现在到第几步」的状态，不是「发生过什么」的经过。
 *
 * 这个测试挡三件事：
 *   1. 手感：状态映射成 ✓ / ▸ / ·，卡片头上优先说「正在做哪一步」；
 *   2. 安全：步骤文字来自模型，`<img onerror=…>` 不能变成标签；
 *   3. 只有一条路径：过程流里不许再有第二份计划渲染。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const html = readFileSync(join(process.cwd(), 'packages/cli/src/ui.html'), 'utf8')

function slice(name, endAt) {
  const start = html.indexOf('function ' + name + '(')
  assert.ok(start > 0, 'could not find function ' + name + ' in ui.html')
  const end = html.indexOf(endAt, start)
  assert.ok(end > start, 'could not find the end of ' + name)
  return html.slice(start, end)
}

const src = [
  slice('esc', '\n'),
  slice('planBodyHTML', '/** 卡片头上那句'),
  slice('planHead', 'function setPlanOpen('),
].join('\n')
const { planBodyHTML, planHead } = new Function(src + '\nreturn { planBodyHTML, planHead }')()

const steps = [
  { step: '读一遍入口文件', status: 'completed' },
  { step: '改 loop.ts 的终止条件', status: 'in_progress' },
  { step: '补测试', status: 'pending' },
]

test('每一步都带自己的状态记号，正在做的那步是 ▸', () => {
  const out = planBodyHTML(steps)
  assert.match(out, /class="plrow completed"[\s\S]*?✓[\s\S]*?读一遍入口文件/)
  assert.match(out, /class="plrow in_progress"[\s\S]*?▸[\s\S]*?改 loop\.ts 的终止条件/)
  assert.match(out, /class="plrow pending"[\s\S]*?·[\s\S]*?补测试/)
})

test('没写 status 的步骤按 pending 处理，不当成错误', () => {
  const out = planBodyHTML([{ step: '先看看' }])
  assert.match(out, /class="plrow pending"/)
  assert.ok(!out.includes('undefined'), 'a missing status must not leak into the markup: ' + out)
})

test('步骤文字来自模型，标签必须留在文字里', () => {
  const out = planBodyHTML([{ step: '<img src=x onerror="alert(1)">', status: 'pending' }])
  assert.ok(!out.includes('<img'), 'the step text must be escaped: ' + out)
  assert.match(out, /&lt;img/)
  assert.ok(!out.includes('onerror="alert(1)"'), 'attributes must not survive escaping')
})

test('卡片头优先说正在做的那一步，并数出完成了几步', () => {
  const h = planHead(steps)
  assert.equal(h.total, 3)
  assert.equal(h.done, 1)
  assert.equal(h.allDone, false)
  assert.equal(h.label, '改 loop.ts 的终止条件')
})

test('全部完成时卡片头说完成，供自动收起用', () => {
  const h = planHead(steps.map((s) => ({ ...s, status: 'completed' })))
  assert.equal(h.done, 3)
  assert.equal(h.allDone, true)
  assert.equal(h.label, '完成')
})

test('空计划不当成「全做完了」', () => {
  const h = planHead([])
  assert.equal(h.total, 0)
  assert.equal(h.allDone, false, 'an empty plan must not report itself complete')
})

test('DOM 里有一张常驻卡，默认收起', () => {
  assert.match(html, /<div id="planCard" hidden>/, 'the card must start hidden')
  assert.match(html, /id="plHead"[^>]*aria-expanded="false"/)
  assert.match(html, /id="plBody"/)
})

test('过程流里不许再有第二份计划渲染', () => {
  // 这条是回归闸门：谁再往 transcript 里贴一遍 plan:，两侧就会各说各话
  assert.ok(!html.includes("procRow('dim','plan:')"), 'plan must not be re-rendered into the transcript')
  assert.match(html, /case 'plan\/updated': renderPlan\(p\.steps \|\| \[\]\); break;/)
})

test('换会话 / 新任务 / 清屏都会把卡清掉', () => {
  const resets = html.match(/resetPlan\(\);/g) || []
  // 三处入口（startNewTask、attach 的 clear 分支、openSession）+ 渲染器自己那次
  assert.ok(resets.length >= 4, 'expected resetPlan() at every entry point, found ' + resets.length)
})
