import express, { NextFunction, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { ProjectManager } from '../projects/ProjectManager';
import type { ProjectView } from '../shared/types';

export interface ConsoleAppOptions {
  token?: string;
  webDir: string;
  manager: ProjectManager;
}

export function createApp({ token, webDir, manager }: ConsoleAppOptions): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  app.use('/api', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    if (req.method === 'OPTIONS') return res.status(204).end();
    if (!token || req.path === '/health') return next();
    const header = req.headers.authorization || '';
    const supplied = header.startsWith('Bearer ') ? header.slice(7) : String(req.query.token || '');
    if (supplied !== token) return res.status(401).json({ error: '需要有效的 WXA_CONSOLE_TOKEN' });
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
      case 'click':
        await session.click(required(req.body.selector, 'selector'));
        break;
      case 'fill':
        await session.fill(required(req.body.selector, 'selector'), String(req.body.value ?? ''));
        break;
      case 'press':
        await session.press(required(req.body.key, 'key'));
        break;
      case 'evaluate':
        return res.json({ result: await session.evaluate(required(req.body.script, 'script')) });
      case 'waitFor':
        await session.waitFor({ selector: req.body.selector, text: req.body.text, timeout: req.body.timeout });
        break;
      case 'assert':
        return res.json({ result: await session.assert({
          selector: req.body.selector,
          text: req.body.text,
          expression: req.body.expression,
          timeout: req.body.timeout
        }) });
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
  return { ...project, previewUrl: project.port ? `http://${publicHost(req)}:${project.port}/` : null };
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

function asyncHandler(handler: (req: Request, res: Response) => Promise<unknown>): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    handler(req, res).catch(next);
  };
}