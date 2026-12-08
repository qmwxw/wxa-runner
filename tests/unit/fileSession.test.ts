import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileSession } from '../../packages/core/src/runtime/fileSession';

describe('文件会话标识', () => {
  const storage = new Map<string, string>();

  beforeEach(() => {
    storage.clear();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value)
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('优先用 crypto.randomUUID，刷新后复用 Storage 里的标识', () => {
    vi.stubGlobal('crypto', { randomUUID: () => '00000000-0000-4000-8000-000000000000' });
    expect(fileSession()).toBe('00000000-0000-4000-8000-000000000000');
    expect(fileSession()).toBe('00000000-0000-4000-8000-000000000000');
  });

  it('局域网 IP 访问时没有 crypto.randomUUID，生成的标识仍符合开发服务器的格式要求', () => {
    // http 的非 localhost 地址不是安全上下文，crypto.randomUUID 不存在
    vi.stubGlobal('crypto', {});
    const session = fileSession();
    expect(session).toMatch(/^[a-z0-9-]{1,80}$/i);
    expect(fileSession()).toBe(session);
  });
});