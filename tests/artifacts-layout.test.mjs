/**
 * 交付物那一列的排布。
 *
 * 起点是两张截图：先是 `419504 B sha256=2ee6a17f0…` 一行从对话栏一路溢出到右侧
 * diff 面板、被窗口边缘切掉一半（四个 span 挤在一个 flex 行里，没有一个能收缩）；
 * 再是修好溢出之后，十六个文件两行一张铺成一面墙，把答案和输入框一起顶走。
 *
 * 现在是一条摘要行 + 单行清单：摘要告诉你「几个文件、几项检查」，点开才铺开。
 * 这里不测样式细节，只钉住这几条让「放不下 / 太吵」不会回来的规则。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const html = readFileSync(join(process.cwd(), 'packages/cli/src/ui.html'), 'utf8')

function rule(selector) {
  const i = html.indexOf(selector + '{')
  assert.ok(i > 0, 'missing css rule: ' + selector)
  return html.slice(i, html.indexOf('}', i))
}

test('deliverable rows cannot push past the log column', () => {
  const art = rule('.art')
  assert.match(art, /min-width:0/, '.art must be allowed to shrink: ' + art)
  const n = rule('.art .n')
  assert.match(n, /flex:1/, 'the path takes the slack')
  assert.match(n, /min-width:0/, 'the path column must be allowed to shrink')
  const meta = rule('.art .meta')
  assert.match(meta, /flex:0 0 auto/, 'size must not be squeezed into an ellipsis of its own')
  assert.match(meta, /white-space:nowrap/)
})

test('a long path ellipsises instead of overflowing', () => {
  const n = rule('.art .n')
  assert.match(n, /text-overflow:ellipsis/)
  assert.match(n, /white-space:nowrap/)
})

test('the list is one line per file, hash only in the tooltip', () => {
  // 每一行 = 勾号 + 路径 + 体积。sha256 不再占一行（十六个文件就是十六行噪音）
  assert.match(html, /<span class="n">' \+ esc\(a\.path\) \+ '<\/span>'\n/, 'the path is its own line element')
  assert.ok(!/class="meta">' \+ a\.bytes \+ ' B · sha256=/.test(html), 'the hash must not sit in the row')
  assert.match(html, /d\.title = a\.path/, 'the full hash stays reachable via title')
})

test('the panel opens on a summary row, not a wall of files', () => {
  assert.match(html, /\.dlbody\.hide\{display:none\}/, 'the list must be collapsible')
  assert.match(html, /head\.className = 'dlhead'/, 'the summary row must exist')
  assert.match(html, /const SHOW = showAll \? own\.length : 12;/, 'an expanded list still caps itself')
})

test('zero files renders nothing at all', () => {
  assert.match(html, /if \(!own\.length && !seen\.length\) return;/, '`0 files` is noise')
})
