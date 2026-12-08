# Backend：谁推进一次 run

一次 run 分成两半：

| 谁 | 管什么 |
|---|---|
| **外壳（Harness）** | 快照、审批门、hooks、检查点、产物归属、断言、事件日志、预算 |
| **backend** | 从这一句任务到下一句要说什么：调模型、解析工具调用、决定停 |

外壳只有一份实现。native（我们自己的 loop）只是其中一个 backend——不是特权路径。
换 driver 之后「改了什么 / 能不能回滚 / 谁批准过」必须还是同一个答案，否则这就不是一个
运行时，而是两个拼在一起的项目。

## 用

```bash
uh run "把 build 修好"                          # native，默认
uh run "把 build 修好" --backend ./my-agent.mjs  # 本地实现的 driver
uh run "把 build 修好" --backend some-pkg        # npm 包（导出 default 即可）
```

`--backend` 在起跑前校验形状，形状不对不进入运行：

- `E_BACKEND_LOAD`：文件/包加载不了
- `E_BACKEND_SHAPE`：导出的对象不满足契约（错误里带着“该长什么样”）
- `E_BACKEND_RESULT`：跑完了但没返回 `{ text, steps, usage, stoppedBy }`

## 契约

```js
export default {
  id: 'claude-code',
  role: 'driver',            // driver = 自己说话；worker = 被 native 当工具调用
  caps: () => ({
    streaming: true,
    approvals: 'gate',       // 'gate' 能从审批门拦 / 'remote' 由对端应答 / 'none' 拦不住
    resume: true,
    toolSurface: 'external', // 'native' = 用我们的工具表 + 沙箱
    structured: true,        // false = 只能抓屏幕，那就不叫“指挥”，叫“托管”
    subagents: 'own',
  }),
  async run({ spec, harness }) {
    harness.ev('turn/start', { task: spec.task, trigger: 'claude', turn_index: 1 })
    const r = await harness.exec(['npm', 'test'])        // 受沙箱与审批门约束
    harness.writeFile('notes.md', r.stdout)              // 走检查点记账
    return { text: 'done', steps: 1, usage: { prompt: 0, completion: 0, total: 0 },
             stoppedBy: 'model', messages: [] }
  },
}
```

`harness` 是受约束的面，不是 Harness 实例：`workspace / caps / ev / log / exec / readFile /
writeFile / steer / budgetLeft / signal`。只有这些——backend 慢慢长出对私有状态的依赖，
下次改内核就要同时改三个第三方适配器。

## 诚实规则

- `caps.approvals: 'none'` 时，运行时会在日志里写一行
  `backend X: … approvals NOT gated by uh …`。**不许**在界面或文档里说成“已审批”。
- `caps.toolSurface: 'external'` 时，它自己 spawn 的命令不经过我们的沙箱。
- `ev` 只接受已登记的 kind（`evidence/kinds.ts`）。未登记的会被丢掉并告警——
  否则一个“我全支持”的 backend 就能往证据链里塞任意形状的事件，回放和断言会一起坏。
- `caps.structured: false` 的 backend 不能进“指挥”路径，只能托管。

## 已落地的部分

- `run/started` 事件记录 `backend / role / approvals / tool_surface / structured`
- 外壳的收尾（检查点、state.json、产物归属、断言）与 backend 无关，共用一段代码
- `tests/golden/native.events.txt` 是 native 的行为快照：重构后事件序列必须逐条一致，
  只在确认差异是有意的时候用 `UPDATE_GOLDEN=1` 更新

## 还没做（第二步）

- `role: 'worker'`：让 native agent 把外部 agent 当工具调用（`call_agent`）
- 真正的 claude / codex 适配器：stdio + `--output-format stream-json`，审批请求翻译进审批门
- 能力探针（版本漂移）、pty 托管模式
