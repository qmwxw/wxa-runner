import fs from 'fs';
import path from 'path';
import type { DiscoveredProject } from '../shared/types';
import { ConfigStore } from '../config/ConfigStore';
import { PathGuard } from './PathGuard';

export interface ParsedProject {
  path: string;
  projectPath: string;
  name: string;
  appid: string;
  miniprogramRoot: string;
}

/** 读取 project.config.json，解析 miniprogramRoot；不要求目录已经被添加 */
export function parseProject(projectRoot: string): ParsedProject {
  const configFile = path.join(projectRoot, 'project.config.json');
  if (!fs.existsSync(configFile)) throw new Error(`目录里没有 project.config.json：${projectRoot}`);
  let config: any;
  try {
    config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch (error) {
    throw new Error(`project.config.json 不是合法 JSON：${(error as Error).message}`);
  }
  const miniprogramRoot = typeof config.miniprogramRoot === 'string' && config.miniprogramRoot ? config.miniprogramRoot : './';
  const projectPath = path.resolve(projectRoot, miniprogramRoot);
  if (!fs.existsSync(projectPath)) throw new Error(`miniprogramRoot 不存在：${projectPath}`);
  if (!fs.existsSync(path.join(projectPath, 'app.json'))) throw new Error(`小程序目录里没有 app.json：${projectPath}`);
  return {
    path: projectRoot,
    projectPath,
    name: typeof config.projectname === 'string' && config.projectname ? config.projectname : path.basename(projectRoot),
    appid: typeof config.appid === 'string' ? config.appid : '',
    miniprogramRoot
  };
}

/** 扫描工作区里的 project.config.json；跳过 node_modules、.git 等目录 */
export class WorkspaceScanner {
  constructor(
    private readonly guard: PathGuard,
    private readonly maxDepth = 4
  ) {}

  scan(): DiscoveredProject[] {
    const found: DiscoveredProject[] = [];
    const seen = new Set<string>();
    for (const root of this.guard.allowedRoots) {
      for (const projectRoot of this.findProjectRoots(root, 0)) {
        try {
          const real = this.guard.resolveExisting(projectRoot);
          if (seen.has(real)) continue;
          seen.add(real);
          const parsed = parseProject(real);
          found.push({ ...parsed, added: false, id: ConfigStore.idFor(parsed.path) });
        } catch {
          // 单个坏项目不影响其他项目
        }
      }
    }
    return found.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }

  private findProjectRoots(dir: string, depth: number): string[] {
    if (depth > this.maxDepth) return [];
    if (fs.existsSync(path.join(dir, 'project.config.json'))) return [dir];
    const result: string[] = [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return result;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      result.push(...this.findProjectRoots(path.join(dir, entry.name), depth + 1));
    }
    return result;
  }
}

const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'target', 'vendor',
  'test-results', 'coverage', 'miniprogram_npm', '.pnpm-store'
]);