#!/usr/bin/env node
// statusline-lastmsg.mjs — 在 claude-hud 状态栏里显示你最后发给 Claude 的一条消息（概略）。
//
// 原理：claude-hud 支持 `--extra-cmd`（需 CLAUDE_HUD_ALLOW_EXTRA_CMD=1），每次状态栏刷新时
// 执行一条 shell 命令，把输出的 JSON {"label": "..."} 渲染在第一行（硬上限 50 字符）。
// 本脚本读当前会话的 transcript（~/.claude/projects/<项目>/<会话id>.jsonl），从末尾向前找
// 最近一条真实的用户消息——跳过工具结果、meta 注入、命令回显、任务通知等——取首行截断后输出。
// 会话定位用环境变量 CLAUDE_CODE_SESSION_ID（Claude Code 注入给 statusLine 进程），精确不串台。
//
// 颜色：HUD 会先剥掉 label 内容里的 ANSI 转义，再按 colors.label（默认暗灰）给整段上色，
// 所以彩色没法直接写进 label。--hud 模式改为包一层：先跑 HUD，再把输出里 💬 标签前的那段
// 着色码替换成鲜艳的 COLOR（见下方可调参数），其余行原样透传。
//
// 用法：
//   node statusline-lastmsg.mjs              # label 模式（供 --hud 内部的 --extra-cmd 调用）
//   node statusline-lastmsg.mjs --hud        # 状态栏入口：跑 claude-hud 并给 💬 标签上色
//   node statusline-lastmsg.mjs --hud --debug  # 同上，另在 stderr 打印标签定位过程
//   node statusline-lastmsg.mjs --install    # 把 statusLine 接线写入 ~/.claude/settings.json
//   node statusline-lastmsg.mjs --uninstall  # 还原为纯 claude-hud statusLine
//
// 注意：重跑 `hud install`（或 /hud 里的修复）会把 statusLine.command 覆盖回纯 HUD，
// 这时再执行一次 `node ~/.claude/statusline-lastmsg.mjs --install` 即可恢复。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// ---- 可调参数 ----
const PREFIX = '💬 '; // 显示前缀（💬 占 2 个 UTF-16 单元，加空格共 3）
const MAX_LABEL = 50; // claude-hud 对 label 的硬上限（UTF-16 单元，含前缀）
// 提示文字的颜色（SGR 转义）：默认加粗 + 亮橙，和 HUD 其他段位的青/黄/品红/绿都错开。
// 想换颜色改这里：'\x1b[96m' 亮青、'\x1b[95m' 亮紫、'\x1b[38;2;255;105;180m' 真彩粉；
// 去掉开头的 '1;' 即不加粗。
const COLOR = '\x1b[1;38;5;208m';
const RESET = '\x1b[0m';
const COLD_SCAN_LIMIT = 32 * 1024 * 1024; // 无缓存时最多向前回扫的字节数
const WARM_SCAN_LIMIT = 8 * 1024 * 1024; // 有缓存时每次增量扫描的上限
const CHUNK = 1024 * 1024;

const CONFIG_DIR =
  envDir(process.env.CLAUDE_CONFIG_DIR) ?? path.join(os.homedir(), '.claude');
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const CACHE_FILE = path.join(CONFIG_DIR, 'statusline-lastmsg.cache.json');
const SETTINGS_FILE = path.join(CONFIG_DIR, 'settings.json');
const HUD_SHIM = path.join(CONFIG_DIR, 'plugins', 'claude-hud', 'statusline.mjs');

function envDir(v) {
  const t = v?.trim();
  if (!t) return undefined;
  return t === '~' || t.startsWith('~/') ? path.join(os.homedir(), t.slice(1)) : t;
}

// ---- 文本 → 概略 ----
const SKIP_RE =
  /^(<task-notification>|<local-command-stdout>|<local-command-caveat>|\[Request interrupted|This session is being continued|Caveat:)/;
const COMMAND_RE = /^<command-(message|name|args)>/;
const BUDGET = MAX_LABEL - PREFIX.length - 1; // 正文预算；-1 给省略号
const STRIP_TAGS = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/g,
  /<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g,
  /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g,
  /<task-notification>[\s\S]*?<\/task-notification>/g,
  /<ide-[a-z-]+>[\s\S]*?<\/ide-[a-z-]+>/g,
];

function cut(text, maxUnits) {
  if (text.length <= maxUnits) return text;
  let end = maxUnits - 1;
  // 不劈开代理对（emoji 等）
  if (end > 0 && text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end -= 1;
  return text.slice(0, end) + '…';
}

function toLabel(rawText) {
  const raw = rawText.trim();
  if (!raw) return null;
  if (SKIP_RE.test(raw)) return null;
  // 斜杠命令：显示 /名字 参数，而不是整段命令展开
  if (COMMAND_RE.test(raw)) {
    const name = /<command-name>([\s\S]*?)<\/command-name>/
      .exec(raw)?.[1]?.replace(/\s+/g, ' ').trim();
    if (name) {
      const args = /<command-args>([\s\S]*?)<\/command-args>/
        .exec(raw)?.[1]?.replace(/\s+/g, ' ').trim();
      return cut(name + (args ? ' ' + args : ''), BUDGET);
    }
  }
  let t = raw;
  for (const re of STRIP_TAGS) t = t.replace(re, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return cut(t, BUDGET);
}

// ---- transcript 行筛选 ----
function extractText(entry) {
  const c = entry.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.filter((b) => b?.type === 'text').map((b) => b.text).join(' ');
  }
  return '';
}

function candidateLine(lineStr) {
  // 便宜的前置筛：绝大多数行在这里就被跳过，不做 JSON.parse
  if (!lineStr.includes('"type":"user"')) return null;
  if (lineStr.includes('"tool_use_id"') || lineStr.includes('"tool-use-id"')) return null;
  let e;
  try {
    e = JSON.parse(lineStr);
  } catch {
    return null;
  }
  if (!e || e.type !== 'user') return null;
  if (e.isMeta || e.isSidechain || e.isCompactSummary) return null;
  if (e.message?.role !== 'user') return null;
  return e;
}

function labelOf(entry) {
  return toLabel(extractText(entry));
}

// ---- 定位 transcript ----
function resolveTranscript() {
  const projectsRoot = path.join(CONFIG_DIR, 'projects');
  const sid = process.env.CLAUDE_CODE_SESSION_ID?.trim();
  const proj = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const encode = (p) => p.replace(/[^A-Za-z0-9]/g, '-');
  const direct = path.join(projectsRoot, encode(proj));

  let allDirs = [];
  try {
    allDirs = fs.readdirSync(projectsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(projectsRoot, d.name));
  } catch {}

  if (sid) {
    for (const d of [...new Set([direct, ...allDirs])]) {
      const f = path.join(d, `${sid}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
    // 会话 id 在但文件不存在：宁可空着也不猜，避免串台
    return null;
  }

  // 兜底：项目目录里最新的会话 transcript（仅当 env 缺失时才会走到）
  const pool = fs.existsSync(direct) ? [direct] : allDirs;
  let best = null;
  for (const d of pool) {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isFile() || !/^[0-9a-f-]{36}\.jsonl$/.test(e.name)) continue;
      const f = path.join(d, e.name);
      try {
        const m = fs.statSync(f).mtimeMs;
        if (!best || m > best.m) best = { f, m };
      } catch {}
    }
  }
  return best?.f ?? null;
}

// ---- 扫描 ----
// 返回 { label, offset }；offset 是该行结尾（含换行）之后的字节位置，供增量扫描续用。
function scanBackward(file, size, cap) {
  const fd = fs.openSync(file, 'r');
  try {
    let buf = Buffer.alloc(0);
    let base = size; // buf[0] 对应文件内的字节偏移
    let consumed = 0;
    while (base > 0 && consumed < cap) {
      const len = Math.min(CHUNK, base);
      const chunk = Buffer.alloc(len);
      const got = fs.readSync(fd, chunk, 0, len, base - len);
      buf = Buffer.concat([chunk.subarray(0, got), buf]);
      base -= got;
      consumed += got;
    }
    const bounds = [];
    let s = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) {
        bounds.push([s, i]);
        s = i + 1;
      }
    }
    bounds.push([s, buf.length]);
    const first = base > 0 ? 1 : 0; // 首行可能被切块截断，除非已到文件头
    for (let k = bounds.length - 1; k >= first; k--) {
      const [a, b] = bounds[k];
      if (b <= a) continue;
      const lineStr = buf.toString('utf8', a, b);
      const entry = candidateLine(lineStr);
      if (!entry) continue;
      const label = labelOf(entry);
      if (!label) continue;
      return { label, offset: Math.min(base + b + 1, size) };
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function scanForward(file, from, size, skipFirstPartial) {
  const fd = fs.openSync(file, 'r');
  try {
    const len = size - from;
    if (len <= 0) return null;
    const buf = Buffer.alloc(len);
    const got = fs.readSync(fd, buf, 0, len, from);
    let s = 0;
    if (skipFirstPartial) {
      const nl = buf.indexOf(0x0a);
      if (nl === -1) return null;
      s = nl + 1;
    }
    let result = null;
    while (s < got) {
      const nl = buf.indexOf(0x0a, s);
      const e = nl === -1 ? got : nl;
      if (e > s) {
        const lineStr = buf.toString('utf8', s, e);
        const entry = candidateLine(lineStr);
        if (entry) {
          const label = labelOf(entry);
          if (label) result = { label, offset: from + e + (nl === -1 ? 0 : 1) };
        }
      }
      if (nl === -1) break;
      s = nl + 1;
    }
    return result;
  } finally {
    fs.closeSync(fd);
  }
}

// ---- 缓存：{ "<transcript 路径>": { offset, label } } ----
function readCache() {
  try {
    const v = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

function saveCache(file, offset, label) {
  const cache = readCache();
  const prev = cache[file];
  if (prev && prev.offset === offset && prev.label === label) return;
  cache[file] = { offset, label };
  try {
    const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, CACHE_FILE);
  } catch {}
}

function findLastLabel(file, debug) {
  const size = fs.statSync(file).size;
  if (size === 0) return null;
  const cache = readCache();
  const entry = cache[file];
  if (
    entry &&
    Number.isInteger(entry.offset) &&
    entry.offset > 0 &&
    entry.offset <= size &&
    typeof entry.label === 'string'
  ) {
    // 热路径：只扫上次结果之后的新增内容
    const skipFirst = entry.offset < size - WARM_SCAN_LIMIT;
    const from = Math.max(entry.offset, size - WARM_SCAN_LIMIT);
    const found = scanForward(file, from, size, skipFirst);
    if (debug) console.error(`warm scan [${from},${size}) → ${found ? 'hit' : 'keep'}`);
    if (found) {
      saveCache(file, found.offset, found.label);
      return found.label;
    }
    return entry.label;
  }
  // 冷路径：从文件尾向前找
  const found = scanBackward(file, size, Math.min(size, COLD_SCAN_LIMIT));
  if (debug) console.error(`cold scan → ${found ? 'hit' : 'miss'}`);
  if (found) {
    saveCache(file, found.offset, found.label);
    return found.label;
  }
  return null;
}

// ---- --hud：跑 claude-hud 并给 💬 标签上色 ----
// HUD 渲染出的标签形如 `<SGR>💬 …\x1b[0m`（SGR 默认 \x1b[2m 暗灰，或 colors.label 的覆盖值）。
// 行首带整体 RESET 前缀；超宽按分隔符换行后标签可能独占一行，被截断时标签段顶到行尾。
const LABEL_COLORED_TEST = /\x1b\[[0-9;]*m💬 /;
const LABEL_COLORED_RE = /\x1b\[[0-9;]*m(?=💬 )/g;
const LABEL_PLAIN_RE = /(💬 [^\x1b]*?)(?= \| | │ |$)/; // HUD 没给标签上色时兜底：包到分隔符/行尾

function recolorLine(line) {
  if (LABEL_COLORED_TEST.test(line)) return line.replace(LABEL_COLORED_RE, COLOR);
  return line.replace(LABEL_PLAIN_RE, `${COLOR}$1${RESET}`);
}

function runHud(args) {
  if (!fs.existsSync(HUD_SHIM)) {
    console.error(`找不到 claude-hud 启动器：${HUD_SHIM}\n请先安装 claude-hud 插件（claude plugin install claude-hud@claude-hud）。`);
    process.exit(1);
  }
  process.stdout.on('error', () => {}); // 下游提前关管道（EPIPE）不致命
  const debug = args.includes('--debug');
  const extraCmd = `'${process.execPath}' '${SCRIPT_PATH}'${debug ? ' --debug' : ''}`;
  const child = spawn(process.execPath, [HUD_SHIM, '--extra-cmd', extraCmd], {
    stdio: ['inherit', 'pipe', 'inherit'], // stdin 直接透传给 HUD；stdout 拦下来重新着色
    env: { ...process.env, CLAUDE_HUD_ALLOW_EXTRA_CMD: '1' },
  });
  let pending = '';
  const write = (s) => {
    try {
      process.stdout.write(s);
    } catch {}
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    pending += chunk;
    let nl = pending.indexOf('\n');
    while (nl !== -1) {
      write(recolorLine(pending.slice(0, nl)) + '\n');
      pending = pending.slice(nl + 1);
      nl = pending.indexOf('\n');
    }
  });
  child.stdout.on('end', () => {
    if (pending) write(recolorLine(pending));
  });
  child.on('error', (e) => {
    console.error(`claude-hud 启动失败：${e.message}`);
    process.exitCode = 1;
  });
  child.on('close', (code) => {
    if (code !== 0) process.exitCode = code ?? 1;
  });
}

// ---- 安装 / 还原 ----
function assertQuotable(...paths) {
  for (const p of paths) {
    if (p.includes("'")) {
      console.error(`路径含单引号，无法写入命令行：${p}`);
      process.exit(1);
    }
  }
}

function writeSettings(next) {
  fs.copyFileSync(SETTINGS_FILE, `${SETTINGS_FILE}.bak.${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 14)}`);
  const mode = fs.statSync(SETTINGS_FILE).mode;
  const tmp = `${SETTINGS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode });
  fs.renameSync(tmp, SETTINGS_FILE);
}

function currentCommand(settings) {
  return settings?.statusLine?.command ?? '';
}

function install() {
  if (!fs.existsSync(HUD_SHIM)) {
    console.error(`找不到 claude-hud 启动器：${HUD_SHIM}\n请先安装 claude-hud 插件再执行 --install。`);
    process.exit(1);
  }
  if (process.platform === 'win32') {
    console.error('Windows 的 statusLine 引号规则不同，本脚本暂不支持自动安装。');
    process.exit(1);
  }
  assertQuotable(process.execPath, SCRIPT_PATH);
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch (e) {
    if (fs.existsSync(SETTINGS_FILE)) {
      console.error(`settings.json 解析失败：${e.message}`);
      process.exit(1);
    }
  }
  const prev = currentCommand(settings);
  if (prev && !prev.includes('claude-hud') && !prev.includes(SCRIPT_PATH) && !process.argv.includes('--force')) {
    console.error(`检测到非 claude-hud 的自定义 statusLine：\n  ${prev}\n如确认要覆盖，请加 --force 重跑。`);
    process.exit(1);
  }
  const command = `'${process.execPath}' '${SCRIPT_PATH}' --hud`;
  if (prev === command) {
    console.log('statusLine 已是最新接线，无需改动。');
    return;
  }
  writeSettings({ ...settings, statusLine: { ...(settings.statusLine ?? {}), type: 'command', command } });
  console.log('已写入 statusLine：');
  console.log(`  ${command}`);
  console.log('恢复纯 HUD：node ' + SCRIPT_PATH + ' --uninstall');
}

function uninstall() {
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch (e) {
    console.error(`settings.json 读取失败：${e.message}`);
    process.exit(1);
  }
  const prev = currentCommand(settings);
  if (!prev.includes(SCRIPT_PATH)) {
    console.log('statusLine 里没有本脚本的接线，无需还原。');
    return;
  }
  assertQuotable(process.execPath, HUD_SHIM);
  const command = `'${process.execPath}' '${HUD_SHIM}'`;
  writeSettings({ ...settings, statusLine: { ...(settings.statusLine ?? {}), type: 'command', command } });
  console.log('已还原为纯 claude-hud statusLine：');
  console.log(`  ${command}`);
}

// ---- 入口 ----
function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(__doc__);
    return;
  }
  if (args.includes('--install')) return install();
  if (args.includes('--uninstall')) return uninstall();
  if (args.includes('--hud')) return runHud(args);

  const debug = args.includes('--debug');
  try {
    const file = resolveTranscript();
    if (debug) console.error(`transcript=${file ?? '(none)'}`);
    if (!file) return;
    const label = findLastLabel(file, debug);
    if (debug) console.error(`label=${label ?? '(empty)'}`);
    if (label) process.stdout.write(JSON.stringify({ label: PREFIX + label }) + '\n');
  } catch (e) {
    if (debug) console.error(e?.stack || String(e));
  }
}

const __doc__ = `statusline-lastmsg.mjs — claude-hud 状态栏显示最后一条用户消息（鲜艳色）
用法：
  node statusline-lastmsg.mjs              label 模式（供 --hud 内部 --extra-cmd 调用）
  node statusline-lastmsg.mjs --hud        状态栏入口：跑 claude-hud 并给 💬 标签上色
  node statusline-lastmsg.mjs --debug      label/--hud 模式 + stderr 调试信息
  node statusline-lastmsg.mjs --install    接线到 ~/.claude/settings.json（--force 覆盖其他自定义 statusLine）
  node statusline-lastmsg.mjs --uninstall  还原为纯 claude-hud`;

main();
