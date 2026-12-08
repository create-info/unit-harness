/**
 * 测试用 backend：证明“换一个 driver，外壳那一套还在”。
 *
 * 它故意声明了最弱的能力（拦不住审批、工具不经过沙箱、事件是抓的），
 * 这样测试能同时验证两件事：外壳照常跑，以及界面/日志会如实说出它的边界。
 */
export default {
  id: 'fake',
  role: 'driver',
  caps: () => ({
    streaming: false,
    approvals: 'none',
    resume: false,
    toolSurface: 'external',
    structured: false,
    subagents: 'none',
  }),
  async run({ spec, harness }) {
    harness.log(`fake backend running: ${spec.task}`)
    harness.ev('turn/start', { task: spec.task, trigger: 'fake', turn_index: 1 })

    // 走宿主的 exec：沙箱、审批、事件都还在我们手里。
    // 一个“自己 spawn 进程”的 backend 会绕开这一层——那是它的选择，
    // 但它就不能再声称“命令经过 uh 沙箱”了（caps.toolSurface 已经写明）。
    const argv = ['sh', '-c', 'printf "from-fake-backend\\n" > fake.txt']
    harness.ev('tool/call', { tool: 'fake/exec', argv, cwd: harness.workspace })
    const r = await harness.exec(argv)
    harness.ev('tool/result', {
      tool: 'fake/exec',
      status: r.exitCode === 0 ? 'ok' : 'error',
      isolation: r.isolation,
      duration_ms: 0,
      exit_code: r.exitCode,
    })
    harness.ev('tool/output', { tool: 'fake/exec', name: 'fake/exec', output: r.stdout, truncated: false })

    // 也走宿主的写文件口：这条路上有 checkpoint/file 记账，
    // 换 backend 之后“能不能回滚”必须还是同一个答案
    harness.writeFile('fake-written.txt', 'written through the harness bridge\n')

    harness.ev('turn/end', { steps: 1, stop_reason: 'model', turn_index: 1 })
    return {
      text: 'fake backend finished',
      steps: 1,
      usage: { prompt: 0, completion: 0, total: 0 },
      stoppedBy: 'model',
      messages: [],
    }
  },
}
