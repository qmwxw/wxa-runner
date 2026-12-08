import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../helpers';

const serverFile = path.join(REPO_ROOT, 'packages/mcp/dist/index.js');
const ready = !!process.env.WXA_MCP_TEST && fs.existsSync(serverFile);
const consoleUrl = process.env.WXA_CONSOLE_URL || 'http://127.0.0.1:3300';

describe.skipIf(!ready)('miniprogram-devops MCP', () => {
  let client: any;
  let transport: any;

  beforeAll(async () => {
    const require = createRequire(serverFile);
    const sdkRoot = path.dirname(path.dirname(path.dirname(require.resolve('@modelcontextprotocol/sdk/package.json'))));
    const { Client } = await import(pathToFileURL(path.join(sdkRoot, 'dist/esm/client/index.js')).href);
    const { StdioClientTransport } = await import(pathToFileURL(path.join(sdkRoot, 'dist/esm/client/stdio.js')).href);
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverFile],
      env: { ...process.env, WXA_CONSOLE_URL: consoleUrl },
      stderr: 'ignore'
    });
    client = new Client({ name: 'vitest-miniprogram-devops', version: '0.0.0' });
    await client.connect(transport);
  }, 30000);

  afterAll(async () => {
    await client?.close().catch(() => undefined);
  });

  it('暴露项目、页面、测试和微信工具，并返回结构化健康结果', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool: any) => tool.name);
    expect(names.length).toBeGreaterThanOrEqual(20);
    for (const name of ['mini_health', 'mini_project_list', 'mini_project_preview', 'mini_page_action', 'mini_test_run', 'mini_wechat_upload', 'mini_wechat_tasks', 'mini_wechat_task_status', 'mini_wechat_task_qrcode']) {
      expect(names).toContain(name);
    }
    expect(names).not.toContain('mini_wechat_task_cancel');
    const preview = tools.find((tool: any) => tool.name === 'mini_wechat_preview_qr');
    expect(preview.inputSchema.properties.confirmToken).toBeUndefined();
    expect(preview.inputSchema.properties.real).toBeUndefined();
    expect(preview.inputSchema.properties.confirm).toBeUndefined();
    const upload = tools.find((tool: any) => tool.name === 'mini_wechat_upload');
    expect(upload.inputSchema.properties.confirmToken).toBeUndefined();
    expect(upload.inputSchema.properties.real).toBeUndefined();
    const health = await client.callTool({ name: 'mini_health', arguments: {} });
    expect(health.isError).not.toBe(true);
    const text = health.content.find((item: any) => item.type === 'text')?.text || '';
    expect(JSON.parse(text).ok).toBe(true);
  });

  it('查询项目并返回可继续调用的结构化错误', async () => {
    const list = await client.callTool({ name: 'mini_project_list', arguments: {} });
    const payload = JSON.parse(list.content.find((item: any) => item.type === 'text')?.text || '{}');
    expect(payload.ok).toBe(true);
    expect(Array.isArray(payload.projects)).toBe(true);

    const missing = await client.callTool({ name: 'mini_project_get', arguments: { project: '__missing__' } });
    expect(missing.isError).toBe(true);
    const error = JSON.parse(missing.content.find((item: any) => item.type === 'text')?.text || '{}');
    expect(error.error.code).toBe('E_PROJECT_NOT_FOUND');
  });
});