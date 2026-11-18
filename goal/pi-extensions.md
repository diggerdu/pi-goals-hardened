# Pi Goal 插件对照

[返回研究入口](../GOALS.md) · 调研快照：2026-11-18

版本来自 npm 元数据。下节的续跑和验收结论来自对应版本的 npm 发布源码；其余选型说明也参考项目文档和变更记录。**未安装运行，不是实测排名。**

## 发布源码：谁续跑，谁判定完成

| npm 发布版 | 如何启动下一轮 | 如何判定完成 |
|---|---|---|
| `pi-goal@0.1.7` | `agent_end` 时目标仍 active、没有排队消息，就排一条续跑。状态写进 Pi 会话；`/reload` 暂停，从磁盘恢复会话不等于立即开跑。 | 执行模型调 `update_goal(complete)`；不另开评审。见 `.pi/extensions/pi-goal/index.ts`。 |
| `@xbear/pi-goal@0.12.1` | 也是从 `agent_end` 续跑，另处理压缩、重试和已排队续跑，避免重复。 | 执行模型调 `goal_complete`，须带当前目标 ID；ID 是防止旧轮次误结束新目标的，不验证交付物。见 `src/goal.ts`。 |
| `pi-codex-goal@0.7.10` | `agent_end` 后由插件调度器处理后续工作，先区分正常停止、错误和中止。 | 执行模型用 `update_goal` 报完成、等待或阻塞，不另开完成评审。见 `src/goal-runtime-agent-handlers.ts`、`src/tools.ts`。 |
| `pi-goal-x@0.34.1`、`@quantmind-br/pi-goal-x@0.35.3` | `agent_end` 记录候选，等 `agent_settled` 再决定是否安排续跑。 | 执行模型调 `update_goal(complete)` 才触发独立 auditor，默认启用、可关。评审会另开 Pi 会话，可读项目和用 `bash` 验证；驳回则不结案。两个发布版的完成流程及 auditor 源码相同。见 `extensions/goal-events.ts`、`goal-completion.ts`、`goal-auditor.ts`（均在 `extensions/` 下）。 |
| `@fractaal/pi-goal-x@0.29.0` | 正常 `agent_end` 后通过 `ctx.onIdle` 登记续跑；会话启动/切分支时也会检查并登记。 | 执行模型调 `complete_goal` 时才启动 reviewer。见 `extensions/goal.ts`、`extensions/goal-auditor.ts`。本机 Pi `1.5.2` 的扩展上下文未提供 `onIdle`，发布版有启动检查，暂不列入该环境试装。 |
| `pi-goals@0.5.1` | `agent_end` 调度续跑或队列交接。 | 执行模型用 `update_goal` 申报。另有定时运行的 Pi 子进程监控是否空转、必要时纠偏；不是每轮裁定完成。见 `.pi/extensions/goal/` 下的 `lifecycle.ts`、`tools.ts`、`monitor.ts`。 |

这些发布版主要沿用 **Codex 式续跑**：目标仍 active，宿主事件驱动下一轮。带 auditor 的版本把独立检查放在 **申报完成时**，不是 Claude Code 每个可评估回合都判断；且 auditor 能查看实际工作区。原版和 Quantmind 的审核提示要求不修改文件，但工具表包含普通 `bash`，不要把审核会话当成只读沙箱。

## 第一轮候选

| 包和版本 | 设计取舍 | 用来验证什么 |
|---|---|---|
| [Michaelliv/pi-goal](https://github.com/Michaelliv/pi-goal) `0.1.7` | 单目标随 Pi 会话分支保存，执行模型提交完成；支持 token 预算，重载后暂停。 | 轻量续跑基线，偏 Codex 的完成方式。 |
| [@xbear/pi-goal](https://github.com/xbeark/pi-goal) `0.12.1` | 支持 `pi -p`；用目标 ID 拦截过时的完成调用，处理压缩、重试和重复续跑。完成检查有结构约束，但不是独立验收。 | 自动压缩、中断恢复、目标替换和无界面运行。 |
| [tmonk/pi-goal-x](https://github.com/tmonk/pi-goal-x) `0.34.1` | 引导用户确认目标和任务树，支持跨会话进度、顺序执行 `/sisyphus`、可选独立完成审核。 | 只改变审核开关，验证额外模型是否减少错误完成。 |
| [@quantmind-br/pi-goal-x](https://github.com/quantforge-br/pi-goal-x/blob/main/CHANGELOG.md) `0.35.3` | 固定工具清单；对于带显式缓存标记的 Anthropic、Bedrock 请求，把易变目标状态移到请求尾部、不写回历史。 | Claude 1h 缓存：少重写的收益是否超过每次追加尾部的输入成本。 |

## 按需求补测

| 包和版本 | 研究重点 |
|---|---|
| [@fractaal/pi-goal-x](https://www.npmjs.com/package/@fractaal/pi-goal-x) `0.29.0` | 单会话单目标、会话条目回放、固定续跑消息；只在具备 `ctx.onIdle` 的宿主补测单目标恢复和审核。 |
| [transcendr/pi-goals](https://github.com/transcendr/pi-goals) `0.5.1` | FIFO 队列、时间和 token 上限，完成后可从活跃上下文移除执行分支、保留摘要；适合做三任务交接。 |
| [pi-codex-goal](https://github.com/fitchmultz/pi-codex-goal) `0.7.10` | 区分等待与阻塞，有限重试，压缩时过滤自动续跑留下的信息；发布版 Node 要求高于 `.16` 的 Node 22。 |
| [@capyup/pi-goal](https://github.com/capyup/pi-goal) | 用户确认草案后才启动，有顺序模式和项目文件持久化；适合比较目标建立流程。 |
| [@zhushanwen/pi-goal](https://pi.dev/packages/@zhushanwen/pi-goal) `0.17.1` | 用 `goal_control` 建立验收条件并逐条报告证据；适合比较模型申报，不代替外部验收。 |
| [@xzzpig/pi-goal-x](https://www.npmjs.com/package/@xzzpig/pi-goal-x) `0.12.4` | 固定六个工具，兼顾前缀稳定和其他 TUI 弹窗的 `Esc` 处理；是 Quantmind 的备选。 |
| [@fan92rus/pi-goal-x](https://github.com/fan92rus/pi-goal-x/blob/main/CHANGELOG.md) `0.36.1-fan.1` | 仓库记录可选自适应决策，可用额外模型研究、评审和升级询问；确认发布版实现后再评估人力节省。`main` 上未发布的 `pi -p` 修复不算已验证能力。 |
| [pi-goal-xx](https://github.com/buihongduc132/pi-goal-xx) `0.1.1` | 偏逐项验收、可定制审核；`main` 描述了审核前脚本，不能假定 npm 版已有。 |
| [@dev-sergeev/pi-goal-x](https://www.npmjs.com/package/@dev-sergeev/pi-goal-x) `0.32.4` | 没有核实足够明确的差异，暂不单独测。 |
| [@aalalice233/pi-goal-x](https://www.npmjs.com/package/@aalalice233/pi-goal-x) `0.18.9` | 包说明主打初始化和 checkpoint 委托修复；只有碰到相关问题时再测。 |

其他同名仓库不自动视为同一个 npm 包。例如 [code-yeongyu/pi-goal](https://github.com/code-yeongyu/pi-goal) 的文档也写 `npm:pi-goal`，但本次查到该 npm 包的作者为 `michaelliv`；未比对两者的发布物。

已查到 `.16` 是 Pi `1.5.2`、Pi 启动器使用的 Node 是 `22.23.5`，满足原版和 Quantmind 在 npm 声明的 Node `>=22.19.0` / Pi `>=1.4.0 <2.0.0`，不代表实际兼容已经测过。每个独立配置只加载一个 `/goal` 包；使用测试仓库和无生产密钥的配置验证第三方扩展，再决定是否部署。
