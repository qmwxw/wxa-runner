#!/usr/bin/env node
/**
 * 把 miniprogram-devops MCP / Skill 注册到 Codeg 各智能体的用户级配置。
 *
 * 只修改各智能体的用户配置文件，不重建 Codeg 主容器、不修改 Codeg 数据库。
 * 可重复执行；默认备份原文件，--dry-run 只打印计划。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOME = homedir();
const NAME = 'miniprogram-devops';
const SERVER = join(ROOT, 'packages/mcp/dist/index.js');
const SKILL = join(ROOT, 'skills/miniprogram-devops');
const CONSOLE_URL = process.env.WXA_CONSOLE_URL || 'http://127.0.0.1:3300';
const TOKEN = process.env.WXA_CONSOLE_TOKEN || '';
const DRY = process.argv.includes('--dry-run');
const BLOCK_START = '# >>> miniprogram-devops MCP (managed by scripts/register-miniprogram-mcp.mjs) >>>';
const BLOCK_END = '# <<< miniprogram-devops MCP <<<';

if (!existsSync(SERVER)) {
  console.error(`找不到 MCP 构建产物：${SERVER}\n请先运行：pnpm --filter @open-wxa/wxa-mcp build`);
  process.exit(1);
}

function backup(file) {
  if (!existsSync(file)) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = `${file}.bak-miniprogram-${stamp}`;
  if (!DRY) copyFileSync(file, target);
  return target;
}

function readJson(file) {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file} 不是合法 JSON：${error.message}`);
  }
}

function writeJson(file, data) {
  if (DRY) return;
  mkdirSync(dirname(file), { recursive: true });
  backup(file);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

const serverEntry = {
  type: 'stdio',
  command: process.execPath,
  args: [SERVER],
  env: {
    WXA_CONSOLE_URL: CONSOLE_URL,
    ...(TOKEN ? { WXA_CONSOLE_TOKEN: TOKEN } : {})
  }
};

const claudeConfigs = [
  join(HOME, '.claude.json'),
  join(HOME, '.claude-ali', '.claude.json'),
  join(HOME, '.claude-olmx', '.claude.json'),
  join(HOME, '.claude-codeg', '.claude.json')
];

for (const file of claudeConfigs) {
  const data = readJson(file);
  data.mcpServers ??= {};
  data.mcpServers[NAME] = serverEntry;
  writeJson(file, data);
  console.log(`${DRY ? '[dry-run] ' : ''}claude: ${file}`);
}

function upsertCodex() {
  const file = join(HOME, '.codex', 'config.toml');
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const block = [
    BLOCK_START,
    `[mcp_servers.${NAME}]`,
    `command = ${JSON.stringify(serverEntry.command)}`,
    `args = [${serverEntry.args.map(value => JSON.stringify(value)).join(', ')}]`,
    'startup_timeout_sec = 60',
    `env = { ${Object.entries(serverEntry.env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ')} }`,
    BLOCK_END
  ].join('\n');
  const start = existing.indexOf(BLOCK_START);
  const end = existing.indexOf(BLOCK_END);
  const next = start !== -1 && end > start
    ? `${existing.slice(0, start)}${block}${existing.slice(end + BLOCK_END.length)}`
    : `${existing.replace(/\s*$/, '')}\n\n${block}\n`;
  if (!DRY) {
    mkdirSync(dirname(file), { recursive: true });
    backup(file);
    writeFileSync(file, next);
  }
  console.log(`${DRY ? '[dry-run] ' : ''}codex: ${file}`);
}
upsertCodex();

for (const file of [join(HOME, '.qoder-cn-codeg', 'settings.json'), join(HOME, '.qoder', 'settings.json')]) {
  const data = readJson(file);
  data.mcpServers ??= {};
  data.mcpServers[NAME] = serverEntry;
  writeJson(file, data);
  console.log(`${DRY ? '[dry-run] ' : ''}qoder: ${file}`);
}

const skillDirs = [
  join(HOME, '.codeg', 'skills'),
  join(HOME, '.agents', 'skills'),
  join(HOME, '.claude', 'skills'),
  join(HOME, '.claude-ali', 'skills'),
  join(HOME, '.claude-olmx', 'skills'),
  join(HOME, '.claude-codeg', 'skills'),
  join(HOME, '.qoder', 'skills'),
  join(HOME, '.qoder-cn', 'skills'),
  join(HOME, '.codex', 'skills')
];
for (const dir of skillDirs) {
  const target = join(dir, NAME);
  if (!DRY) {
    mkdirSync(dir, { recursive: true });
    if (existsSync(target)) {
      try {
        rmSync(target, { recursive: true, force: true });
      } catch {
        // 不是本脚本创建的目录时保留，交给人工处理
      }
    }
    symlinkSync(SKILL, target, 'dir');
  }
  console.log(`${DRY ? '[dry-run] ' : ''}skill: ${target} -> ${SKILL}`);
}

console.log(`\nMCP: ${SERVER}`);
console.log(`Console: ${CONSOLE_URL}`);
console.log(DRY ? 'dry-run 完成，未写入文件' : '注册完成；重新打开对应智能体会话后生效');