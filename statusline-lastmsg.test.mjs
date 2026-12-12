#!/usr/bin/env node
// statusline-lastmsg.mjs 的测试：构造假 transcript，各种形态 + 冷/热/兜底路径全覆盖。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = path.join(process.env.HOME, '.claude', 'statusline-lastmsg.mjs');
const CFG = '/tmp/sl-config';
const PROJ = '/tmp/slproj';
const DIR_MAIN = path.join(CFG, 'projects', '-tmp-slproj');
const DIR_OTHER = path.join(CFG, 'projects', '-tmp-otherdir');
const SID_A = 'aaaa0000-0000-0000-0000-000000000001';
const SID_B = 'bbbb0000-0000-0000-0000-000000000002';

fs.rmSync(CFG, { recursive: true, force: true });
fs.mkdirSync(DIR_MAIN, { recursive: true });
fs.mkdirSync(DIR_OTHER, { recursive: true });

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`); }
}

const A = (type, extra = {}, message) => JSON.stringify({ type, isSidechain: false, userType: 'external', ...extra, message });
const userText = (text, extra = {}) => A('user', extra, { role: 'user', content: text });
const toolResult = (id, content) => A('user', {}, { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] });
const assistant = (text) => A('assistant', {}, { role: 'assistant', content: [{ type: 'text', text }] });

function run(envOverrides, args = []) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { CLAUDE_CONFIG_DIR: CFG, CLAUDE_PROJECT_DIR: PROJ, ...envOverrides },
  });
  return { out: r.stdout.trim(), err: r.stderr, status: r.status };
}
function labelOf(envOverrides) {
  const { out } = run(envOverrides);
  if (!out) return null;
  try {
    const data = JSON.parse(out); // 模拟 claude-hud extraCmdLabel 的 JSON 分支
    return typeof data === 'object' && data ? data.label : undefined;
  } catch {
    return `<not-json: ${out}>`;
  }
}

const LONG = '这是一条特别长的中文消息用来测试截断行为'.repeat(4); // 76 字符
const fA = path.join(DIR_MAIN, `${SID_A}.jsonl`);

// ---- 夹具 A：多种形态，最后一条是长中文消息 ----
fs.writeFileSync(fA, [
  assistant('开场白'),
  userText('你好，世界'),
  toolResult('call_1', '工具输出 '.repeat(200)),
  assistant('中间回复'),
  A('user', { isMeta: true }, { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /x' }] }),
  userText('<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>call_x</tool-use-id>\n</task-notification>'),
  userText('[Request interrupted by user]'),
  userText('<command-message>dev-flow</command-message>\n<command-name>/dev-flow</command-name>\n<command-args>实现登录功能</command-args>\n\n# dev-flow 全文展开……'),
  userText('看看这个\n<system-reminder>\nsome recalled memory\n</system-reminder>'),
  toolResult('call_2', 'ok'),
  userText(LONG),
].join('\n') + '\n');

check('A: 长中文截断+前缀', labelOf({ CLAUDE_CODE_SESSION_ID: SID_A }),
  '💬 ' + LONG.slice(0, 45) + '…');
check('A: label 总长 ≤ 50', labelOf({ CLAUDE_CODE_SESSION_ID: SID_A }).length <= 50, true);

// ---- 热路径：追加工具结果和新消息 ----
fs.appendFileSync(fA, [toolResult('call_3', 'more'), assistant('x'), userText('新消息来了')].join('\n') + '\n');
check('A: 热路径命中新消息', labelOf({ CLAUDE_CODE_SESSION_ID: SID_A }), '💬 新消息来了');

// ---- 冷路径（清缓存）+ 特殊尾部形态 ----
fs.rmSync(path.join(CFG, 'statusline-lastmsg.cache.json'), { force: true });
fs.writeFileSync(fA, [
  userText('最早的真实消息'),
  toolResult('call_1', 'x'),
  A('user', { isMeta: true }, { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /x' }] }),
  userText('<task-notification>\n<task-id>b2</task-id>\n</task-notification>'),
  userText('[Request interrupted by user for tool use]'),
  userText('<local-command-stdout>Set model to something</local-command-stdout>'),
].join('\n') + '\n');
check('A: 尾部全是噪声时回退到真实消息', labelOf({ CLAUDE_CODE_SESSION_ID: SID_A }), '💬 最早的真实消息');

// ---- 斜杠命令（无参数）作为最后一条 ----
fs.rmSync(path.join(CFG, 'statusline-lastmsg.cache.json'), { force: true });
fs.writeFileSync(fA, [
  userText('之前的话'),
  userText('<command-name>/model</command-name>\n            <command-message>model</command-message>\n          </command-name>'),
].join('\n') + '\n');
check('A: 斜杠命令提取', labelOf({ CLAUDE_CODE_SESSION_ID: SID_A }), '💬 /model');

// ---- JSON 数字陷阱（HUD 会先 JSON.parse，必须走 label 字段）----
fs.rmSync(path.join(CFG, 'statusline-lastmsg.cache.json'), { force: true });
fs.writeFileSync(fA, [userText('之前的话'), userText('1')].join('\n') + '\n');
check('A: 纯数字消息', labelOf({ CLAUDE_CODE_SESSION_ID: SID_A }), '💬 1');

// ---- 多行消息折叠为一行 ----
fs.rmSync(path.join(CFG, 'statusline-lastmsg.cache.json'), { force: true });
fs.writeFileSync(fA, [userText('第一行\n第二行\n\n第三行')].join('\n') + '\n');
check('A: 多行折叠', labelOf({ CLAUDE_CODE_SESSION_ID: SID_A }), '💬 第一行 第二行 第三行');

// ---- 图片消息（无文本）回退到上一条 ----
fs.rmSync(path.join(CFG, 'statusline-lastmsg.cache.json'), { force: true });
fs.writeFileSync(fA, [
  userText('文字消息'),
  A('user', {}, { role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'xx' } }] }),
].join('\n') + '\n');
check('A: 纯图片回退', labelOf({ CLAUDE_CODE_SESSION_ID: SID_A }), '💬 文字消息');

// ---- 会话 id 找不到文件 → 宁可空 ----
check('A: 未知会话 id 输出为空', labelOf({ CLAUDE_CODE_SESSION_ID: 'cccc0000-0000-0000-0000-000000000003' }), null);

// ---- 扫描全部项目目录兜底 ----
const fB = path.join(DIR_OTHER, `${SID_B}.jsonl`);
fs.rmSync(path.join(CFG, 'statusline-lastmsg.cache.json'), { force: true });
fs.writeFileSync(fB, [userText('<command-message>dev-flow</command-message>\n<command-name>/dev-flow</command-name>\n<command-args>需求B</command-args>'), toolResult('t', 'x')].join('\n') + '\n');
check('B: 跨目录按会话 id 命中', labelOf({ CLAUDE_CODE_SESSION_ID: SID_B, CLAUDE_PROJECT_DIR: '/tmp/不存在的项目' }), '💬 /dev-flow 需求B');

// ---- 无会话 id：直接目录不存在 → 全目录取最新 mtime ----
fs.utimesSync(fA, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000)); // fA 旧
fs.rmSync(path.join(CFG, 'statusline-lastmsg.cache.json'), { force: true });
check('B: 无 id 且项目目录缺失→全目录最新', labelOf({ CLAUDE_PROJECT_DIR: '/tmp/不存在的项目' }), '💬 /dev-flow 需求B'); // 全目录里 fB 最新
// 项目目录存在 → 只扫自己目录，取其中最新
check('B: 无 id 只扫本项目目录', labelOf({}), '💬 文字消息'); // fA 是 -tmp-slproj 里唯一文件
fs.utimesSync(fA, new Date(), new Date());

// ---- 文件收缩 → 缓存失效，冷扫 ----
fs.rmSync(path.join(CFG, 'statusline-lastmsg.cache.json'), { force: true });
fs.writeFileSync(fA, [userText('很长的旧内容'), userText('收缩后的消息')].join('\n') + '\n');
check('A: 文件收缩后冷扫', labelOf({ CLAUDE_CODE_SESSION_ID: SID_A }), '💬 收缩后的消息');

// ---- 大文件性能：6MB 工具结果行 ----
fs.rmSync(path.join(CFG, 'statusline-lastmsg.cache.json'), { force: true });
fs.writeFileSync(fA, [userText('性能测试消息'), toolResult('call_big', 'x'.repeat(6 * 1024 * 1024)), userText('最末尾消息')].join('\n') + '\n');
const t0 = Date.now();
const perf = labelOf({ CLAUDE_CODE_SESSION_ID: SID_A });
const ms = Date.now() - t0;
check('A: 大工具结果后仍取对消息', perf, '💬 最末尾消息');
console.log(`  (cold scan over 6MB took ${ms}ms)`);

// ---- 什么都没有 → 空输出、退出码 0 ----
const empty = run({ CLAUDE_CODE_SESSION_ID: 'dddd0000-0000-0000-0000-000000000004' });
check('空会话退出码', empty.status, 0);
check('空会话无输出', empty.out, '');

// ---- --debug 不污染 stdout ----
const dbg = run({ CLAUDE_CODE_SESSION_ID: SID_A }, ['--debug']);
check('debug 模式 stdout 仍是纯 JSON', (() => { try { return typeof JSON.parse(dbg.out).label; } catch { return 'invalid'; } })(), 'string');

// ---- 真实会话冒烟：找本机最新的会话 transcript，要求标签非空（不绑定具体内容，任何机器都能跑）----
{
  const projects = path.join(process.env.HOME, '.claude', 'projects');
  let newest = null;
  try {
    for (const d of fs.readdirSync(projects, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      for (const f of fs.readdirSync(path.join(projects, d.name), { withFileTypes: true })) {
        if (!f.isFile() || !/^[0-9a-f-]{36}\.jsonl$/.test(f.name)) continue;
        const p = path.join(projects, d.name, f.name);
        const m = fs.statSync(p).mtimeMs;
        if (!newest || m > newest.m) newest = { p, m };
      }
    }
  } catch {}
  if (newest) {
    const sid = path.basename(newest.p, '.jsonl');
    const real = labelOf({ CLAUDE_CODE_SESSION_ID: sid, CLAUDE_CONFIG_DIR: path.join(process.env.HOME, '.claude') });
    console.log(`REAL 最新会话 ${sid.slice(0, 8)}… 标签: ${JSON.stringify(real)}`);
    check('REAL: 标签非空且带 💬 前缀', typeof real === 'string' && real.startsWith('💬 '), true);
  } else {
    console.log('REAL: 跳过（本机没有会话 transcript）');
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
