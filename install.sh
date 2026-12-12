#!/bin/sh
# claude-hud-lastmsg 一键安装：把"最后一条消息概略"接到 claude-hud 状态栏上。
# 前置：Claude Code、Node.js ≥18；claude-hud 插件未装时本脚本会提示安装命令。
set -e

SRC_DIR=$(cd "$(dirname "$0")" && pwd)

# 1) Node.js
if ! command -v node >/dev/null 2>&1; then
  echo "✗ 需要 Node.js（建议 ≥18）。先安装（https://nodejs.org 或 nvm），再重跑本脚本。"
  exit 1
fi

# 2) claude-hud 插件（statusLine 接线依赖它的启动器）
SHIM="$HOME/.claude/plugins/claude-hud/statusline.mjs"
if [ ! -f "$SHIM" ]; then
  echo "✗ 未检测到 claude-hud 插件。请先安装："
  echo "    claude plugin install claude-hud@claude-hud"
  echo "  （或在 Claude Code 会话里输入 /plugin 搜索安装），然后重跑本脚本。"
  exit 1
fi

# 3) 拷贝脚本并接线
install -m 755 "$SRC_DIR/statusline-lastmsg.mjs" "$HOME/.claude/statusline-lastmsg.mjs"
[ -f "$SRC_DIR/statusline-lastmsg.test.mjs" ] && cp "$SRC_DIR/statusline-lastmsg.test.mjs" "$HOME/.claude/statusline-lastmsg.test.mjs"
node "$HOME/.claude/statusline-lastmsg.mjs" --install

echo
echo "✓ 完成。状态栏刷新后即可看到："
echo "    [模型] │ 项目 git:(分支) │ 💬 你最后一条消息…"
echo "  还原纯 HUD：node ~/.claude/statusline-lastmsg.mjs --uninstall"
