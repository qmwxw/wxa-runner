import type {
  ConsoleHealth, DebugState, DiscoveredProject, LogEntry, ProjectView
} from '../../src/shared/types';

const TOKEN_KEY = 'wxa-console-token';

export function token(): string {
  const fromUrl = new URLSearchParams(location.search).get('token');
  if (fromUrl) localStorage.setItem(TOKEN_KEY, fromUrl);
  return localStorage.getItem(TOKEN_KEY) || '';
}

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers || {});
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const auth = token();
  if (auth) headers.set('authorization', `Bearer ${auth}`);
  const response = await fetch(url, { ...init, headers });
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  const data = text ? safeJson(text) : null;
  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
  return data as T;
}

function safeJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

export const api = {
  health: () => request<ConsoleHealth>('/api/health'),
  workspace: () => request<{ roots: string[] }>('/api/workspace'),
  projects: () => request<{ projects: ProjectView[] }>('/api/projects').then(result => result.projects),
  discover: () => request<{ projects: DiscoveredProject[] }>('/api/projects/discover', { method: 'POST' }).then(result => result.projects),
  add: (path: string, name?: string) => request<{ project: ProjectView }>('/api/projects', {
    method: 'POST', body: JSON.stringify({ path, name })
  }).then(result => result.project),
  update: (id: string, patch: Record<string, unknown>) => request<{ project: ProjectView }>(`/api/projects/${id}`, {
    method: 'PATCH', body: JSON.stringify(patch)
  }).then(result => result.project),
  remove: (id: string) => request<void>(`/api/projects/${id}`, { method: 'DELETE' }),
  start: (id: string) => action(id, 'start'),
  stop: (id: string) => action(id, 'stop'),
  restart: (id: string) => action(id, 'restart'),
  pages: (id: string) => request<{ pages: string[]; buildError: string | null }>(`/api/projects/${id}/pages`),
  logs: (id: string) => request<{ logs: LogEntry[] }>(`/api/projects/${id}/logs`).then(result => result.logs),
  setup: (id: string) => request<{ source: string; generated: boolean }>(`/api/projects/${id}/setup`),
  saveSetup: (id: string, source: string) => request<{ project: ProjectView }>(`/api/projects/${id}/setup`, {
    method: 'PUT', body: JSON.stringify({ source })
  }).then(result => result.project),
  clearSetup: (id: string) => request<{ project: ProjectView }>(`/api/projects/${id}/setup`, { method: 'DELETE' }).then(result => result.project),
  debugStart: (id: string, path?: string) => request<DebugState>(`/api/projects/${id}/debug/start`, {
    method: 'POST', body: JSON.stringify({ path })
  }),
  debugState: (id: string) => request<DebugState>(`/api/projects/${id}/debug/state`),
  debugAction: (id: string, action: Record<string, unknown>) => request<DebugState>(`/api/projects/${id}/debug/actions`, {
    method: 'POST', body: JSON.stringify(action)
  }),
  closeDebug: (id: string) => request<void>(`/api/projects/${id}/debug`, { method: 'DELETE' }),
  wechatStatus: (id: string) => request<any>(`/api/projects/${id}/wechat/status`).then(result => result.status),
  wechatHistory: (id: string) => request<{ history: any[] }>(`/api/projects/${id}/wechat/history`).then(result => result.history),
  wechatAuthorize: (id: string, body: { action: 'preview' | 'upload'; version?: string; desc?: string }) =>
    request<{ authorization: { id: string; expiresAt: string } }>(`/api/projects/${id}/wechat/authorize`, {
      method: 'POST', headers: { 'x-wxa-confirm-flow': 'admin-ui' }, body: JSON.stringify(body)
    }).then(result => result.authorization),
  wechatSyncKey: (id: string) => request<{
    ok: boolean; appid: string; keyFingerprint: string; keyConfigured: boolean; message: string;
  }>(`/api/projects/${id}/wechat/key/sync`, {
    method: 'POST',
    headers: { 'x-wxa-confirm-flow': 'admin-ui' },
    body: JSON.stringify({ confirm: true })
  }),
  wechatPreview: (id: string, body: Record<string, unknown>) => request<any>(`/api/projects/${id}/wechat/preview`, {
    method: 'POST', body: JSON.stringify(body)
  }),
  wechatProgress: (id: string) => request<{ progress: any }>(`/api/projects/${id}/wechat/progress`).then(result => result.progress),
  wechatUpload: (id: string, body: Record<string, unknown>) => request<any>(`/api/projects/${id}/wechat/upload`, {
    method: 'POST', body: JSON.stringify(body)
  }),
  wechatTasks: (id: string, limit = 50) => request<{ tasks: any[] }>(`/api/projects/${id}/wechat/tasks?limit=${limit}`).then(result => result.tasks),
  wechatTask: (id: string, taskId: string) => request<{ task: any }>(`/api/projects/${id}/wechat/tasks/${encodeURIComponent(taskId)}`).then(result => result.task),
  wechatTaskQrcodeUrl: (id: string, taskId: string) => {
    const params = new URLSearchParams();
    const auth = token();
    if (auth) params.set('token', auth);
    return `/api/projects/${id}/wechat/tasks/${encodeURIComponent(taskId)}/qrcode${params.size ? `?${params.toString()}` : ''}`;
  },
  tests: (id: string) => request<{ scenarios: any[]; reports: any[] }>(`/api/projects/${id}/tests`),
  runTests: (id: string, scenario?: string) => request<{ report: any }>(`/api/projects/${id}/tests/run`, {
    method: 'POST', body: JSON.stringify({ scenario })
  }).then(result => result.report),
  testReports: (id: string) => request<{ reports: any[] }>(`/api/projects/${id}/tests/reports`).then(result => result.reports),
  screenshotUrl: (id: string, path?: string, fullPage = false) => {
    const params = new URLSearchParams();
    if (path) params.set('path', path);
    if (fullPage) params.set('fullPage', '1');
    const auth = token();
    if (auth) params.set('token', auth);
    return `/api/projects/${id}/screenshot?${params.toString()}`;
  },
  eventsUrl: (id: string) => {
    const auth = token();
    return `/api/projects/${id}/events${auth ? `?token=${encodeURIComponent(auth)}` : ''}`;
  }
};

function action(id: string, name: 'start' | 'stop' | 'restart'): Promise<ProjectView> {
  return request<{ project: ProjectView }>(`/api/projects/${id}/${name}`, { method: 'POST' }).then(result => result.project);
}