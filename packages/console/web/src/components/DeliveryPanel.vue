<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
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
let progressTimer: number | undefined;

function defaultVersion(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `0.1.0-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}`;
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
  try {
    const result = await api.wechatPreview(props.project.id, {
      desc: desc.value,
      real: realPreview.value,
      confirm: realPreview.value
    });
    qr.value = result.qrcodeDataUrl;
    qrVisible.value = true;
    history.value = await api.wechatHistory(props.project.id);
    if (result.dryRun) ElMessage.info('已生成 dry-run 二维码，未调用微信服务器');
    else ElMessage.success('微信预览二维码已生成');
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    loading.value = false;
  }
}

async function upload() {
  loading.value = true;
  progress.value = { message: '准备上传', percent: 0 };
  progressTimer = window.setInterval(async () => {
    progress.value = await api.wechatProgress(props.project.id).catch(() => progress.value);
  }, 800);
  try {
    uploadResult.value = await api.wechatUpload(props.project.id, {
      version: version.value,
      desc: desc.value,
      real: realUpload.value,
      confirm: realUpload.value
    });
    history.value = await api.wechatHistory(props.project.id);
    ElMessage[uploadResult.value.dryRun ? 'info' : 'success'](
      uploadResult.value.dryRun ? 'dry-run 校验完成，未上传' : '已上传微信开发版本（未发布）'
    );
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    if (progressTimer) window.clearInterval(progressTimer);
    progressTimer = undefined;
    loading.value = false;
  }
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
      title="测试由 Playwright 驱动真实页面；微信上传使用 miniprogram-ci。默认 dry-run，不会自动提交审核或发布。"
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
          <el-descriptions-item label="上传私钥">
            <el-tag :type="status?.keyConfigured ? 'success' : 'info'" size="small">
              {{ status?.keyConfigured ? `已配置（${status.keyFingerprint}）` : '未配置' }}
            </el-tag>
          </el-descriptions-item>
          <el-descriptions-item label="真实 CI">
            <el-tag :type="status?.uploadEnabled ? 'warning' : 'info'" size="small">
              {{ status?.uploadEnabled ? '已启用（仍需 confirm）' : 'dry-run' }}
            </el-tag>
          </el-descriptions-item>
        </el-descriptions>

        <div class="toolbar">
          <el-checkbox v-model="realPreview" :disabled="!status?.keyConfigured || !status?.uploadEnabled">
            真实调用微信（需要私钥与 IP 白名单）
          </el-checkbox>
          <el-button type="primary" :icon="View" :loading="loading" @click="previewQr">生成微信预览二维码</el-button>
          <el-button :icon="Upload" :loading="loading" @click="uploadVisible = true">上传开发版本</el-button>
        </div>
        <el-alert
          v-if="realPreview"
          type="warning"
          :closable="false"
          title="真实调用会使用 miniprogram-ci 与微信服务器交互；不会自动提交审核或正式发布。"
          style="margin-top: 8px"
        />

        <el-progress v-if="loading && progress" :percentage="Number(progress.percent) || 0" :format="() => progress.message || ''" style="margin-top: 14px" />
        <div v-if="uploadResult" class="panel" style="margin-top: 14px; box-shadow: none">
          <div class="panel-body">
            <el-alert
              :type="uploadResult.dryRun ? 'info' : 'success'"
              :closable="false"
              :title="uploadResult.dryRun ? 'dry-run 校验通过，未上传' : '已上传为开发版本（不等于正式发布）'"
              :description="uploadResult.message"
            />
          </div>
        </div>

        <div v-if="history.length" style="margin-top: 16px">
          <div class="panel-header" style="padding-left: 0; border: 0">上传历史</div>
          <el-table :data="history" size="small">
            <el-table-column prop="at" label="时间" width="180" />
            <el-table-column prop="action" label="动作" width="80" />
            <el-table-column prop="mode" label="模式" width="80" />
            <el-table-column prop="version" label="版本" width="130" />
            <el-table-column prop="desc" label="描述" min-width="160" />
            <el-table-column label="结果" width="80">
              <template #default="{ row }">
                <el-tag :type="row.ok ? 'success' : 'danger'" size="small">{{ row.ok ? '成功' : '失败' }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="error" label="错误" min-width="160" show-overflow-tooltip />
          </el-table>
        </div>
      </div>
    </div>

    <el-dialog v-model="qrVisible" title="微信预览二维码" width="400px">
      <div style="text-align: center">
        <img :src="qr" style="width: 300px; height: 300px" alt="微信预览二维码" />
        <p class="muted">dry-run 二维码只用于流程验证，不能扫码体验；真实二维码需要配置私钥并显式确认。</p>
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
          <el-switch v-model="realUpload" :disabled="!status?.keyConfigured || !status?.uploadEnabled" />
          <span class="muted" style="margin-left: 8px">上传到微信开发版本，不提交审核、不发布</span>
        </el-form-item>
      </el-form>
      <el-alert v-if="realUpload" type="warning" :closable="false" title="将调用 miniprogram-ci 上传；请确认已获得上传授权和 AppID 白名单。" />
      <template #footer>
        <el-button @click="uploadVisible = false">取消</el-button>
        <el-button type="primary" :loading="loading" @click="upload">开始上传</el-button>
      </template>
    </el-dialog>
  </div>
</template>