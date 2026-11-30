/**
 * 视觉层的几道闸门（都在 ui.html 的内联样式/脚本里，没有构建步骤可以拆）。
 *
 * 这些不是审美偏好，是踩过的坑：
 *   - 浅色主题里写死深色主题的语法色 → add/del 行看不见（「查看修改像坏了」）；
 *   - `var(--sans)` 从来没定义 → 整个转录区继承等宽字，读起来像 tail 日志；
 *   - 手机上 diff 面板 `.on` 和无状态都写成 fixed 全屏 → 永远盖住对话；
 *   - 折叠头只写步数 → 历史会话永远没有耗时。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const html = readFileSync(join(process.cwd(), 'packages/cli/src/ui.html'), 'utf8')

function slice(name, endAt) {
  const start = html.indexOf('function ' + name + '(')
  assert.ok(start > 0, 'could not find function ' + name)
  const end = html.indexOf(endAt, start)
  assert.ok(end > start, 'could not find the end of ' + name)
  return html.slice(start, end)
}

const fmtSrc = [
  slice('fmtSpan', 'function updateRunHead('),
].join('\n')
const { fmtSpan } = new Function(fmtSrc + '\nreturn { fmtSpan }')()

test('耗时格式化：一分钟以内给秒，超过给 m+s', () => {
  assert.equal(fmtSpan(800), '0.8s')
  assert.equal(fmtSpan(5000), '5.0s')
  assert.equal(fmtSpan(59_400), '59.4s')
  assert.equal(fmtSpan(90_000), '1m30s')
  assert.equal(fmtSpan(3_600_000), '60m0s')
})

test('字体令牌真的定义了 --sans（以前只引用不定义，正文全是等宽）', () => {
  assert.match(html, /--sans:-apple-system/)
})

test('diff 的增删色两套主题都有，浅色里不许出现深色主题的浅绿/浅红', () => {
  assert.equal((html.match(/--diff-add:/g) || []).length, 2, 'light + dark must both define --diff-add')
  assert.equal((html.match(/--diff-del:/g) || []).length, 2)
  // 深色主题里可以出现浅绿/浅红（那是给深底用的），但 diff 的增删行必须走令牌
  assert.ok(!/\.ln\.add \.c\{[^}]*#8fd6a8/.test(html), 'add rows must not hard-code a dark-theme green')
  assert.ok(!/\.ln\.del \.c\{[^}]*#e2999c/.test(html), 'del rows must not hard-code a dark-theme red')
  assert.match(html, /\.dpbody \.ln\.add\{[^}]*var\(--diff-add-bg\)/)
  assert.match(html, /\.dpbody \.ln\.del\{[^}]*var\(--diff-del-bg\)/)
})

test('手机上 diff 面板关着的时候不占位', () => {
  // 只有 .on 才是全屏浮层；无状态那条不能也写成 fixed
  assert.match(html, /#stage>#diffPane\{display:none\}/)
  assert.match(html, /#stage>#diffPane\.on\{display:flex;position:fixed/)
})

test('折叠头的耗时按 step 累计，不是「首行到最后一行」的差', () => {
  assert.ok(html.includes('runGrp.durMs'), 'the head must use the accumulated step time')
  assert.ok(!html.includes('runGrp.t1 - runGrp.t0'), 'wall-clock spans pulled in idle waits (57 steps showed 17m)')
})

test('回放收尾重写标题时带上耗时（否则历史会话永远看不到时间）', () => {
  assert.ok(html.includes("const dur = (st.durMs || 0) >= 500 ? ' · ' + fmtSpan(st.durMs) : '';"),
    'replayFinish must keep the duration when it rewrites the title')
})

test('垃圾路径在显示层被挡住（历史日志里已经有成千上万条 .gocache）', () => {
  assert.match(html, /const JUNK_PATH_RE = /)
  const m = /const JUNK_PATH_RE = (\/.*\/i);/.exec(html)
  assert.ok(m, 'JUNK_PATH_RE must be a regex literal')
  const re = new Function('return ' + m[1])()
  assert.equal(re.test('.gocache/x/y'), true)
  assert.equal(re.test('node_modules/foo/index.js'), true)
  assert.equal(re.test('site-packages/lxml/a.py'), true)
  assert.equal(re.test('src/main.go'), false, 'real source must not be filtered')
  assert.equal(re.test('hello.txt'), false)
})

test('回答不再画成灰底引用块', () => {
  const m = /\.answer\{[^}]*\}/.exec(html)
  assert.ok(m, '.answer rule missing')
  assert.match(m[0], /background:none/)
  assert.match(m[0], /border:0/)
})
