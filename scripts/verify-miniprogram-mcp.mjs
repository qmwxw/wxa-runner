#!/usr/bin/env node
/** 校验 miniprogram-devops MCP 在 Claude / Claude-ali / Claude-olmx / Codex / Qoder / Qoder CN 已注册，并实际握手、列出工具、调用健康检查。 */
import { existsSync, readFileSync, readlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOME = homedir();
const NAME = 'miniprogram-devops';
const CONSOLE_URL = process.env.WXA_CONSOLE_URL || 'http://127.0.0.1:3300';
const require = createRequire(join(ROOT, 'packages/mcp/dist/index.js'));
const sdkRoot = dirname(dirname(dirname(require.resolve('@modelcontextprotocol/sdk/package.json'))));
const { Client } = await import(pathToFileURL(join(sdkRoot, 'dist/esm/client/index.js')).href);
const { StdioClientTransport } = await import(pathToFileURL(join(sdkRoot, 'dist/esm/client/stdio.js')).href);

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}

function claudeFile(file) {
  if (!existsSync(file)) return check(`config: ${file}`, false, '不存在');
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    check(`claude: ${file}`, Boolean(data.mcpServers?.[NAME]));
  } catch (error) {
    check(`claude: ${file}`, false, error.message);
  }
}
for (const file of [
  join(HOME, '.claude.json'),
  join(HOME, '.claude-ali', '.claude.json'),
  join(HOME, '.claude-olmx', '.claude.json'),
  join(HOME, '.claude-codeg', '.claude.json')
]) claudeFile(file);

const codexFile = join(HOME, '.codex', 'config.toml');
check('codex: config.toml', existsSync(codexFile) && readFileSync(codexFile, 'utf8').includes(`[mcp_servers.${NAME}]`));
for (const file of [join(HOME, '.qoder-cn-codeg', 'settings.json'), join(HOME, '.qoder', 'settings.json')]) {
  if (!existsSync(file)) {
    check(`qoder: ${file}`, false, '不存在');
    continue;
  }
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    check(`qoder: ${file}`, Boolean(data.mcpServers?.[NAME]));
  } catch (error) {
    check(`qoder: ${file}`, false, error.message);
  }
}

const skill = join(ROOT, 'skills/miniprogram-devops');
for (const dir of [join(HOME, '.codeg/skills'), join(HOME, '.agents/skills'), join(HOME, '.claude/skills'), join(HOME, '.claude-ali/skills'), join(HOME, '.claude-olmx/skills'), join(HOME, '.claude-codeg/skills'), join(HOME, '.qoder/skills'), join(HOME, '.qoder-cn/skills'), join(HOME, '.codex/skills')]) {
  const target = join(dir, NAME);
  let ok = false;
  try {
    ok = existsSync(target) && readlinkSync(target) === skill;
  } catch {
    ok = false;
  }
  check(`skill: ${target}`, ok);
}

async function probe() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, 'packages/mcp/dist/index.js')],
    env: { ...process.env, WXA_CONSOLE_URL: CONSOLE_URL },
    stderr: 'ignore'
  });
  const client = new Client({ name: 'verify-miniprogram-devops', version: '0.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    check(`MCP: 握手成功，暴露 ${tools.length} 个工具`, tools.length >= 20);
    check('MCP: 包含 mini_project_preview', tools.some(tool => tool.name === 'mini_project_preview'));
    const health = await client.callTool({ name: 'mini_health', arguments: {} });
    const text = health.content?.find(item => item.type === 'text')?.text || '';
    check('MCP: mini_health 调用成功', !health.isError && text.includes('"ok": true'), text.slice(0, 120).replace(/\n/g, ' '));
  } catch (error) {
    check('MCP: 启动/握手失败', false, error.message);
  } finally {
    await client.close().catch(() => undefined);
  }
}

await probe();
console.log(failures === 0 ? '\nMINIPROGRAM_MCP_OK' : `\nMINIPROGRAM_MCP_FAILED (${failures})`);
process.exitCode = failures === 0 ? 0 : 1;