import type {
  CiDashboard, CiProjectStatus, ConsoleHealth, DebugState, DiscoveredProject, LogEntry, ProjectView
} from '../../src/shared/types';

const ADMIN_CONFIRM = { 'x-wxa-confirm-flow': 'admin-ui' };

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers || {});
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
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
  remove: (id: string, options: { revokeRemote?: boolean; revokeKey?: boolean } = {}) => request<void>(`/api/projects/${id}`, {
    method: 'DELETE',
    headers: options.revokeRemote ? ADMIN_CONFIRM : undefined,
    body: JSON.stringify({
      confirm: options.revokeRemote === true,
      revokeRemote: options.revokeRemote === true,
      revokeKey: options.revokeKey === true
    })
  }),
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
  wechatTaskQrcodeUrl: (id: string, taskId: string) =>
    `/api/projects/${id}/wechat/tasks/${encodeURIComponent(taskId)}/qrcode`,
  ciState: (candidates = false) => request<{ state: CiDashboard }>(`/api/ci/state${candidates ? '?candidates=1' : ''}`).then(result => result.state),
  ciSyncAll: () => request<{ state: CiDashboard }>('/api/ci/sync', { method: 'POST' }).then(result => result.state),
  ciStatus: (id: string) => request<{ project: CiProjectStatus }>(`/api/projects/${id}/ci/status`).then(result => result.project),
  ciApprove: (id: string, options: { syncKey?: boolean } = {}) => request<{ project: CiProjectStatus; keySync: unknown }>(`/api/projects/${id}/ci/approve`, {
    method: 'POST',
    headers: ADMIN_CONFIRM,
    body: JSON.stringify({ confirm: true, syncKey: options.syncKey === true })
  }),
  ciRevoke: (id: string, options: { revokeRemote?: boolean; revokeKey?: boolean } = {}) => request<{ project: CiProjectStatus }>(`/api/projects/${id}/ci/revoke`, {
    method: 'POST',
    headers: ADMIN_CONFIRM,
    body: JSON.stringify({
      confirm: true,
      revokeRemote: options.revokeRemote !== false,
      revokeKey: options.revokeKey === true
    })
  }).then(result => result.project),
  ciSyncProject: (id: string) => request<{ project: CiProjectStatus }>(`/api/projects/${id}/ci/sync`, {
    method: 'POST'
  }).then(result => result.project),
  ciKeySync: (id: string, expectedKeySha256?: string) => request<{
    ok: boolean; appid: string; skipped: boolean; keyFingerprint: string; keySha256: string;
    remoteKeySha256: string | null; message: string;
  }>(`/api/projects/${id}/ci/key/sync`, {
    method: 'POST',
    headers: ADMIN_CONFIRM,
    body: JSON.stringify({ confirm: true, expectedKeySha256 })
  }),
  tests: (id: string) => request<{ scenarios: any[]; reports: any[] }>(`/api/projects/${id}/tests`),
  runTests: (id: string, scenario?: string) => request<{ report: any }>(`/api/projects/${id}/tests/run`, {
    method: 'POST', body: JSON.stringify({ scenario })
  }).then(result => result.report),
  testReports: (id: string) => request<{ reports: any[] }>(`/api/projects/${id}/tests/reports`).then(result => result.reports),
  screenshotUrl: (id: string, path?: string, fullPage = false) => {
    const params = new URLSearchParams();
    if (path) params.set('path', path);
    if (fullPage) params.set('fullPage', '1');
    return `/api/projects/${id}/screenshot?${params.toString()}`;
  },
  eventsUrl: (id: string) => `/api/projects/${id}/events`
};

function action(id: string, name: 'start' | 'stop' | 'restart'): Promise<ProjectView> {
  return request<{ project: ProjectView }>(`/api/projects/${id}/${name}`, { method: 'POST' }).then(result => result.project);
}