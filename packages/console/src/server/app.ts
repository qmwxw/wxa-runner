import express, { NextFunction, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { ProjectManager } from '../projects/ProjectManager';
import type { ProjectView, TestScenario } from '../shared/types';
import type { ScenarioRunner } from '../testing/ScenarioRunner';
import type { CiSyncService } from '../wechat/CiSyncService';
import type { WechatCi } from '../wechat/WechatCi';

export interface ConsoleAppOptions {
  webDir: string;
  manager: ProjectManager;
  runner?: ScenarioRunner;
  wechat?: WechatCi;
  ciSync?: CiSyncService;
}

export function createApp({ webDir, manager, runner, wechat, ciSync }: ConsoleAppOptions): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use(express.json({ limit: '2mb' }));

  // 仅限内网部署：管理后台不校验登录态。真实微信操作仍由工作台一次性授权保护。
  app.use('/api', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, x-wxa-actor, x-wxa-confirm-flow');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  app.get('/api/health', asyncHandler(async (_req, res) => {
    res.json(await manager.health());
  }));

  app.get('/api/workspace', (_req, res) => {
    res.json({ roots: manager.guard.allowedRoots });
  });

  app.get('/api/projects', (req, res) => {
    res.json({ projects: manager.list().map(project => withPreview(req, project)) });
  });

  app.post('/api/projects/discover', (_req, res) => {
    res.json({ projects: manager.discover() });
  });

  app.post('/api/projects', (req, res) => {
    const body = req.body || {};
    if (!body.path || typeof body.path !== 'string') throw httpError(400, '需要 path');
    res.status(201).json({ project: manager.add(body.path, typeof body.name === 'string' ? body.name : undefined) });
  });

  app.get('/api/projects/:id', (req, res) => {
    res.json({ project: withPreview(req, mustProject(manager, req.params.id)) });
  });

  app.patch('/api/projects/:id', (req, res) => {
    res.json({ project: manager.update(req.params.id, req.body || {}) });
  });

  app.delete('/api/projects/:id', asyncHandler(async (req, res) => {
    const revokeRemote = req.body?.revokeRemote === true;
    const revokeKey = req.body?.revokeKey === true;
    if (revokeRemote && String(req.headers['x-wxa-confirm-flow'] || '') !== 'admin-ui') {
      throw httpError(403, '撤销远端 CI 授权只能由 NAS 工作台确认流程发起');
    }
    if (revokeRemote && req.body?.confirm !== true) throw httpError(400, '撤销远端 CI 授权需要管理员确认');
    if (revokeRemote && !ciSync) throw httpError(503, 'CI 同步服务未启用，不能撤销远端授权');
    ciSync?.projectRemoved(req.params.id, { actor: requestActor(req) }, { revokeRemote, revokeKey });
    await manager.remove(req.params.id);
    res.status(204).end();
  }));

  for (const action of ['start', 'stop', 'restart'] as const) {
    app.post(`/api/projects/:id/${action}`, asyncHandler(async (req, res) => {
      const project = await manager[action](req.params.id);
      res.json({ project: withPreview(req, project) });
    }));
  }

  app.get('/api/projects/:id/pages', asyncHandler(async (req, res) => {
    const project = mustProject(manager, req.params.id);
    const pages = await manager.pages(req.params.id);
    res.json({ pages, buildError: project.lastBuild && !project.lastBuild.ok ? project.lastBuild.error : null });
  }));

  app.get('/api/projects/:id/logs', (req, res) => {
    res.json({ logs: manager.logs(req.params.id) });
  });

  app.get('/api/projects/:id/events', (req, res) => {
    const project = manager.get(req.params.id);
    if (!project) return res.status(404).json({ error: '项目不存在' });
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });
    const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    send({ type: 'snapshot', data: withPreview(req, project) });
    const unsubscribe = manager.subscribe(req.params.id, event => send(event));
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      res.end();
    };
    req.on('close', cleanup);
  });

  app.get('/api/projects/:id/setup', (req, res) => {
    res.json(manager.readSetup(req.params.id));
  });

  app.put('/api/projects/:id/setup', (req, res) => {
    const source = req.body?.source;
    if (typeof source !== 'string' || !source.trim()) throw httpError(400, '需要 source');
    res.json({ project: manager.writeSetup(req.params.id, source) });
  });

  app.delete('/api/projects/:id/setup', (req, res) => {
    res.json({ project: manager.clearSetup(req.params.id) });
  });


  app.get('/api/tests/scenarios', (req, res) => {
    if (!runner) throw httpError(503, '测试运行器未启用');
    res.json({ scenarios: runner.listScenarios(req.query.projectId ? String(req.query.projectId) : undefined) });
  });


  app.get('/api/ci/state', (req, res) => {
    if (!ciSync) throw httpError(503, 'CI 同步服务未启用');
    res.json({ state: ciSync.dashboard(req.query.candidates === '1') });
  });

  app.post('/api/ci/sync', asyncHandler(async (_req, res) => {
    if (!ciSync) throw httpError(503, 'CI 同步服务未启用');
    await ciSync.syncNow('manual');
    res.json({ state: ciSync.dashboard(true) });
  }));

  app.get('/api/projects/:id/ci/status', asyncHandler(async (req, res) => {
    if (!ciSync) throw httpError(503, 'CI 同步服务未启用');
    res.json({ project: await ciSync.check(req.params.id) });
  }));

  app.post('/api/projects/:id/ci/approve', asyncHandler(async (req, res) => {
    if (!ciSync) throw httpError(503, 'CI 同步服务未启用');
    requireAdminConfirm(req);
    const result = await ciSync.approve(req.params.id, { actor: requestActor(req) }, {
      syncKey: req.body?.syncKey === true
    });
    res.json(result);
  }));

  app.post('/api/projects/:id/ci/revoke', asyncHandler(async (req, res) => {
    if (!ciSync) throw httpError(503, 'CI 同步服务未启用');
    requireAdminConfirm(req);
    const project = await ciSync.revoke(req.params.id, { actor: requestActor(req) }, {
      revokeRemote: req.body?.revokeRemote !== false,
      revokeKey: req.body?.revokeKey === true
    });
    res.json({ project });
  }));

  app.post('/api/projects/:id/ci/sync', asyncHandler(async (req, res) => {
    if (!ciSync) throw httpError(503, 'CI 同步服务未启用');
    await ciSync.syncNow('project');
    res.json({ project: await ciSync.check(req.params.id) });
  }));

  app.post('/api/projects/:id/ci/key/sync', asyncHandler(async (req, res) => {
    if (!ciSync) throw httpError(503, 'CI 同步服务未启用');
    requireAdminConfirm(req);
    res.json(await ciSync.syncKey(req.params.id, {
      actor: requestActor(req),
      expectedKeySha256: typeof req.body?.expectedKeySha256 === 'string' ? req.body.expectedKeySha256 : undefined
    }));
  }));

  app.get('/api/projects/:id/wechat/status', asyncHandler(async (req, res) => {
    if (!wechat) throw httpError(503, '微信 CI 未启用');
    res.json({ status: await wechat.status(req.params.id) });
  }));

  app.get('/api/projects/:id/wechat/history', asyncHandler(async (req, res) => {
    if (!wechat) throw httpError(503, '微信 CI 未启用');
    res.json({ history: await wechat.history(req.params.id) });
  }));

  app.get('/api/projects/:id/wechat/progress', asyncHandler(async (req, res) => {
    if (!wechat) throw httpError(503, '微信 CI 未启用');
    res.json({ progress: await wechat.progress_(req.params.id) });
  }));

  app.get('/api/projects/:id/wechat/tasks', asyncHandler(async (req, res) => {
    if (!wechat) throw httpError(503, '微信 CI 未启用');
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    res.json({ tasks: await wechat.tasks(req.params.id, limit) });
  }));

  app.get('/api/projects/:id/wechat/tasks/:taskId/qrcode', asyncHandler(async (req, res) => {
    if (!wechat) throw httpError(503, '微信 CI 未启用');
    const image = await wechat.taskQrcode(req.params.id, req.params.taskId);
    res.setHeader('content-type', 'image/png');
    res.setHeader('cache-control', 'no-store');
    res.send(image);
  }));

  app.get('/api/projects/:id/wechat/tasks/:taskId', asyncHandler(async (req, res) => {
    if (!wechat) throw httpError(503, '微信 CI 未启用');
    res.json({ task: await wechat.task(req.params.id, req.params.taskId) });
  }));

  app.post('/api/projects/:id/wechat/authorize', (req, res) => {
    if (!wechat) throw httpError(503, '微信 CI 未启用');
    if (String(req.headers['x-wxa-confirm-flow'] || '') !== 'admin-ui') {
      throw httpError(403, '一次性任务授权只能由 NAS 工作台确认流程签发');
    }
    const input = req.body || {};
    if (input.action !== 'preview' && input.action !== 'upload') throw httpError(400, 'action 必须是 preview 或 upload');
    res.json({
      authorization: wechat.createAuthorization(req.params.id, {
        action: input.action,
        version: typeof input.version === 'string' ? input.version : undefined,
        desc: typeof input.desc === 'string' ? input.desc : undefined
      }, { actor: requestActor(req), ip: req.ip })
    });
  });

  app.post('/api/projects/:id/wechat/key/sync', asyncHandler(async (req, res) => {
    if (!wechat) throw httpError(503, '微信 CI 未启用');
    if (String(req.headers['x-wxa-confirm-flow'] || '') !== 'admin-ui') {
      throw httpError(403, '私钥同步只能由 NAS 工作台确认流程发起');
    }
    if (req.body?.confirm !== true) throw httpError(400, '同步私钥需要管理员确认');
    res.json(await wechat.syncKey(req.params.id, {
      actor: requestActor(req),
      ip: req.ip,
      expectedKeySha256: typeof req.body?.expectedKeySha256 === 'string' ? req.body.expectedKeySha256 : undefined
    }));
  }));

  app.post('/api/projects/:id/wechat/preview', asyncHandler(async (req, res) => {
    if (!wechat) throw httpError(503, '微信 CI 未启用');
    res.json(await wechat.preview(req.params.id, {
      desc: req.body?.desc,
      version: req.body?.version,
      real: req.body?.real,
      confirm: req.body?.confirm,
      authorizationId: typeof req.body?.authorizationId === 'string' ? req.body.authorizationId : undefined,
      actor: requestActor(req),
      ip: req.ip
    }));
  }));

  app.post('/api/projects/:id/wechat/upload', asyncHandler(async (req, res) => {
    if (!wechat) throw httpError(503, '微信 CI 未启用');
    res.json(await wechat.upload(req.params.id, {
      version: String(req.body?.version || ''),
      desc: String(req.body?.desc || ''),
      real: req.body?.real,
      confirm: req.body?.confirm,
      authorizationId: typeof req.body?.authorizationId === 'string' ? req.body.authorizationId : undefined,
      actor: requestActor(req),
      ip: req.ip
    }));
  }));

  app.get('/api/projects/:id/tests', (req, res) => {
    if (!runner) throw httpError(503, '测试运行器未启用');
    mustProject(manager, req.params.id);
    res.json({ scenarios: runner.listScenarios(req.params.id), reports: runner.listReports(req.params.id).slice(0, 20) });
  });

  app.post('/api/projects/:id/tests/run', asyncHandler(async (req, res) => {
    if (!runner) throw httpError(503, '测试运行器未启用');
    mustProject(manager, req.params.id);
    const scenario: TestScenario = req.body?.definition || runner.loadScenario(String(req.body?.scenario || 'paidadada'));
    res.json({ report: await runner.run(req.params.id, scenario) });
  }));

  app.get('/api/projects/:id/tests/reports', (req, res) => {
    if (!runner) throw httpError(503, '测试运行器未启用');
    mustProject(manager, req.params.id);
    res.json({ reports: runner.listReports(req.params.id) });
  });

  app.get('/api/projects/:id/tests/reports/:reportId', (req, res) => {
    if (!runner) throw httpError(503, '测试运行器未启用');
    const report = runner.getReport(req.params.id, req.params.reportId);
    if (!report) throw httpError(404, '报告不存在');
    res.json({ report });
  });

  app.get('/api/projects/:id/tests/reports/:reportId/screenshots/:name', (req, res) => {
    if (!runner) throw httpError(503, '测试运行器未启用');
    const file = runner.screenshotPath(req.params.id, req.params.reportId, req.params.name);
    if (!file) throw httpError(404, '截图不存在');
    res.sendFile(file);
  });

  app.get('/api/projects/:id/screenshot', asyncHandler(async (req, res) => {
    const project = mustProject(manager, req.params.id);
    if (project.state !== 'running' || !project.port) throw httpError(409, '项目没有运行');
    const session = await manager.browser.session(req.params.id, project.port, req.query.path ? String(req.query.path) : undefined);
    const image = await session.screenshot(req.query.fullPage === '1');
    res.type('png').send(image);
  }));

  app.post('/api/projects/:id/debug/start', asyncHandler(async (req, res) => {
    const project = mustProject(manager, req.params.id);
    if (project.state !== 'running' || !project.port) throw httpError(409, '项目没有运行');
    const session = await manager.browser.session(req.params.id, project.port, req.body?.path);
    res.json(await session.state());
  }));

  app.get('/api/projects/:id/debug/state', asyncHandler(async (req, res) => {
    const project = mustProject(manager, req.params.id);
    if (project.state !== 'running' || !project.port) throw httpError(409, '项目没有运行');
    const session = await manager.browser.session(req.params.id, project.port);
    res.json(await session.state());
  }));

  app.post('/api/projects/:id/debug/actions', asyncHandler(async (req, res) => {
    const project = mustProject(manager, req.params.id);
    if (project.state !== 'running' || !project.port) throw httpError(409, '项目没有运行');
    const session = await manager.browser.session(req.params.id, project.port);
    const { action } = req.body || {};
    switch (action) {
      case 'navigate':
        await session.navigate(String(req.body.path || ''), req.body.query || {});
        break;
      case 'waitForPage':
        await session.waitForPage(required(req.body.path, 'path'), req.body.timeout);
        break;
      case 'click':
        await session.click(required(req.body.selector, 'selector'), req.body.target);
        break;
      case 'fill':
        await session.fill(required(req.body.selector, 'selector'), String(req.body.value ?? ''), req.body.target);
        break;
      case 'press':
        await session.press(required(req.body.key, 'key'));
        break;
      case 'evaluate':
        return res.json({ result: await session.evaluate(required(req.body.script, 'script'), req.body.target || 'host') });
      case 'callPageMethod':
        return res.json({ result: await session.callPageMethod(required(req.body.method, 'method'), Array.isArray(req.body.args) ? req.body.args : []) });
      case 'waitFor':
        await session.waitFor({ selector: req.body.selector, text: req.body.text, timeout: req.body.timeout, target: req.body.target });
        break;
      case 'assert':
        return res.json({ result: await session.assert({
          selector: req.body.selector,
          text: req.body.text,
          expression: req.body.expression,
          timeout: req.body.timeout,
          target: req.body.target
        }) });
      case 'consoleErrors':
        return res.json({ result: await session.consoleErrors() });
      case 'networkFailures':
        return res.json({ result: await session.networkFailures() });
      default:
        throw httpError(400, `不支持的 action：${String(action)}`);
    }
    res.json(await session.state());
  }));

  app.delete('/api/projects/:id/debug', asyncHandler(async (req, res) => {
    await manager.browser.closeSession(req.params.id);
    res.status(204).end();
  }));

  app.get('/api/browser/health', asyncHandler(async (_req, res) => {
    res.json(await manager.browser.health(true));
  }));

  if (fs.existsSync(webDir)) {
    app.use(express.static(webDir, { index: false, maxAge: '1h' }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      const index = path.join(webDir, 'index.html');
      if (!fs.existsSync(index)) return next();
      res.sendFile(index);
    });
  }

  app.use((req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: '接口不存在' });
    res.status(404).type('text').send('未找到页面；如果还没有构建前端，请先运行 pnpm --filter @open-wxa/wxa-console build');
  });

  app.use((error: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    const status = error.status || 500;
    if (status >= 500) console.error('[wxa-console]', error);
    res.status(status).json({ error: error.message || '服务器错误' });
  });

  return app;
}

function mustProject(manager: ProjectManager, id: string): ProjectView {
  const project = manager.get(id);
  if (!project) throw httpError(404, `项目不存在：${id}`);
  return project;
}

function withPreview(req: Request, project: ProjectView): ProjectView & { previewUrl: string | null } {
  const protocol = process.env.WXA_TLS_CERT_FILE || process.env.WXA_PROJECT_PROTOCOL === 'https' ? 'https' : req.protocol;
  return { ...project, previewUrl: project.port ? `${protocol}://${publicHost(req)}:${project.port}/` : null };
}

function publicHost(req: Request): string {
  if (process.env.WXA_CONSOLE_PUBLIC_HOST) return process.env.WXA_CONSOLE_PUBLIC_HOST;
  const forwarded = req.headers['x-forwarded-host'];
  const host = String(Array.isArray(forwarded) ? forwarded[0] : forwarded || req.headers.host || 'localhost');
  return host.replace(/:\d+$/, '');
}

function required(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value) throw httpError(400, `需要 ${name}`);
  return value;
}

function httpError(status: number, message: string): Error & { status: number } {
  const error = new Error(message) as Error & { status: number };
  error.status = status;
  return error;
}

function requestActor(req: Request): string | null {
  const header = req.headers['x-wxa-actor'];
  const value = Array.isArray(header) ? header[0] : header;
  return value || (typeof req.body?.actor === 'string' ? req.body.actor : null);
}

function requireAdminConfirm(req: Request): void {
  if (String(req.headers['x-wxa-confirm-flow'] || '') !== 'admin-ui') {
    throw httpError(403, '该操作只能由 NAS 工作台确认流程发起');
  }
  if (req.body?.confirm !== true) throw httpError(400, '需要管理员确认');
}

function asyncHandler(handler: (req: Request, res: Response) => Promise<unknown>): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    handler(req, res).catch(next);
  };
}