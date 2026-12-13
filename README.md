# claude-hud-lastmsg

在 [claude-hud](https://github.com/jarrodwatts/claude-hud) 状态栏里显示你**最后发给 Claude 的一条消息**（概略）：

```
[Opus] │ my-project git:(main*) │ 💬 帮我把这个需求拆成任务
Context ███░░░░░░░ 34%
```

- **实时**：消息发出约 300ms 内上屏
- **鲜艳醒目**：💬 那段用加粗亮橙显示（HUD 默认是暗灰），颜色可在脚本顶部 `COLOR` 里改
- **不串台**：用 `CLAUDE_CODE_SESSION_ID` 精确定位会话，同项目开多个 Claude 实例也各显各的
- **只显示你打的话**：自动跳过工具结果 / meta 注入 / 任务通知 / 命令回显；斜杠命令显示为 `/dev-flow 参数` 形式
- **零依赖**：纯 Node 标准库；带增量缓存，超长会话每次也只扫新增字节（6MB 冷扫实测 ~50ms）

## 安装（新机器）

前置：Claude Code、Node.js ≥18。

```bash
git clone <本仓库地址> claude-hud-lastmsg && cd claude-hud-lastmsg
./install.sh
```

没装 claude-hud 时脚本会提示，先执行：

```bash
claude plugin install claude-hud@claude-hud
```

`install.sh` 做三件事：拷贝脚本到 `~/.claude/` → 调用脚本内置的 `--install` 把 statusLine 接线写入 `~/.claude/settings.json`（改前自动备份）→ 校验已有接线是幂等的。

## 卸载 / 还原

```bash
node ~/.claude/statusline-lastmsg.mjs --uninstall   # 还原为纯 claude-hud statusLine
```

## 已知坑

- **重跑 `hud install`（或 `/hud` 里的修复）会把 statusLine.command 覆盖回纯 HUD**，本扩展随之消失——再跑一次 `node ~/.claude/statusline-lastmsg.mjs --install` 即恢复。
- **颜色的实现是对 HUD 输出做后处理**：把 `💬` 前那段 HUD 自己的着色码（默认暗灰）替换成 `COLOR`。若未来 claude-hud 改了渲染格式导致匹配不上，标签会退回 HUD 默认色（脚本里有兜底，能兜住"完全不上色"的情形）；那时升级本脚本，或退而求其次在 HUD 配置里设 `colors.label`（会连 Context/Usage 等次级文字一起变色）。
- 同一 Claude 进程内 `/resume` 换会话后，标签可能短暂滞留旧会话内容；重启 Claude Code 即恢复。
- 若机器上有**非 claude-hud** 的自定义 statusLine，`--install` 会拒绝覆盖；确认要换时加 `--force`。
- 显示前缀（`💬`）、截断长度和颜色在 `statusline-lastmsg.mjs` 顶部常量里改。

## 测试

```bash
node statusline-lastmsg.test.mjs              # 仓库里跑=测仓库版；装到 ~/.claude 后跑=测已装版
```

29 项断言：transcript 各种形态、冷/热扫描、`--hud` 上色/兜底/透传、`--install`/`--uninstall` 接线，以及对真实 HUD 的整链路冒烟。

## 工作原理

claude-hud 支持 `--extra-cmd`（需 `CLAUDE_HUD_ALLOW_EXTRA_CMD=1`）：每次状态栏刷新时执行一条 shell 命令，把输出的 JSON `{"label":"…"}` 渲染在第一行（50 字符上限，超宽时按分隔符换行降级）。HUD 会剥掉 label 里的 ANSI 并按 `colors.label`（默认暗灰）整段上色，所以彩色做不进 label 内容里。

本脚本因此分两层：label 模式读当前会话的 transcript（`~/.claude/projects/<项目编码>/<会话id>.jsonl`），从末尾向前找最近一条真实用户消息（跳过 `tool_result`、`isMeta`、任务通知等噪声），取首行折叠空白、截断，输出 JSON；`--hud` 模式作为 statusLine 入口，启动 HUD（内部照旧用 `--extra-cmd` 调 label 模式），再把输出里 `💬` 段的着色码替换成鲜艳色。`--install` 把 `statusLine.command` 写成：

```
<node> <本脚本> --hud
```
