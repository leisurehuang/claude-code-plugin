# claude-code-plugins

个人 Claude Code 插件 / 扩展集合。每个子目录一个独立插件，互不依赖。

| 插件 | 作用 |
|------|------|
| [claude-hud-lastmsg](./claude-hud-lastmsg) | 在 claude-hud 状态栏里实时显示你最后发给 Claude 的一条消息 |
| [claude-itsdone](./claude-itsdone) | Claude Code 等你操作（权限确认 / 提问 / 完成）时播放提示音 |

## 安装

各插件的安装方式见各自目录里的 README：

```bash
git clone <本仓库地址> && cd claude-code-plugins

# 状态栏消息概略
cd claude-hud-lastmsg && ./install.sh

# 声音提醒
cd ../claude-itsdone
npm install -g .
claude-itsdone install        # 接线 hook 到 ~/.claude/settings.json
claude-itsdone test           # 试听
```
