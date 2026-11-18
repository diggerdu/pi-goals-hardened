# Codex 与 Claude Code 的原生 `/goal`

[返回研究入口](../GOALS.md) · 核对日期：2026-11-18

两者都不是让单次模型请求无限运行，而是由宿主在回合之间做调度。关键区别是**谁给出完成判定、它能看到什么**。

| 问题 | Codex | Claude Code |
|---|---|---|
| 状态属于哪里 | Codex 线程，一个持久化目标 | 当前会话，一个活动条件，可恢复 |
| 谁开下一轮 | 线程运行时在允许的空闲点提交续跑 | 回合结束后运行 Stop 评估；未满足时安排下一轮 |
| 谁决定完成 | 执行模型审查证据后调用 `update_goal` | 另一个小模型每个可评估回合给出判定 |
| 判定依据 | 执行模型可以查当前文件、测试、日志等 | 评估模型不调用工具，只看执行模型放进对话的证据 |
| 怎么限制 | 宿主根据用量更新目标预算和状态 | 可把时间或回合条件写进目标，由评估模型判读；不是硬预算 |

## Codex：持久目标与空闲调度

**证据：** OpenAI [官方说明](https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex)与公开源代码，以下链接固定到 `ea6b64fd12b804ca1fbce54f772df6ac44d538ad`。

1. **存储和控制。** `thread_goals` SQLite 表以 `thread_id` 为主键，保存 `goal_id`、目标、生命周期状态、可选 token 预算、累计 token 和时间等。App Server 提供 `thread/goal/set`、`get`、`clear`。状态不依赖模型记住前文，恢复线程时运行时可从存储重新读入目标。见 [表结构][codex-db]、[App Server 协议][codex-rpc]。
2. **事件驱动。** `on_thread_idle` 调用 `continue_if_idle`。运行时读持久状态，检查目标是否仍活跃、是否被延迟续跑，然后经 `start_turn_if_idle` 交由宿主接纳新轮次。官方说明明确：已有轮次、排队用户输入或其他线程工作优先；不是定时补发同一句话。代码也分别处理连续空响应、失败、用量上限等情形。见 [扩展生命周期][codex-ext]、[续跑运行时][codex-runtime]、[空响应记账][codex-accounting]。
3. **完成由执行者提交。** 续跑模板要求执行模型逐条对照目标，查看当前工作区和实际测试结果，再调用 `update_goal(status="complete")`。工具实现会处理状态和记账，但没有把每次完成声称交给一个独立评审模型，也不替模型跑全部验收。`get_goal` 可读回完整目标；`create_goal` 和 `update_goal` 也有明确的状态约束。见 [续跑模板][codex-prompt]、[工具规格][codex-spec]、[工具实现][codex-tool]。
4. **达预算不等于达成。** 宿主按量更新状态；到达预算会限制继续并给当前轮次收尾指示。不要把这种执行周期内的预算记账当成按 token 精确截断所有已在途工作，更不是账单金额上限。见 [扩展的预算处理][codex-ext]。

因此 Codex 的优势是目标不随聊天轮次消失、调度受宿主约束；完成质量仍取决于验收是否具体，以及执行模型是否真的检查了要求。

## Claude Code：回合结束评估

**证据：** Anthropic [Goal 官方文档](https://code.claude.com/docs/en/goal)、[Hooks 参考](https://code.claude.com/docs/en/hooks)。这里记录的是公开行为，不假设未公开的存储布局、内部提示或 API 请求细节。

1. **设置即启动。** `/goal <condition>` 设置会话级条件并立即开一轮；新条件替换旧条件。权限模式不变，`/goal` 不等同于自动批准工具调用。它也不同于按时间触发的 `/loop`。
2. **结束时判定。** `/goal` 封装了一个会话级的 prompt-based `Stop` hook。执行回合结束后，用配置的小型快模型评估目标和对话证据。不满足时把简短理由交给下一轮；满足或判定不可达时清除活动目标并记录结果。评估模型与执行模型分离，但**看不到对话未呈现的文件和命令结果**。
3. **等待、异常与恢复。** 背景任务运行时可延后评估；连续多轮无工具进展会把控制权交还用户，目标仍保留。可恢复错误可能重试或暂停，需要用户修复的某些错误会清除目标。恢复会话可恢复仍活动的目标，但评估轮数、计时和用量基线重新开始；具体行为随版本变化。
4. **评估也产生用量。** `ANTHROPIC_DEFAULT_HAIKU_MODEL` 可换小模型，也影响标题生成等其他用途，不是 `/goal` 专用开关。写入条件的「最多 20 轮」由模型判断；需要确定性结果时，用外部验收脚本。Claude Code 自己也区分 `/goal` 与能运行命令的确定性 [Stop hook](https://code.claude.com/docs/en/best-practices#enforce-the-check-with-a-stop-hook)。

## 对 Pi 的启发

- **先保证调度正确。** 将目标和用量存成可恢复状态；继续前核对目标仍有效且没有用户输入、压缩或重试在途；避免一次完成事件排两次续跑。Pi 的 `agent_end` 不等于最终空闲，`agent_settled` 才代表宿主已结束当前工作。现成插件可以在较早事件排队，但需要验证与宿主重试、压缩的配合，不能只按事件名字判断对错。见 [Pi 生命周期文档](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md#lifecycle-overview)。
- **把验收和调度分开比较。** `pi-goal` 更接近 Codex 的执行者提交；原版 `pi-goal-x` 的可选审核是完成申报时另起评审，与 Claude Code 每个可评估回合都判定不同。两种评审都不能替代同一套外部可执行验收。

[codex-db]: https://github.com/openai/codex/blob/ea6b64fd12b804ca1fbce54f772df6ac44d538ad/codex-rs/state/goals_migrations/0001_thread_goals.sql
[codex-rpc]: https://github.com/openai/codex/blob/ea6b64fd12b804ca1fbce54f772df6ac44d538ad/codex-rs/app-server-protocol/src/protocol/common.rs#L651
[codex-ext]: https://github.com/openai/codex/blob/ea6b64fd12b804ca1fbce54f772df6ac44d538ad/codex-rs/ext/goal/src/extension.rs
[codex-runtime]: https://github.com/openai/codex/blob/ea6b64fd12b804ca1fbce54f772df6ac44d538ad/codex-rs/ext/goal/src/runtime.rs#L410
[codex-accounting]: https://github.com/openai/codex/blob/ea6b64fd12b804ca1fbce54f772df6ac44d538ad/codex-rs/ext/goal/src/accounting.rs
[codex-prompt]: https://github.com/openai/codex/blob/ea6b64fd12b804ca1fbce54f772df6ac44d538ad/codex-rs/ext/goal/templates/goals/continuation.md
[codex-spec]: https://github.com/openai/codex/blob/ea6b64fd12b804ca1fbce54f772df6ac44d538ad/codex-rs/ext/goal/src/spec.rs
[codex-tool]: https://github.com/openai/codex/blob/ea6b64fd12b804ca1fbce54f772df6ac44d538ad/codex-rs/ext/goal/src/tool.rs#L265
