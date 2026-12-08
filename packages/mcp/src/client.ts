/** miniprogram-preview REST 客户端，MCP 只做工具适配，不重复实现后台业务逻辑 */

export interface ConsoleErrorBody {
  code: string;
  message: string;
  status?: number;
  details?: unknown;
}

export class ConsoleError extends Error {
  code: string;
  status?: number;
  details?: unknown;

  constructor(message: string, options: { code?: string; status?: number; details?: unknown } = {}) {
    super(message);
    this.name = 'ConsoleError';
    this.code = options.code || 'E_CONSOLE';
    this.status = options.status;
    this.details = options.details;
  }

  toJSON(): ConsoleErrorBody {
    return { code: this.code, message: this.message, status: this.status, details: this.details };
  }
}

export class ConsoleClient {
  readonly base: string;
  private readonly token: string | undefined;

  constructor(options: { base?: string; token?: string } = {}) {
    this.base = (options.base || process.env.WXA_CONSOLE_URL || 'http://127.0.0.1:3300').replace(/\/+$/, '');
    this.token = options.token || process.env.WXA_CONSOLE_TOKEN;
  }

  async request<T = any>(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
    const { timeoutMs = 30000, ...rest } = init;
    const headers = new Headers(rest.headers || {});
    if (rest.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
    if (this.token) headers.set('authorization', `Bearer ${this.token}`);
    let response: Response;
    try {
      response = await fetch(`${this.base}${path}`, {
        ...rest,
        headers,
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      throw new ConsoleError(`无法连接 miniprogram-preview（${this.base}）：${(error as Error).message}`, { code: 'E_CONSOLE_UNREACHABLE' });
    }
    const text = await response.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { text };
    }
    if (!response.ok) {
      throw new ConsoleError(data?.error || data?.message || `HTTP ${response.status}`, {
        code: data?.code || `E_HTTP_${response.status}`,
        status: response.status,
        details: data
      });
    }
    return data as T;
  }

  async screenshot(project: string, options: { path?: string; fullPage?: boolean } = {}): Promise<{ buffer: Buffer; contentType: string }> {
    const params = new URLSearchParams();
    if (options.path) params.set('path', options.path);
    if (options.fullPage) params.set('fullPage', '1');
    if (this.token) params.set('token', this.token);
    const response = await fetch(`${this.base}/api/projects/${encodeURIComponent(project)}/screenshot?${params.toString()}`, {
      signal: AbortSignal.timeout(60000)
    });
    if (!response.ok) {
      const text = await response.text();
      throw new ConsoleError(text || `HTTP ${response.status}`, { code: `E_HTTP_${response.status}`, status: response.status });
    }
    return { buffer: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get('content-type') || 'image/png' };
  }

  async wechatQrcode(project: string, taskId: string): Promise<{ buffer: Buffer; contentType: string }> {
    const params = new URLSearchParams();
    if (this.token) params.set('token', this.token);
    const response = await fetch(`${this.base}/api/projects/${encodeURIComponent(project)}/wechat/tasks/${encodeURIComponent(taskId)}/qrcode?${params.toString()}`, {
      signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) throw new ConsoleError(`微信二维码不可用：HTTP ${response.status}`, { code: 'E_WECHAT_QRCODE', status: response.status });
    return { buffer: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get('content-type') || 'image/png' };
  }

  async testScreenshot(project: string, reportId: string, name: string): Promise<{ buffer: Buffer; contentType: string }> {
    const params = new URLSearchParams();
    if (this.token) params.set('token', this.token);
    const response = await fetch(`${this.base}/api/projects/${encodeURIComponent(project)}/tests/reports/${encodeURIComponent(reportId)}/screenshots/${encodeURIComponent(name)}?${params.toString()}`, {
      signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) throw new ConsoleError(`截图不存在：${name}`, { code: 'E_SCREENSHOT_NOT_FOUND', status: response.status });
    return { buffer: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get('content-type') || 'image/png' };
  }

  async projects(): Promise<any[]> {
    return (await this.request<{ projects: any[] }>('/api/projects')).projects;
  }

  async resolveProject(reference: string): Promise<any> {
    const projects = await this.projects();
    const project = projects.find(item => item.id === reference || item.name === reference || item.path === reference || item.path.endsWith(`/${reference}`));
    if (!project) throw new ConsoleError(`找不到项目：${reference}。可先调用 mini_project_list 或 mini_project_discover`, { code: 'E_PROJECT_NOT_FOUND' });
    return project;
  }
}