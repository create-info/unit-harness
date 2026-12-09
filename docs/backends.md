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

## worker：把活派给别的 agent（已落地：claude）

native agent 有一个工具 `call_agent`，把一段活交给本机装好的 claude 去干：

```json
{ "agent": "claude", "task": "把 src/parse.ts 的日期解析改成 ISO，跑通 pnpm test",
  "cwd": "packages/core", "timeout_s": 900 }
```

规则：

- **只在装了的时候出现**。`start()` 里探一次 `claude --version`；没装就不挂这个工具，
  否则模型会一直试一个永远失败的工具，然后向你解释“我做不到”。
- **派活要先批准**。它以自己的权限在用户目录里改文件，我们的沙箱和审批门管不到它跑起来
  之后的行为——闸只能设在“派不派”这一层。`--yes` 自动批准时只记 `auto`，不记 `requested`
  （requested 的含义是“问过人了”）。
- **结果是可验证的**：返回 `changed N file(s)` 清单，文件归属按前后快照算，进
  `artifact/emitted`（source=tool）。只有自述的话，主 agent 只能转述“它说它做完了”。
- **失败带人话**：没登录 → `E_WORKER_AUTH`（退出码是 0，只能从 result 文本里认），
  超时 → `E_WORKER_TIMEOUT`，退出码 → `E_WORKER_FAILED`，中断 → `E_WORKER_INTERRUPTED`。
- **凭据不碰**：用用户自己的登录态（`--permission-mode acceptEdits` 在 `-p` 下不弹确认），
  uh 不代持订阅、不代理 token。

事件：`tool/call`（name=call_agent, worker=claude）→ `agent/spawned`（worker=claude）→ `agent/finished`。
界面上是两行：`⇢ 交给 claude：<任务>`（可点开，里面是它的输出和改了哪些文件）和
`✓ claude 完成 · N 轮 · 改了 M 个文件`。派活行用 `worker` 字段，**不要用 `agent`**——
事件里的 `agent` 是「执行者」的保留含义，占用了它，界面会把 claude 当成 who() 前缀，
屏幕上就成了「claude · 交给 claude」。
注意 `tool/output` 由 agent loop 统一补，别在工具里再发一条——两条在界面上读起来就是调了两次。

## 已接的两家

| worker | 取值 | 事件 | 注意 |
|---|---|---|---|
| `claude` | `--output-format stream-json --permission-mode acceptEdits` | `system(init) / assistant / user(tool_result) / result` | 未登录时退出码是 0，只能从 result 文本里认 |
| `codex` | `exec --json -s workspace-write --config approval_policy="never"` | `thread.started / turn.* / item.*` | 非交互下等审批等于等死；没登录会一直 `Reconnecting…` 到超时 |
| `dsh` | `--profile headless --json --permission-mode workspace-write --approval-policy never` | `session / status / thinking / text / tool_call / tool_result / final` | **失败也退 0**：原因在 `turn_end`/`final` 的 `reason.error` 里，只看退出码会把「没 key」记成「干完了」 |

codex 的三条专门处理（都是真机跑出来的）：

- `-o/--output-last-message` 落一份最终消息文件，拿它当权威全文——事件里的
  `agent_message` 可能分片成多条
- 连续 3 次 `Reconnecting…` 直接判 `E_WORKER_NETWORK`：否则要等到超时（实测 90s 才
  出第一条，15 分钟才结束），用户看到的是“超时”，真相在那几行重连里
- `thread_id` 记进 `agent/finished.session_id`，以后续话要它

## 并行：dispatch_agents（每个 worker 一棵 git worktree）

```json
{ "tasks": [ { "agent": "claude", "task": "改 parser 的日期解析" },
             { "agent": "codex",  "task": "给 parser 补回归测试" } ],
  "isolate": "auto" }
```

- **一次审批**，不是 N 次（N 次弹窗会让人闭着眼睛按同意）
- 仓库有 commit 时每个任务一棵 `git worktree` + 分支 `uh/<session>-<i>-<slug>`，
  两个 agent 写同一个文件名也不会互相覆盖
- 不是 git 仓库时照跑，但**明说不隔离**（approval 理由里写出来，输出里也不声称分支）
- 汇总按人话给：`1. claude ✓ 12.3s · uh/xxx · 2 个文件 +30/-4`，附 `git diff HEAD...<branch>` 的复核命令
- **不自动 merge、不自动删树**：合并是人的决定。树留在 `.uh/worktrees/`（已在 JUNK_DIRS 里，
  不会污染产物清单与 checkpoint）
- 新文件默认 untracked，`git diff HEAD --numstat` 看不见 → 先 `git add -A -N` 再统计，
  否则报告会写“改了 1 个文件 +0/-0”
- 上限 4 个任务：再多的“并行”只是把机器打满，人反而看不清

## 派完之后替用户跑一遍测试

worker 说「改好了」是自述。能收的证据只有两样：盘上的 diff，和测试真的过了。
改了文件就自动跑一次（`verify: 'auto'`，默认开；`UH_VERIFY=off` 关掉）。

认得出来的命令（按顺序，认不出就不跑）：

| 什么时候 | 跑什么 |
|---|---|
| `package.json` 有真的 `scripts.test` | `npm test`（有 pnpm/yarn/bun 锁文件就用对应那个） |
| `go.mod` | `go test ./...` |
| `Cargo.toml` | `cargo test --quiet` |
| `pyproject.toml` / `pytest.ini` / 有 `tests/` | `python -m pytest -q`（有 `.venv` 用它） |
| `Makefile` 里有 `test:` | `make test` |

四条纪律：

- **不自编命令**：认不出来就不跑，绝不用一个猜的命令去跑别人的代码
- **不装依赖**：测试要跑起来得先 `npm install` 时，就让它失败并如实报告
- **有上限**：默认 300s，超时杀进程，报告写「超时」而不是「失败」（处置完全不同）
- **不冒充模型的话**：`verification/ran` 的 source 是 `environment`，和模型自己
  `verification/asserted` 分开记——事后看日志能分清「它说过了」和「真的过了」

失败时模型拿到的不只是 `exit 1`，还有输出尾巴和一句「这不算完成：代码在盘上，
但测试没过」。不写这句，它就会跟用户说「改好了」。

## 续话与续修

两件不同的事，共用一件事：**同一个 agent 得记得自己上一轮干了什么**。

**续话**：`call_agent({ agent: 'claude', task: '接着把剩下的改完', resume: true })`。
uh 从事件里找回这个 agent 在同一个分支/目录上最近一次的 `session_id`，用各家自己的方式续：

| | 怎么续 |
|---|---|
| claude | `--resume <session_id>` |
| codex | `codex exec … resume <thread_id> <prompt>`（全局 flag 必须在 `resume` **之前**） |
| dsh | `--session-id <session_id>`（未知 id 直接报错，不会悄悄开新会话） |

**续修**：`max_rounds: 2..3`。跑完测试，红了就**续话**把失败交回去让它自己修，最多再跑
`max_rounds - 1` 轮。为什么必须续话而不是重开：重开的 agent 不知道自己上一轮干了什么，
只能把仓库再读一遍，然后常常换个地方又改坏一处。

给它的那段反馈不是“测试没过”，而是原任务的复述 + 命令 + 退出码 + 输出尾巴（末 3000 字）
+ 一句「只改必要的地方，别再重写已经能用的部分，改完让测试结果说话」。

事件上看得出来：

```
↻ 第 2 轮 · 测试没过，让它接着改
✓ claude 完成 · 第2轮 · 续 · 2 轮 · 改了 2 个文件
✓ 测试通过 · npm test · 0.1s
```

`agent/finished` 带 `round`（1 起）和 `resumed`，另有 `worker/retry {worker, round, reason, command, session_id, branch}`。
`max_rounds` 用完还红就停在那一轮，报告照旧写「这不算完成」——不会假装绿了。

## 基线：先分清是谁弄红的

每个有 worktree 的任务，**worker 动手之前**先在干净的 base commit 上跑一次测试，记
`verification/baseline`。它回答一个问题：这条红是仓库本来就有的，还是这次派活弄出来的。

为什么必须有：并行派活时每棵树都跑整套测试，各自只修一半——left 的树里 right 的测试必然还红。
没有基线，这两棵树永远「测试没过」，合并闸门永远关着。**闸门一直关，等于没有闸门。**

判定规则：基线红 + 现在也红 → `pre_existing: true`，报告写「基线就是红的，没有被这次派活弄得更红」，
不计入“测试没过”，不被续修（它修不掉别人的测试），也不冻结合并。基线绿、现在红 → 就是它弄红的，照旧拦。

## `uh worktrees`：这台机器还欠着几棵树

界面只在「打开某条会话」时能看到它自己的待合并。跨会话的问题没人回答：我一共欠着几棵？
`uh worktrees` 就是干这个的，只读：

```
/var/tmp/uh-real
还挂着 1 棵（改完没合、也没丢的）

  uh/GRACYJ-1-a-txt-written-by-worker-
    1 个文件 +1/−0 · 基线红（npm test）
    ses_01M9AW111D11EBWXRK90GRACYJ  ·  /var/tmp/uh-real/.uh/worktrees/GRACYJ-1-…
```

- `--json` 给脚本用；`--prune` 只清「目录已经不在了」的 git 元数据，**不碰真目录、不删分支**
- 「合了没有」不能用 `git branch --merged`：worker 的改动默认未提交，分支尖端就是 HEAD，
  每棵树都会被报成“已合”。真判据是「分支没有新 commit **且** 树里没有未提交改动」

## 合完之后，在结果上再跑一遍

每棵树各自跑绿，不等于合起来绿：A 和 B 各自把测试改绿，两边的修法互相抵消的情况是真有的。
所以合并成功之后立刻在**主工作区**上再跑一次同一套测试（`UH_VERIFY=off` 时才跳过），
结果记成 `verification/ran { phase: 'post-merge' }`，并且跟着合并的响应一起返回：

```json
{ "ok": true, "commit": "…", "branchDeleted": true,
  "postMerge": { "ran": true, "ok": false, "command": "npm test" } }
```

界面上分三种说法：`已合并 · 合完测试过` / `已合并，但合完测试没过`（这一行会变红，并提示
可能要回退这次合并）/ `已合并 · 合完仍红（基线就红）`——最后一种不算它弄的，别冤枉人。

合并后清场（`worktree remove --force` + `branch -D`）本来就有，不是这轮加的。

## 树是从 HEAD 建的：工作区脏就说出来

`git worktree add` 从 **HEAD** 建树。人手里改到一半、还没提交的东西，worker 一概看不见。
这不是“小差别”：人会以为 worker 在自己的最新代码上干活，实际不是；更麻烦的是合并闸门
要求工作区干净，于是那些树永远合不进来，就那么挂着。

现在派活时会先看一眼 `git status --porcelain`（`.uh/` 不算），有东西没提交就：

- 记 `worker/dirty-base {files, count}`
- 在给模型的报告里写「主工作区还有 N 个文件没提交……树是从 HEAD 建的，**看不到这些改动**」
- 界面 `/api/pending` 的每条分支带 `blocked: 'dirty' | 'tests' | ''`，chip 上直接标
  `⛔ 工作区脏，先提交` / `⛔ 测试没过，不能合`——省得点进去点「合并」才被拒

我们不替人提交、不 stash：那是他的工作。只负责把“现在合不了、为什么”提前摆在眼前。

## 待合并：关掉页面也知道还欠什么

`GET /api/pending?session=` 列出这条会话里**还没合、也没丢**的分支：`branch / files / insertions /
deletions / tree / sandbox / verified / preExisting`。会话打开时，界面顶部会自动拉一次，
摆成一行 chip：

```
待合并 2 棵   [111T1J-1-… +1/−1 测试通过]  [111T1J-2-… +2/−0 基线红]
```

点 chip 直接打开那棵树的 diff，合并/丢弃在同一个面板里（还是人点）。合完或丢掉之后这条就从
清单里消失——判断依据是事件里的 `worker/merged` / `worker/discarded`，不是界面的本地状态，
刷新页面也一样。

## native 自己别去补第二份

worker 的分支还没合并时，主工作区的测试仍然是红的（改动在树里）。真机上 native 看到红的，
好心手工又改了一遍——同一个 bug 于是有了两份互相冲突的修法，合并时必然冲突。

现在：任何写盘工具（`apply_patch`，以及名字里带 write/patch/edit/create 的插件工具）落盘之后，
都会问一句「这个文件在未合并的分支里是不是也改过」。是的话，**给模型看到的那条工具结果里**
追加一段话，并记一条 `worker/overlap`：

```
⚠ 这个文件在还没合并的 uh/xxx-1-... 里也改过（parser.ts）。
别在主工作区自己再改一份：要么先合并那条分支（界面上点「合并」），要么把两边的改动合成一处。
```

两个实现细节：

- `apply_patch` 在 agent loop 内部执行，**不经过** `callTool`。检查必须挂在 loop 的 deps 上，
  否则永远不触发（第一版就挂错了地方，测试红了才发现）
- 路径要从 patch 文本里读（`*** Update File: x`），`args.path` 只有 `write_file` 之类的工具才有

派活的返回里也加了一句「合并之前别自己在主工作区改同一个文件」。

## 沙箱：树以外只读（landlock）

worktree 只是“从哪个目录跑”。真机上 dsh 直接按绝对路径把仓库根的 `left.js` 也改了，
树里反倒干净——「各一棵树、互不覆盖」于是成了谎话。所以派到独立树时，worker 进程外面还套一层
landlock（仓库里那个 `landlock-helper`，exec 工具那条路一直在用）：

```
landlock-helper --ro / --rw <worktree> --rw ~/.claude --rw ~/.codex --rw ~/.dsh   --rw ~/.npm --rw ~/.cache --rw ~/.config --rw ~/.local --rw ~/.uh --rw /tmp   --net any -- <worker argv...>
```

踩过的三点：

- **规则只能是目录**：给 `~/.claude.json` 这种单个文件会 `EINVAL`，helper 启动即死（退出码 71）
- **不能整个 home 都放开**：很多仓库就在 `~` 底下，放开 home 等于放开仓库——沙箱看着装上了、实际拦不住
- **bwrap 在这台机器起不来**（`setting up uid map: Permission denied`，userns 被禁），才走 landlock

边界要如实说：**写**只有树 + home 下几个状态目录 + 临时目录；**读**仍是整机（landlock 没有
“除了某目录”的否定规则，`--ro /` 就是全读）。报告里写 `沙箱内(landlock-v7)` / `无沙箱`，
不写“隔离”。`UH_NO_WORKER_SANDBOX=1` 可以关掉，关掉时事件里记 `none`，不冒充。

检测（`worker/stray-writes`）留着当兜底：没有 helper、或用户显式关掉沙箱时，越界改动照样要报出来。

## 隔离不能被顺手关掉

- 模型常给每个任务写个 `cwd: "."`。那只是“在仓库里干活”，不该放弃隔离——`cwd` 指向工作区根时
  按“没给”处理，照样建树
- 两次派活可能同时建同名分支（模型一个回合里连调两次 `dispatch_agents`）：`git worktree add`
  报“分支已存在”时换后缀重试 5 次，**绝不退化成共享目录**
- 事件里的 `isolated` 记的是**实际结果**（几个树真建成了），不是意图。屏幕上那句
  「各一棵 git 树」必须是事实
- worker 编号跨派活递增（`dsh#1`、`dsh#2`…），否则同一条日志里会出现两个 `dsh#1`

## 工作区在哪，要说出来

`cd repo && uh run` 动的是 repo；但如果设了 `UH_HOME`，工作区会跟着搬到 `$UH_HOME/work`——
模型会发现目标不可写，然后把整个仓库 `cp` 到工作区里改，屏幕上一切正常，你的仓库一个字节没变。
现在：`--workspace` > `UH_WORKSPACE` > `UH_HOME/work` > 当前目录，且工作区与当前目录不一致时
**当场打一行警告**。

## 合并：闸门先于 git

`POST /api/worker-merge`，界面上是分支面板头部的「合并」。顺序不能反：

1. **测试没过 → 不许合**（按分支查 `verification/ran`）。少了这一条，看 diff 和跑测试
   都只是装饰：谁都能把一棵红的树并进主分支。
2. **主工作区必须干净**（`git status --porcelain`，放过 `.uh/`）。合并是无人值守的，
   不该把用户正写的东西卷进冲突解决。
3. worker 的改动是**未提交**的：先在它那棵树上 `git add -A` + commit（作者写
   `uh worker <uh@localhost>`，不借用用户的 git 身份）。
4. `git merge --no-ff`；冲突就 `git merge --abort`，主分支与那棵树都保持原样，
   报告冲突文件名——要不要解决、怎么解决是人的决定。
5. 合完清场：删树、删分支，记一条 `worker/merged {branch, commit, target, verified}`。
   分支已经进了历史，留着只会积灰；sha 在日志里，要追溯还在。

## 丢掉一个 worker

界面上打开一个 worker 的分支 → 头部「丢弃这棵树」→ `POST /api/worker-discard`。

三道闸（破坏性动作，不能只靠界面自觉）：

1. 只认 `uh/` 开头的分支名，拒 `..`；
2. 只删 `git worktree list` 里真正存在的那棵，且**绝不允许等于当前工作区**；
3. 删之前把改动文件数写进 `worker/discarded` 事件——分支没了之后，日志是唯一还记得
   「这里原本有几个文件」的地方。

删树成功后那行标成「已丢弃」并摘掉点击。不标的话屏幕上还挂着「看改动 ›」，
点开报 409，用户会以为坏了。

## dsh 的两条专门处理

- **退出码不可信**：`MISSING_CREDENTIAL` 时它把原因写进 `final.reason.error` 并正常退出，
  适配器按 `reason.kind === 'error'` 判失败，`code` 里带 `MISSING_CREDENTIAL` 就翻成
  `E_WORKER_AUTH`（提示 export DEEPSEEK_API_KEY）。只看 exit code 会把「没 key」记成
  「干完了但什么都没改」——这是 dsh 和 claude 最像、也最容易踩的一处
- **`--json` 是 NDJSON 且已提交**：`text` 片段可以当进度用，但最终以 `final.text` 为准；
  `step_end.usage` 是每步的，要累加（真机上 150 + 50 = 200 tokens 对得上）

装机：`npm i -g @deepseek-ai/dsh@0.2.2-rc.5`（`@*` 解析会 ETARGET，必须给版本号；
engines 写的是 node ≥24，本机 node 22 也能跑）

## 还没做

- 把 worker 的 branch 渲进界面（现在只在事件里有，界面要点了派活行才看得到）
- dsh 的 `--session-id` 续话（适配器已经记下 session_id，还没接续跑）
- `role: 'worker'` 的 backend 声明（目前 worker 走工具，不走 backend）
- pty 托管模式（抓屏幕的 agent 只能托管，不能指挥）
