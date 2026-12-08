import fs from 'fs';
import os from 'os';
import path from 'path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ConsoleClient, ConsoleError } from './client.js';

const client = new ConsoleClient();
const server = new McpServer({ name: 'miniprogram-devops', version: '0.1.0' });

const PROJECT = z.string().min(1).describe('项目 id，或项目名称/项目路径（如 paidadada-jifen）');
const TARGET = z.enum(['miniProgram', 'host']).optional().describe('操作目标：miniProgram（默认，小程序渲染层）或 host（宿主页面）');
const TIMEOUT = z.number().int().min(100).max(180000).optional().describe('超时毫秒数');
const CONFIRM_TOKEN = z.string().min(16).optional().describe('真实操作确认口令，必须由用户在对话中明确提供；不要猜测或复用');
const SCREENSHOT_DIR = process.env.WXA_MCP_SCREENSHOT_DIR || path.join(os.tmpdir(), 'wxa-mcp-screenshots');

function result(payload: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload as Record<string, unknown>,
    ...(isError ? { isError: true } : {})
  };
}

function errorResult(error: unknown) {
  const normalized = error instanceof ConsoleError
    ? error.toJSON()
    : { code: 'E_TOOL', message: (error as Error)?.message || String(error) };
  return result({ ok: false, error: normalized }, true);
}

function imageResult(buffer: Buffer, contentType: string, meta: Record<string, unknown>) {
  return {
    content: [
      { type: 'image' as const, data: buffer.toString('base64'), mimeType: contentType },
      { type: 'text' as const, text: JSON.stringify(meta, null, 2) }
    ],
    structuredContent: meta
  };
}

function saveScreenshot(buffer: Buffer, name: string): string {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const file = path.join(SCREENSHOT_DIR, `${name.replace(/[^a-z0-9._-]/gi, '_')}-${Date.now()}.png`);
  fs.writeFileSync(file, buffer, { mode: 0o600 });
  return file;
}

function guarded<A>(fn: (args: A) => Promise<any>) {
  return async (args: A) => {
    try {
      return await fn(args ?? ({} as A));
    } catch (error) {
      return errorResult(error);
    }
  };
}

async function resolve(reference: string) {
  return client.resolveProject(reference);
}

async function ensureRunning(reference: string) {
  const project = await resolve(reference);
  if (project.state === 'running') return project;
  await client.request(`/api/projects/${project.id}/start`, { method: 'POST', timeoutMs: 60000 });
  return resolve(reference);
}

server.registerTool('mini_health', {
  title: '小程序工作台健康检查',
  description: '检查 miniprogram-preview 后台、基础库和公共浏览器 browser-hub 是否可用。',
  inputSchema: {},
  annotations: { readOnlyHint: true }
}, guarded(async () => {
  return result({ ok: true, console: await client.request('/api/health') });
}));

server.registerTool('mini_project_list', {
  title: '列出小程序项目',
  description: '列出工作台中已添加的项目及运行状态、端口、编译状态。',
  inputSchema: {},
  annotations: { readOnlyHint: true }
}, guarded(async () => {
  const projects = await client.projects();
  return result({ ok: true, projects });
}));

server.registerTool('mini_project_discover', {
  title: '发现工作区小程序',
  description: '扫描共享工作区里的 project.config.json 和 miniprogramRoot；add=true 时自动加入工作台。',
  inputSchema: {
    add: z.boolean().optional().describe('是否把发现的项目加入工作台，默认 false')
  },
  annotations: { readOnlyHint: false }
}, guarded(async ({ add }) => {
  const { projects } = await client.request<{ projects: any[] }>('/api/projects/discover', { method: 'POST' });
  if (add) {
    for (const project of projects) {
      if (!project.added) await client.request('/api/projects', { method: 'POST', body: JSON.stringify({ path: project.path }) }).catch(() => undefined);
    }
  }
  const current = add ? await client.projects() : projects;
  return result({ ok: true, discovered: projects, projects: current });
}));

server.registerTool('mini_project_add', {
  title: '添加小程序项目',
  description: '按 project.config.json 所在目录添加项目；自动解析 miniprogramRoot 和 appid。',
  inputSchema: {
    path: z.string().min(1).describe('项目根目录（project.config.json 所在目录）'),
    name: z.string().optional().describe('显示名称，留空读取 projectname')
  },
  annotations: { readOnlyHint: false }
}, guarded(async ({ path, name }) => {
  const { project } = await client.request('/api/projects', { method: 'POST', body: JSON.stringify({ path, name }) });
  return result({ ok: true, project });
}));

server.registerTool('mini_project_get', {
  title: '查询项目详情',
  description: '返回项目配置、运行状态、端口、编译结果和预览地址。',
  inputSchema: { project: PROJECT },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project }) => {
  return result({ ok: true, project: await resolve(project) });
}));

server.registerTool('mini_project_start', {
  title: '启动小程序项目',
  description: '启动项目的独立开发服务器；返回状态、端口和预览地址。',
  inputSchema: { project: PROJECT },
  annotations: { readOnlyHint: false }
}, guarded(async ({ project }) => {
  const found = await resolve(project);
  const { project: started } = await client.request(`/api/projects/${found.id}/start`, { method: 'POST', timeoutMs: 60000 });
  return result({ ok: true, project: started });
}));

server.registerTool('mini_project_stop', {
  title: '停止小程序项目',
  description: '停止项目的开发服务器并回收端口；不会影响其他项目和公共浏览器。',
  inputSchema: { project: PROJECT },
  annotations: { readOnlyHint: false, destructiveHint: true }
}, guarded(async ({ project }) => {
  const found = await resolve(project);
  const { project: stopped } = await client.request(`/api/projects/${found.id}/stop`, { method: 'POST', timeoutMs: 30000 });
  return result({ ok: true, project: stopped });
}));

server.registerTool('mini_project_restart', {
  title: '重启小程序项目',
  description: '重启项目进程，保留项目配置和端口。',
  inputSchema: { project: PROJECT },
  annotations: { readOnlyHint: false }
}, guarded(async ({ project }) => {
  const found = await resolve(project);
  const { project: restarted } = await client.request(`/api/projects/${found.id}/restart`, { method: 'POST', timeoutMs: 60000 });
  return result({ ok: true, project: restarted });
}));

server.registerTool('mini_project_preview', {
  title: '获取预览地址',
  description: '默认自动启动项目，返回可直接打开的预览地址和指定页面地址。',
  inputSchema: {
    project: PROJECT,
    path: z.string().optional().describe('页面路径，如 pages/index/index'),
    query: z.record(z.string(), z.string()).optional().describe('页面查询参数'),
    autoStart: z.boolean().optional().describe('项目未运行时是否自动启动，默认 true')
  },
  annotations: { readOnlyHint: false }
}, guarded(async ({ project, path: pagePath, query, autoStart }) => {
  const found = autoStart === false ? await resolve(project) : await ensureRunning(project);
  if (!found.port) throw new Error('项目没有运行端口');
  const params = new URLSearchParams(query || {});
  if (pagePath) params.set('path', pagePath);
  const base = found.previewUrl || `http://127.0.0.1:${found.port}/`;
  const url = params.size ? `${base}?${params.toString()}` : base;
  return result({ ok: true, project: found, previewUrl: base, url, port: found.port });
}));

server.registerTool('mini_project_pages', {
  title: '获取页面和组件信息',
  description: '返回小程序页面列表、组件数量、当前编译状态和编译错误。',
  inputSchema: { project: PROJECT },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project }) => {
  const found = await resolve(project);
  const pages = await client.request(`/api/projects/${found.id}/pages`);
  return result({
    ok: true,
    project: found,
    pages: pages.pages,
    components: found.lastBuild?.components ?? null,
    build: found.lastBuild,
    buildError: pages.buildError || found.lastBuild?.error || null
  });
}));

server.registerTool('mini_page_navigate', {
  title: '页面导航',
  description: '在项目预览中打开指定页面（整页加载）；返回当前页面和 URL。',
  inputSchema: {
    project: PROJECT,
    path: z.string().min(1).describe('页面路径，如 pages/board/board'),
    query: z.record(z.string(), z.string()).optional().describe('查询参数'),
    timeout: TIMEOUT
  },
  annotations: { readOnlyHint: false }
}, guarded(async ({ project, path: pagePath, query, timeout }) => {
  const found = await ensureRunning(project);
  await client.request(`/api/projects/${found.id}/debug/actions`, {
    method: 'POST',
    body: JSON.stringify({ action: 'navigate', path: pagePath, query }),
    timeoutMs: timeout || 60000
  });
  return result({ ok: true, state: await client.request(`/api/projects/${found.id}/debug/state`) });
}));

server.registerTool('mini_page_action', {
  title: '页面交互与断言',
  description: '点击、填写、按键、执行脚本、等待或断言。默认操作小程序渲染层（miniProgram），也可指定 host。',
  inputSchema: {
    project: PROJECT,
    action: z.enum(['click', 'fill', 'press', 'evaluate', 'waitFor', 'assert', 'waitForPage', 'callPageMethod']),
    selector: z.string().optional().describe('CSS 选择器（click/fill/waitFor/assert 用）'),
    value: z.string().optional().describe('fill 的输入内容'),
    key: z.string().optional().describe('press 的按键'),
    script: z.string().optional().describe('evaluate 在目标窗口执行的 JS'),
    expression: z.string().optional().describe('assert 的 JS 布尔表达式'),
    text: z.string().optional().describe('assert 时元素应包含的文本'),
    path: z.string().optional().describe('waitForPage 的页面路径'),
    method: z.string().optional().describe('callPageMethod 的页面方法名'),
    args: z.array(z.unknown()).optional().describe('callPageMethod 参数'),
    target: TARGET,
    timeout: TIMEOUT
  },
  annotations: { readOnlyHint: false }
}, guarded(async (args) => {
  const found = await ensureRunning(args.project);
  const body: Record<string, unknown> = {
    action: args.action,
    selector: args.selector,
    value: args.value,
    key: args.key,
    script: args.script,
    expression: args.expression,
    text: args.text,
    path: args.path,
    method: args.method,
    args: args.args,
    target: args.target,
    timeout: args.timeout
  };
  const response = await client.request(`/api/projects/${found.id}/debug/actions`, {
    method: 'POST', body: JSON.stringify(body), timeoutMs: args.timeout || 60000
  });
  return result({ ok: true, result: response?.result, state: response?.result ? undefined : response });
}));

server.registerTool('mini_page_state', {
  title: '获取页面状态',
  description: '返回当前页面路径、页面 data、运行时错误、console 和网络请求摘要。',
  inputSchema: { project: PROJECT, limit: z.number().int().min(1).max(1000).optional() },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project, limit }) => {
  const found = await ensureRunning(project);
  const state = await client.request(`/api/projects/${found.id}/debug/state?limit=${limit || 200}`);
  return result({ ok: true, state });
}));

server.registerTool('mini_screenshot', {
  title: '页面截图',
  description: '截取手机模拟器页面，返回图片内容和本地保存路径；可用于视觉验收。',
  inputSchema: {
    project: PROJECT,
    path: z.string().optional().describe('先打开指定页面再截图'),
    fullPage: z.boolean().optional().describe('是否截整页')
  },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project, path: pagePath, fullPage }) => {
  const found = await ensureRunning(project);
  if (pagePath) {
    await client.request(`/api/projects/${found.id}/debug/actions`, { method: 'POST', body: JSON.stringify({ action: 'navigate', path: pagePath }) });
  }
  const { buffer, contentType } = await client.screenshot(found.id, { fullPage });
  const file = saveScreenshot(buffer, `${found.name || found.id}-${pagePath || 'home'}`);
  return imageResult(buffer, contentType, { ok: true, projectId: found.id, file, bytes: buffer.length, page: pagePath || null });
}));

server.registerTool('mini_console', {
  title: '控制台与编译错误',
  description: '返回编译错误、项目日志和浏览器 console/pageerror；level=error 时只看错误。',
  inputSchema: {
    project: PROJECT,
    level: z.enum(['all', 'error', 'warn']).optional().describe('默认 error'),
    limit: z.number().int().min(1).max(1000).optional()
  },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project, level, limit }) => {
  const found = await resolve(project);
  let state: any = null;
  if (found.state === 'running') state = await client.request(`/api/projects/${found.id}/debug/state`).catch(() => null);
  const all = state?.console || [];
  const consoleEntries = (level || 'error') === 'all'
    ? all
    : all.filter((line: any) => line.level === level || (level === undefined && line.level === 'error'));
  return result({
    ok: true,
    compileError: found.lastBuild && !found.lastBuild.ok ? found.lastBuild.error : null,
    build: found.lastBuild,
    console: consoleEntries.slice(-(limit || 200)),
    runtimeErrors: state?.errors || [],
    logs: await client.request(`/api/projects/${found.id}/logs`).then((value: any) => value.logs.slice(-(limit || 200))).catch(() => [])
  });
}));

server.registerTool('mini_network', {
  title: '网络请求记录',
  description: '返回浏览器网络请求；failuresOnly=true 时只返回失败或 4xx/5xx 的请求。',
  inputSchema: {
    project: PROJECT,
    failuresOnly: z.boolean().optional().describe('只看失败/4xx/5xx，默认 false'),
    limit: z.number().int().min(1).max(1000).optional()
  },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project, failuresOnly, limit }) => {
  const found = await ensureRunning(project);
  const state = await client.request(`/api/projects/${found.id}/debug/state`);
  const records = (state as any).network || [];
  const filtered = failuresOnly ? records.filter((item: any) => item.failed || (item.status !== undefined && item.status >= 400)) : records;
  return result({ ok: true, network: filtered.slice(-(limit || 200)), total: records.length });
}));

server.registerTool('mini_mock_get', {
  title: '读取 Mock/Setup',
  description: '读取当前项目的后台 setup 源码（storage、network.routes、cloud 等）。',
  inputSchema: { project: PROJECT },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project }) => {
  const found = await resolve(project);
  return result({ ok: true, setup: await client.request(`/api/projects/${found.id}/setup`) });
}));

server.registerTool('mini_mock_set', {
  title: '保存 Mock/Setup',
  description: '保存后台 setup 并重启项目。可以配置 storage、mock、network.routes 和 cloud 本地云开发 mock。',
  inputSchema: {
    project: PROJECT,
    source: z.string().min(1).describe('setup 源码（export default {...}）')
  },
  annotations: { readOnlyHint: false }
}, guarded(async ({ project, source }) => {
  const found = await resolve(project);
  const { project: updated } = await client.request(`/api/projects/${found.id}/setup`, { method: 'PUT', body: JSON.stringify({ source }) });
  return result({ ok: true, project: updated });
}));

server.registerTool('mini_test_list', {
  title: '列出回归测试',
  description: '列出固定回归测试场景和最近报告。',
  inputSchema: { project: PROJECT },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project }) => {
  const found = await resolve(project);
  return result({ ok: true, ...(await client.request(`/api/projects/${found.id}/tests`)) });
}));

server.registerTool('mini_test_run', {
  title: '运行回归测试',
  description: '自动启动项目并运行固定测试场景，返回逐步结果、console 错误、网络失败和截图列表。',
  inputSchema: {
    project: PROJECT,
    scenario: z.string().optional().describe('场景文件名或名称，默认 paidadada.json')
  },
  annotations: { readOnlyHint: false }
}, guarded(async ({ project, scenario }) => {
  const found = await ensureRunning(project);
  const { report } = await client.request(`/api/projects/${found.id}/tests/run`, {
    method: 'POST', body: JSON.stringify({ scenario }), timeoutMs: 180000
  });
  return result({ ok: report.ok, report });
}));

server.registerTool('mini_test_reports', {
  title: '测试报告列表',
  description: '列出项目最近的测试报告摘要。',
  inputSchema: { project: PROJECT },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project }) => {
  const found = await resolve(project);
  return result({ ok: true, reports: await client.request(`/api/projects/${found.id}/tests/reports`).then((value: any) => value.reports) });
}));

server.registerTool('mini_test_report', {
  title: '读取测试报告',
  description: '按 reportId 读取完整测试报告和失败详情。',
  inputSchema: { project: PROJECT, reportId: z.string().min(1) },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project, reportId }) => {
  const found = await resolve(project);
  return result({ ok: true, report: await client.request(`/api/projects/${found.id}/tests/reports/${encodeURIComponent(reportId)}`).then((value: any) => value.report) });
}));

server.registerTool('mini_test_screenshot', {
  title: '测试报告截图',
  description: '返回测试报告中某张截图的图片内容。',
  inputSchema: {
    project: PROJECT,
    reportId: z.string().min(1),
    name: z.string().min(1).describe('截图文件名，如 final.png、board.png')
  },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project, reportId, name }) => {
  const found = await resolve(project);
  const { buffer, contentType } = await client.testScreenshot(found.id, reportId, name);
  return imageResult(buffer, contentType, { ok: true, projectId: found.id, reportId, name });
}));

server.registerTool('mini_wechat_status', {
  title: '微信 CI 状态',
  description: '返回 AppID、私钥是否配置（只返回指纹，不返回私钥）、真实 CI 开关和项目合法性。',
  inputSchema: { project: PROJECT },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project }) => {
  const found = await resolve(project);
  return result({ ok: true, status: await client.request(`/api/projects/${found.id}/wechat/status`).then((value: any) => value.status) });
}));

server.registerTool('mini_wechat_preview_qr', {
  title: '微信预览二维码',
  description: '默认 dry-run 生成流程验证二维码；真实调用需要 real=true、confirm=true、用户明确提供的确认口令，以及后台开关、AppID 白名单和私钥。远程模式会自动等待任务完成并返回二维码。',
  inputSchema: {
    project: PROJECT,
    desc: z.string().optional(),
    real: z.boolean().optional().describe('是否真实调用官方 miniprogram-ci，默认 false'),
    confirm: z.boolean().optional().describe('真实调用必须显式 true'),
    confirmToken: CONFIRM_TOKEN
  },
  annotations: { readOnlyHint: false, openWorldHint: true }
}, guarded(async ({ project, desc, real, confirm, confirmToken }) => {
  const found = await resolve(project);
  const response = await client.request(`/api/projects/${found.id}/wechat/preview`, {
    method: 'POST', body: JSON.stringify({ desc, real, confirm, confirmToken }), timeoutMs: 180000
  });
  const meta: Record<string, unknown> = { ok: response.ok, dryRun: response.dryRun, mode: response.mode, appid: response.appid, message: response.message, task: response.task, taskId: response.taskId };
  let qrcodeData = response.qrcodeDataUrl;
  if (response.taskId && !qrcodeData) {
    try {
      const task = await waitForWechatTask(found.id, response.taskId, 180000);
      meta.task = task;
      if (task.status !== 'success') throw new Error(task.error?.message || `远程任务 ${task.status}`);
      const image = await client.wechatQrcode(found.id, task.id);
      const file = saveScreenshot(image.buffer, `${found.name || found.id}-wechat-qr`);
      meta.file = file;
      return imageResult(image.buffer, image.contentType, meta);
    } catch (error) {
      meta.warning = (error as Error).message;
      return result(meta);
    }
  }
  const match = /^data:image\/png;base64,(.+)$/.exec(String(qrcodeData || ''));
  if (match) {
    const buffer = Buffer.from(match[1], 'base64');
    const file = saveScreenshot(buffer, `${found.name || found.id}-wechat-qr`);
    meta.file = file;
    return imageResult(buffer, 'image/png', meta);
  }
  return result(meta);
}));

server.registerTool('mini_wechat_upload', {
  title: '上传微信开发版本',
  description: '默认 dry-run 校验；真实上传需要 real=true、confirm=true、用户明确提供的确认口令，以及后台开关、AppID 白名单和私钥。远程模式返回异步任务，请用 mini_wechat_task_status 查询。只上传开发版本，不提交审核、不正式发布。',
  inputSchema: {
    project: PROJECT,
    version: z.string().min(1).describe('版本号，如 1.2.3'),
    desc: z.string().min(1).describe('版本描述'),
    real: z.boolean().optional().describe('真实上传，默认 false'),
    confirm: z.boolean().optional().describe('真实上传必须显式 true'),
    confirmToken: CONFIRM_TOKEN
  },
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
}, guarded(async ({ project, version, desc, real, confirm, confirmToken }) => {
  const found = await resolve(project);
  return result(await client.request(`/api/projects/${found.id}/wechat/upload`, {
    method: 'POST', body: JSON.stringify({ version, desc, real, confirm, confirmToken }), timeoutMs: 180000
  }));
}));

server.registerTool('mini_wechat_history', {
  title: '微信上传历史',
  description: '返回当前 AppID 的预览/上传历史（远程模式合并远程任务，不包含私钥）。',
  inputSchema: { project: PROJECT },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project }) => {
  const found = await resolve(project);
  return result({ ok: true, history: await client.request(`/api/projects/${found.id}/wechat/history`).then((value: any) => value.history) });
}));

server.registerTool('mini_wechat_tasks', {
  title: '微信 CI 远程任务列表',
  description: '列出当前项目 AppID 的远程 CI 任务；不返回任何私钥或 Token。',
  inputSchema: {
    project: PROJECT,
    limit: z.number().int().min(1).max(200).optional()
  },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project, limit }) => {
  const found = await resolve(project);
  return result({ ok: true, tasks: await client.request(`/api/projects/${found.id}/wechat/tasks?limit=${limit || 50}`).then((value: any) => value.tasks) });
}));

server.registerTool('mini_wechat_task_status', {
  title: '微信 CI 远程任务状态',
  description: '查询远程 CI 任务的排队、执行进度、错误和结果；任务必须属于当前项目 AppID。',
  inputSchema: { project: PROJECT, taskId: z.string().min(1) },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project, taskId }) => {
  const found = await resolve(project);
  return result({ ok: true, task: await client.request(`/api/projects/${found.id}/wechat/tasks/${encodeURIComponent(taskId)}`).then((value: any) => value.task) });
}));

server.registerTool('mini_wechat_task_qrcode', {
  title: '微信 CI 任务二维码',
  description: '返回远程预览任务生成的二维码图片；任务未成功或没有二维码时返回错误。',
  inputSchema: { project: PROJECT, taskId: z.string().min(1) },
  annotations: { readOnlyHint: true }
}, guarded(async ({ project, taskId }) => {
  const found = await resolve(project);
  const image = await client.wechatQrcode(found.id, taskId);
  return imageResult(image.buffer, image.contentType, { ok: true, projectId: found.id, taskId });
}));

server.registerTool('mini_wechat_task_cancel', {
  title: '取消微信 CI 远程任务',
  description: '取消排队中的任务；已经开始的上传无法保证撤销，最终以微信侧结果为准。',
  inputSchema: { project: PROJECT, taskId: z.string().min(1) },
  annotations: { readOnlyHint: false, destructiveHint: true }
}, guarded(async ({ project, taskId }) => {
  const found = await resolve(project);
  return result(await client.request(`/api/projects/${found.id}/wechat/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST' }));
}));

async function waitForWechatTask(projectId: string, taskId: string, timeoutMs: number): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = await client.request(`/api/projects/${projectId}/wechat/tasks/${encodeURIComponent(taskId)}`).then((value: any) => value.task);
    if (['success', 'failed', 'cancelled', 'interrupted'].includes(task.status)) return task;
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
  throw new Error('等待远程任务超时；可稍后用 mini_wechat_task_status 继续查询');
}

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[miniprogram-devops] MCP server 已启动，后台：${client.base}`);
}

main().catch(error => {
  console.error('[miniprogram-devops] MCP server 启动失败：', error);
  process.exit(1);
});