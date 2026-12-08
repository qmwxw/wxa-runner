import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { DebugSession } from '../browser/BrowserHub';
import type { BrowserHub } from '../browser/BrowserHub';
import type { ProjectManager } from '../projects/ProjectManager';
import type { LogEntry, NetworkRecord, TestReport, TestScenario, TestStep, TestStepResult } from '../shared/types';
import { now } from '../shared/types';

/**
 * 固定脚本回归：JSON 场景由 Playwright 驱动真实的 wxa-runner 页面。
 * 场景只描述操作和断言，不包含业务实现；报告和截图落在 /data/reports。
 */
export class ScenarioRunner {
  constructor(
    private readonly manager: ProjectManager,
    private readonly browser: BrowserHub,
    private readonly dataDir: string,
    private readonly scenarioDir: string
  ) {}

  listScenarios(projectId?: string): Array<{ file: string; name: string; description?: string; steps: number; appid?: string }> {
    const appid = projectId ? this.manager.get(projectId)?.appid : undefined;
    if (!fs.existsSync(this.scenarioDir)) return [];
    return fs.readdirSync(this.scenarioDir)
      .filter(file => file.endsWith('.json'))
      .flatMap(file => {
        try {
          const scenario = JSON.parse(fs.readFileSync(path.join(this.scenarioDir, file), 'utf8')) as TestScenario;
          if (!scenario?.name || !Array.isArray(scenario.steps)) return [];
          if (appid && scenario.appid && scenario.appid !== appid) return [];
          return [{ file, name: scenario.name, description: scenario.description, steps: scenario.steps.length, appid: scenario.appid }];
        } catch {
          return [];
        }
      });
  }

  loadScenario(nameOrFile: string): TestScenario {
    const candidates = [nameOrFile, `${nameOrFile}.json`].map(name => path.join(this.scenarioDir, path.basename(name)));
    for (const file of candidates) {
      if (fs.existsSync(file)) {
        const scenario = JSON.parse(fs.readFileSync(file, 'utf8')) as TestScenario;
        if (!scenario?.name || !Array.isArray(scenario.steps)) throw new Error(`场景格式不正确：${file}`);
        return scenario;
      }
    }
    // 也允许按场景 name 查找
    if (fs.existsSync(this.scenarioDir)) {
      for (const file of fs.readdirSync(this.scenarioDir).filter(item => item.endsWith('.json'))) {
        const scenario = JSON.parse(fs.readFileSync(path.join(this.scenarioDir, file), 'utf8')) as TestScenario;
        if (scenario.name === nameOrFile) return scenario;
      }
    }
    throw new Error(`找不到测试场景：${nameOrFile}`);
  }

  async run(projectId: string, scenario: TestScenario): Promise<TestReport> {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    if (project.state !== 'running' || !project.port) await this.manager.start(projectId);
    const running = this.manager.get(projectId)!;
    if (!running.port) throw new Error('项目启动后没有端口');

    const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const reportDir = path.join(this.dataDir, 'reports', projectId, id);
    fs.mkdirSync(reportDir, { recursive: true });
    const startedAt = now();
    const started = Date.now();
    const session = await this.browser.session(projectId, running.port);
    const results: TestStepResult[] = [];
    let ok = true;
    let fatal: string | undefined;

    for (const [index, step] of scenario.steps.entries()) {
      const stepStart = Date.now();
      try {
        const screenshot = await this.execute(session, step, reportDir, index);
        results.push({
          index,
          action: step.action,
          description: step.description,
          ok: true,
          durationMs: Date.now() - stepStart,
          screenshot
        });
      } catch (error) {
        ok = false;
        const failureShot = `failure-${index}.png`;
        await this.saveScreenshot(session, reportDir, failureShot).catch(() => undefined);
        results.push({
          index,
          action: step.action,
          description: step.description,
          ok: false,
          durationMs: Date.now() - stepStart,
          error: (error as Error).message,
          screenshot: failureShot
        });
        if (scenario.stopOnFailure !== false) {
          fatal = `第 ${index + 1} 步失败：${(error as Error).message}`;
          break;
        }
      }
    }

    const state = await session.state(500).catch(() => null);
    const consoleErrors: LogEntry[] = state?.console.filter(line => line.level === 'error') || [];
    const networkFailures: NetworkRecord[] = state?.network.filter(record => record.failed || (record.status !== undefined && record.status >= 400)) || [];
    const finalShot = `final.png`;
    await this.saveScreenshot(session, reportDir, finalShot).catch(() => undefined);

    const report: TestReport = {
      id,
      projectId,
      projectName: running.name,
      scenario: scenario.name,
      startedAt,
      finishedAt: now(),
      durationMs: Date.now() - started,
      ok,
      steps: results,
      consoleErrors,
      networkFailures,
      pagePath: state?.pagePath ?? null,
      screenshot: finalShot,
      error: fatal
    };
    fs.writeFileSync(path.join(reportDir, 'report.json'), JSON.stringify(report, null, 2));
    return report;
  }

  listReports(projectId: string): TestReport[] {
    const dir = path.join(this.dataDir, 'reports', projectId);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .map(id => {
        try {
          return JSON.parse(fs.readFileSync(path.join(dir, id, 'report.json'), 'utf8')) as TestReport;
        } catch {
          return null;
        }
      })
      .filter((report): report is TestReport => !!report)
      .sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
  }

  getReport(projectId: string, reportId: string): TestReport | null {
    if (!/^[a-z0-9-]+$/i.test(reportId)) return null;
    const file = path.join(this.dataDir, 'reports', projectId, reportId, 'report.json');
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8')) as TestReport;
  }

  screenshotPath(projectId: string, reportId: string, name: string): string | null {
    if (!/^[a-z0-9-]+$/i.test(reportId) || !/^[a-z0-9._-]+$/i.test(name)) return null;
    const file = path.join(this.dataDir, 'reports', projectId, reportId, name);
    return fs.existsSync(file) ? file : null;
  }

  private async execute(session: DebugSession, step: TestStep, reportDir: string, index: number): Promise<string | undefined> {
    const target = step.target || 'miniProgram';
    switch (step.action) {
      case 'navigate':
        await session.navigate(step.path || '', step.query);
        return undefined;
      case 'waitForPage':
        await session.waitForPage(step.path || '', step.timeout);
        return undefined;
      case 'click':
        await session.click(required(step.selector, 'selector'), target);
        return undefined;
      case 'fill':
        await session.fill(required(step.selector, 'selector'), String(step.value ?? ''), target);
        return undefined;
      case 'press':
        await session.press(required(step.key, 'key'));
        return undefined;
      case 'evaluate':
        await session.evaluate(required(step.script, 'script'), target);
        return undefined;
      case 'callPageMethod':
        await session.callPageMethod(required(step.method, 'method'), step.args || []);
        return undefined;
      case 'waitFor':
        await session.waitFor({ selector: step.selector, text: step.text, timeout: step.timeout, target });
        return undefined;
      case 'assertText': {
        await session.assert({ selector: required(step.selector, 'selector'), text: required(step.text, 'text'), timeout: step.timeout, target });
        return undefined;
      }
      case 'assertExpression':
        await session.assert({ expression: required(step.expression, 'expression'), timeout: step.timeout, target });
        return undefined;
      case 'assertNoErrors': {
        const errors = (await session.state(500)).errors || [];
        if (errors.length) throw new Error(`小程序有 ${errors.length} 个运行时错误：${JSON.stringify(errors).slice(0, 500)}`);
        return undefined;
      }
      case 'wait':
        await new Promise(resolve => setTimeout(resolve, Math.min(30000, Math.max(0, Number(step.timeout) || 500))));
        return undefined;
      case 'screenshot': {
        const name = `${step.name || `step-${index}`}.png`;
        await this.saveScreenshot(session, reportDir, name);
        return name;
      }
      default:
        throw new Error(`不支持的测试步骤：${String(step.action)}`);
    }
  }

  private async saveScreenshot(session: DebugSession, reportDir: string, name: string): Promise<string> {
    const file = path.join(reportDir, name.replace(/[^a-z0-9._-]/gi, '_'));
    fs.writeFileSync(file, await session.screenshot(false));
    return path.basename(file);
  }
}

function required(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value) throw new Error(`测试步骤缺少 ${name}`);
  return value;
}