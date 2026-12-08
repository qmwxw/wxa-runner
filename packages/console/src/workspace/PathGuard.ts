import fs from 'fs';
import path from 'path';

/**
 * 只允许访问配置的工作区根目录。所有路径先 realpath，符号链接跳出根目录也会被拒绝；
 * 管理后台不会向工作区写文件：setup 覆盖、编译缓存和临时文件都放在独立的数据目录。
 */
export class PathGuard {
  private readonly roots: string[];

  constructor(roots: string[]) {
    this.roots = [...new Set(roots.map(root => path.resolve(root)).filter(root => fs.existsSync(root)).map(root => fs.realpathSync(root)))];
    if (this.roots.length === 0) throw new Error('没有可用的工作区根目录');
  }

  get allowedRoots(): string[] {
    return [...this.roots];
  }

  /** 校验一个已存在的文件或目录，返回真实路径 */
  resolveExisting(input: string, options: { directory?: boolean } = {}): string {
    if (!input || typeof input !== 'string') throw new Error('路径不能为空');
    const absolute = path.resolve(input);
    let real: string;
    try {
      real = fs.realpathSync(absolute);
    } catch {
      throw new Error(`路径不存在：${input}`);
    }
    this.assertInside(real);
    if (options.directory !== false && !fs.statSync(real).isDirectory()) throw new Error(`不是目录：${input}`);
    return real;
  }

  /** 校验一个允许尚不存在的目标（用于数据目录里的生成文件），返回绝对路径 */
  resolveTarget(input: string): string {
    if (!input || typeof input !== 'string') throw new Error('路径不能为空');
    const absolute = path.resolve(input);
    this.assertInside(absolute);
    return absolute;
  }

  /** 项目根目录必须直接包含 project.config.json */
  resolveProject(input: string): string {
    const real = this.resolveExisting(input);
    if (!fs.existsSync(path.join(real, 'project.config.json'))) {
      throw new Error(`目录里没有 project.config.json：${real}`);
    }
    return real;
  }

  private assertInside(real: string): void {
    const inside = this.roots.some(root => real === root || real.startsWith(root + path.sep));
    if (!inside) throw new Error(`路径不在允许的工作区内：${real}`);
  }
}

/** 工作区根目录：WXA_CONSOLE_WORKSPACE（冒号分隔）或默认 /workspace */
export function workspaceRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const value = env.WXA_CONSOLE_WORKSPACE?.trim();
  if (value) return value.split(path.delimiter).filter(Boolean);
  return ['/workspace'];
}