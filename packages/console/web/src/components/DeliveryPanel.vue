<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Upload, View } from '@element-plus/icons-vue';
import { api } from '../api';
import type { ProjectView, TestReport } from '@shared/types';

const props = defineProps<{ project: ProjectView }>();
const status = ref<any>(null);
const history = ref<any[]>([]);
const scenarios = ref<any[]>([]);
const reports = ref<TestReport[]>([]);
const selectedScenario = ref('');
const loading = ref(false);
const report = ref<TestReport | null>(null);
const qr = ref('');
const qrVisible = ref(false);
const realPreview = ref(false);
const uploadVisible = ref(false);
const version = ref(defaultVersion());
const desc = ref('wxa-runner 验收版本');
const realUpload = ref(false);
const uploadResult = ref<any>(null);
const progress = ref<any>(null);
const activeTask = ref<any>(null);
const syncingKey = ref(false);
const realReady = computed(() => Boolean(
  status.value?.uploadEnabled &&
  status.value?.keyConfigured &&
  status.value?.appidAllowed
));
const keySyncReady = computed(() => Boolean(
  status.value?.mode === 'remote' &&
  status.value?.remote?.reachable &&
  status.value?.appidAllowed
));

function defaultVersion(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `0.1.0-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}`;
}

async function requestRealAuthorization(
  action: 'preview' | 'upload',
  options: { version?: string; desc?: string }
): Promise<string | null> {
  const summary = action === 'preview'
    ? '将通过官方 miniprogram-ci 生成真实微信预览二维码。'
    : `将通过官方 miniprogram-ci 上传开发版本 ${options.version || ''}，不会提交审核或正式发布。`;
  try {
    await ElMessageBox.confirm(
      `${summary} AppID：${status.value?.appid || props.project.appid}；执行模式：${status.value?.mode || 'remote'}；版本描述：${options.desc || '—'}`,
      '确认真实微信操作',
      { type: 'warning', confirmButtonText: '确认并执行', cancelButtonText: '取消', distinguishCancelAndClose: true }
    );
  } catch {
    return null;
  }
  const authorization = await api.wechatAuthorize(props.project.id, { action, ...options });
  return authorization.id;
}

async function syncKey() {
  if (!keySyncReady.value) return;
  try {
    await ElMessageBox.confirm(
      `将从项目 .key 目录读取 ${status.value?.appid || props.project.appid} 的上传私钥，通过 Tailscale 同步到腾讯云执行器。私钥不会返回浏览器、不会写入日志或历史，只显示指纹。`,
      '同步上传私钥',
      { type: 'warning', confirmButtonText: '确认同步', cancelButtonText: '取消', distinguishCancelAndClose: true }
    );
  } catch {
    return;
  }
  syncingKey.value = true;
  try {
    const result = await api.wechatSyncKey(props.project.id);
    ElMessage.success(`私钥已同步，指纹 ${result.keyFingerprint}`);
    await load();
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    syncingKey.value = false;
  }
}

async function load() {
  loading.value = true;
  try {
    const [nextStatus, nextHistory, tests] = await Promise.all([
      api.wechatStatus(props.project.id).catch(() => null),
      api.wechatHistory(props.project.id).catch(() => []),
      api.tests(props.project.id).catch(() => ({ scenarios: [], reports: [] }))
    ]);
    status.value = nextStatus;
    history.value = nextHistory;
    scenarios.value = tests.scenarios;
    reports.value = tests.reports;
    if (!selectedScenario.value && scenarios.value.length) selectedScenario.value = scenarios.value[0].file;
    if (!report.value && reports.value.length) report.value = reports.value[0];
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    loading.value = false;
  }
}

async function runTests() {
  loading.value = true;
  try {
    report.value = await api.runTests(props.project.id, selectedScenario.value || undefined);
    ElMessage[report.value.ok ? 'success' : 'error'](report.value.ok ? '回归测试通过' : '回归测试失败');
    await load();
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    loading.value = false;
  }
}

async function previewQr() {
  loading.value = true;
  activeTask.value = null;
  try {
    let authorizationId: string | undefined;
    if (realPreview.value) {
      const authorization = await requestRealAuthorization('preview', { desc: desc.value });
      if (!authorization) return;
      authorizationId = authorization;
    }
    const result = await api.wechatPreview(props.project.id, {
      desc: desc.value,
      real: realPreview.value,
      confirm: realPreview.value,
      authorizationId
    });
    if (result.task) {
      qr.value = '';
      qrVisible.value = true;
      activeTask.value = result.task;
      progress.value = { message: '远程任务排队中', percent: 5 };
      const task = await pollTask(result.task.id);
      if (task.status !== 'success') throw new Error(task.error?.message || `远程任务 ${task.status}`);
      qr.value = api.wechatTaskQrcodeUrl(props.project.id, task.id);
      ElMessage.success('远程微信预览二维码已生成');
    } else {
      qr.value = result.qrcodeDataUrl;
      qrVisible.value = true;
      ElMessage[result.dryRun ? 'info' : 'success'](result.dryRun ? '已生成 dry-run 二维码，未调用微信服务器' : '微信预览二维码已生成');
    }
    history.value = await api.wechatHistory(props.project.id);
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    loading.value = false;
  }
}

async function upload() {
  loading.value = true;
  activeTask.value = null;
  try {
    let authorizationId: string | undefined;
    if (realUpload.value) {
      const authorization = await requestRealAuthorization('upload', { version: version.value, desc: desc.value });
      if (!authorization) return;
      authorizationId = authorization;
    }
    progress.value = { message: '准备上传', percent: 0 };
    const result = await api.wechatUpload(props.project.id, {
      version: version.value,
      desc: desc.value,
      real: realUpload.value,
      confirm: realUpload.value,
      authorizationId
    });
    uploadResult.value = result;
    if (result.task) {
      activeTask.value = result.task;
      const task = await pollTask(result.task.id);
      uploadResult.value = { ...result, task, status: task.status };
      if (task.status === 'success') {
        ElMessage.success('远程执行器已上传为微信开发版本（不等于体验版或正式发布）');
      } else {
        ElMessage.error(task.error?.message || `远程任务 ${task.status}`);
      }
    } else {
      ElMessage[result.dryRun ? 'info' : 'success'](
        result.dryRun ? 'dry-run 校验完成，未上传' : '已上传微信开发版本（未发布）'
      );
    }
    history.value = await api.wechatHistory(props.project.id);
    uploadVisible.value = false;
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    loading.value = false;
  }
}

async function pollTask(taskId: string): Promise<any> {
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const task = await api.wechatTask(props.project.id, taskId);
    activeTask.value = task;
    progress.value = { message: task.progress?.message || task.status, percent: task.progress?.percent || 0 };
    if (['success', 'failed', 'interrupted'].includes(task.status)) return task;
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
  throw new Error('等待远程任务超时；任务可能仍在执行，请稍后刷新历史');
}

function showTaskQr(row: any) {
  if (!row.taskId) return;
  qr.value = api.wechatTaskQrcodeUrl(props.project.id, row.taskId);
  qrVisible.value = true;
}

function statusType(status?: string): string {
  if (status === 'success') return 'success';
  if (status === 'failed' || status === 'interrupted') return 'danger';
  return 'warning';
}

function screenshotUrl(stepFile: string): string {
  if (!report.value) return '';
  return `/api/projects/${props.project.id}/tests/reports/${report.value.id}/screenshots/${encodeURIComponent(stepFile)}`;
}

onMounted(load);
</script>

<template>
  <div>
    <el-alert
      type="info"
      :closable="false"
      title="测试由 Playwright 驱动真实页面；微信 CI 只使用官方 miniprogram-ci。默认 dry-run，不会自动提交审核或发布。"
    />

    <div class="panel" style="margin-top: 14px">
      <div class="panel-header">固定回归测试</div>
      <div class="panel-body">
        <div class="toolbar" style="margin-top: 0">
          <el-select v-model="selectedScenario" style="width: 280px" placeholder="选择测试场景">
            <el-option v-for="scenario in scenarios" :key="scenario.file" :label="`${scenario.name}（${scenario.steps} 步）`" :value="scenario.file" />
          </el-select>
          <el-button type="primary" :loading="loading" @click="runTests">运行回归测试</el-button>
          <el-button text @click="load">刷新报告</el-button>
        </div>
        <el-empty v-if="!scenarios.length" description="没有匹配当前项目的测试场景" :image-size="60" />
        <div v-if="report" style="margin-top: 14px">
          <el-alert
            :type="report.ok ? 'success' : 'error'"
            :closable="false"
            :title="`${report.scenario} · ${report.ok ? '通过' : '失败'} · ${report.steps.length} 步 · ${report.durationMs}ms`"
            :description="report.error"
          />
          <div class="toolbar">
            <span class="muted">页面：{{ report.pagePath || '—' }}</span>
            <span class="muted">console errors：{{ report.consoleErrors.length }}</span>
            <span class="muted">网络失败：{{ report.networkFailures.length }}</span>
            <span class="grow" />
            <el-button v-if="report.screenshot" size="small" tag="a" :href="screenshotUrl(report.screenshot)" target="_blank">最终截图</el-button>
          </div>
          <el-table :data="report.steps" size="small" style="margin-top: 8px">
            <el-table-column prop="index" label="#" width="45" />
            <el-table-column prop="action" label="步骤" width="130" />
            <el-table-column prop="description" label="说明" min-width="180" />
            <el-table-column label="结果" width="80">
              <template #default="{ row }">
                <el-tag :type="row.ok ? 'success' : 'danger'" size="small">{{ row.ok ? '通过' : '失败' }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="durationMs" label="耗时" width="80" />
            <el-table-column prop="error" label="错误" min-width="200" show-overflow-tooltip />
            <el-table-column label="截图" width="80">
              <template #default="{ row }">
                <el-link v-if="row.screenshot" tag="a" :href="screenshotUrl(row.screenshot)" target="_blank">查看</el-link>
              </template>
            </el-table-column>
          </el-table>
        </div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-header">
        微信预览二维码与代码上传
        <span class="grow" />
        <el-button size="small" tag="a" href="https://mp.weixin.qq.com/" target="_blank">打开微信公众平台</el-button>
      </div>
      <div class="panel-body">
        <el-descriptions :column="3" border size="small">
          <el-descriptions-item label="AppID">{{ status?.appid || project.appid }}</el-descriptions-item>
          <el-descriptions-item label="执行模式">
            <el-tag :type="status?.mode === 'remote' ? 'warning' : (status?.mode === 'local' ? 'success' : 'info')" size="small">
              {{ status?.mode || 'dry-run' }}{{ status?.configuredMode === 'remote' && status?.mode === 'dry-run' ? '（远程已配置，未启用）' : '' }}
            </el-tag>
          </el-descriptions-item>
          <el-descriptions-item label="上传私钥">
            <el-tag :type="status?.keyConfigured ? 'success' : 'info'" size="small">
              {{ status?.keyConfigured ? `已配置（${status.keyFingerprint}）` : '未配置' }}
            </el-tag>
            <el-button
              v-if="keySyncReady"
              size="small"
              text
              type="primary"
              :loading="syncingKey"
              @click="syncKey"
            >
              {{ status?.keyConfigured ? '重新同步' : '同步到执行器' }}
            </el-button>
          </el-descriptions-item>
          <el-descriptions-item label="真实 CI">
            <el-tag :type="status?.uploadEnabled ? 'warning' : 'info'" size="small">
              {{ status?.uploadEnabled ? '已启用（工作台确认）' : 'dry-run' }}
            </el-tag>
          </el-descriptions-item>
          <el-descriptions-item label="AppID 白名单">
            <el-tag :type="status?.appidAllowed ? 'success' : 'danger'" size="small">{{ status?.appidAllowed ? '允许' : '不允许' }}</el-tag>
          </el-descriptions-item>
          <el-descriptions-item label="真实操作确认">
            <el-tag type="success" size="small">工作台一次性授权</el-tag>
          </el-descriptions-item>
        </el-descriptions>

        <el-alert
          v-if="status?.remote"
          :type="status.remote.reachable ? 'success' : 'error'"
          :closable="false"
          style="margin-top: 10px"
          :title="status.remote.reachable ? `远程执行器在线 · ${status.remote.url || ''}` : `远程执行器不可达：${status.remote.error || '未知错误'}`"
          :description="status.remote.reachable ? `版本 ${status.remote.version || '—'} · 队列 ${status.remote.queue?.running || 0} 运行/${status.remote.queue?.pending || 0} 等待 · 远程真实上传${status.remote.uploadEnabled ? '已启用' : '未启用'}` : '预览、项目管理和测试不受影响；真实 CI 会暂时不可用。'"
        />
        <el-alert v-if="status?.projectError" type="error" :closable="false" :title="status.projectError" style="margin-top: 8px" />

        <div class="toolbar">
          <el-checkbox v-model="realPreview" :disabled="!realReady">
            真实调用微信（需要私钥、AppID 白名单，并在弹窗中确认）
          </el-checkbox>
          <el-button type="primary" :icon="View" :loading="loading" @click="previewQr">生成微信预览二维码</el-button>
          <el-button :icon="Upload" :loading="loading" @click="uploadVisible = true">上传开发版本</el-button>
        </div>
        <el-alert
          v-if="realPreview"
          type="warning"
          :closable="false"
          title="真实调用会通过本地或腾讯云执行器使用官方 miniprogram-ci；不会自动提交审核或正式发布。"
          style="margin-top: 8px"
        />

        <el-progress v-if="loading && progress" :percentage="Number(progress.percent) || 0" :format="() => progress.message || ''" style="margin-top: 14px" />
        <div v-if="uploadResult" class="panel" style="margin-top: 14px; box-shadow: none">
          <div class="panel-body">
            <el-alert
              :type="uploadResult.dryRun ? 'info' : 'success'"
              :closable="false"
              :title="uploadResult.dryRun ? 'dry-run 校验通过，未上传' : (uploadResult.status && uploadResult.status !== 'success' ? `远程任务 ${uploadResult.status}` : '已上传为开发版本（不等于正式发布）')"
              :description="uploadResult.message"
            />
          </div>
        </div>

        <div v-if="history.length" style="margin-top: 16px">
          <div class="panel-header" style="padding-left: 0; border: 0">上传历史</div>
          <el-table :data="history" size="small">
            <el-table-column prop="at" label="时间" width="180" />
            <el-table-column prop="action" label="动作" width="80" />
            <el-table-column prop="mode" label="模式" width="90" />
            <el-table-column prop="version" label="版本" width="130" />
            <el-table-column prop="desc" label="描述" min-width="140" />
            <el-table-column label="状态" width="110">
              <template #default="{ row }">
                <el-tag :type="row.status ? statusType(row.status) : (row.ok ? 'success' : 'danger')" size="small">
                  {{ row.status || (row.ok ? '成功' : '失败') }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column label="二维码" width="80">
              <template #default="{ row }">
                <el-link v-if="row.qrcode && row.taskId" @click="showTaskQr(row)">查看</el-link>
                <span v-else class="muted">—</span>
              </template>
            </el-table-column>
            <el-table-column prop="error" label="错误" min-width="140" show-overflow-tooltip />
          </el-table>
        </div>
      </div>
    </div>

    <el-dialog v-model="qrVisible" title="微信预览二维码" width="400px">
      <div style="text-align: center">
        <img :src="qr" style="width: 300px; height: 300px" alt="微信预览二维码" />
        <p class="muted">dry-run 二维码只用于流程验证，不能扫码体验；远程预览二维码由腾讯云执行器通过官方 miniprogram-ci 生成。</p>
      </div>
    </el-dialog>

    <el-dialog v-model="uploadVisible" title="上传微信开发版本" width="560px">
      <el-form label-width="90px" class="narrow-form">
        <el-form-item label="版本号">
          <el-input v-model="version" />
        </el-form-item>
        <el-form-item label="版本描述">
          <el-input v-model="desc" />
        </el-form-item>
        <el-form-item label="真实上传">
          <el-switch v-model="realUpload" :disabled="!realReady" />
          <span class="muted" style="margin-left: 8px">上传到微信开发版本，不提交审核、不发布；点击“开始上传”后还会弹出确认</span>
        </el-form-item>
      </el-form>
      <el-alert v-if="realUpload" type="warning" :closable="false" title="确认后会由 NAS 签发一次性任务授权，再由官方 miniprogram-ci 上传；成功也只代表开发版本。" />
      <template #footer>
        <el-button @click="uploadVisible = false">取消</el-button>
        <el-button type="primary" :loading="loading" @click="upload">开始上传</el-button>
      </template>
    </el-dialog>
  </div>
</template>