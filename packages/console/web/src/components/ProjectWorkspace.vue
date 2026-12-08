<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Camera, CopyDocument, Delete, Link, Refresh, RefreshRight, VideoPause, VideoPlay } from '@element-plus/icons-vue';
import { api } from '../api';
import { DEVICE_PRESETS } from '@shared/devices';
import type { LogEntry, ProjectView } from '@shared/types';
import DebugPanel from './DebugPanel.vue';
import SetupPanel from './SetupPanel.vue';
import DeliveryPanel from './DeliveryPanel.vue';

const props = defineProps<{ project: ProjectView; initialTab?: string }>();
const emit = defineEmits<{ refresh: []; remove: [] }>();

const activeTab = ref(props.initialTab || 'preview');
const route = ref('');
const pages = ref<string[]>([]);
const reloadKey = ref(0);
const logs = ref<LogEntry[]>([]);
const busy = ref(false);
const screenshotVisible = ref(false);
const screenshotSrc = ref('');
const settings = reactive({
  name: props.project.name,
  device: props.project.device,
  baseLibVersion: props.project.baseLibVersion || '',
  autoStart: props.project.autoStart,
  envText: JSON.stringify(props.project.env || {}, null, 2)
});
let events: EventSource | undefined;

const previewBase = computed(() => props.project.port ? `${location.protocol}//${location.hostname}:${props.project.port}/` : '');
const previewUrl = computed(() => {
  if (!previewBase.value) return '';
  return route.value ? `${previewBase.value}?path=${encodeURIComponent(route.value)}` : previewBase.value;
});
const iframeSrc = computed(() => previewUrl.value);
const iframeKey = computed(() => `${iframeSrc.value}#${reloadKey.value}`);

async function run(action: 'start' | 'stop' | 'restart') {
  busy.value = true;
  try {
    await api[action](props.project.id);
    if (action !== 'stop') await loadPages();
    ElMessage.success(action === 'start' ? '项目已启动' : action === 'stop' ? '项目已停止' : '项目已重启');
    emit('refresh');
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    busy.value = false;
    await loadLogs();
  }
}

async function loadPages() {
  try {
    const result = await api.pages(props.project.id);
    pages.value = result.pages;
    if (result.buildError) ElMessage.error(`编译失败：${result.buildError.split('\n')[0]}`);
    if (!route.value && pages.value.length) route.value = pages.value[0];
    if (route.value && !pages.value.includes(route.value)) route.value = pages.value[0] || '';
  } catch {
    pages.value = [];
  }
}

async function loadLogs() {
  try {
    logs.value = await api.logs(props.project.id);
  } catch {
    // 项目可能刚被删除
  }
}

async function saveSettings() {
  let env: Record<string, string> = {};
  try {
    env = settings.envText.trim() ? JSON.parse(settings.envText) : {};
    for (const [key, value] of Object.entries(env)) {
      if (!key.startsWith('WXA_') || typeof value !== 'string') throw new Error('只允许 WXA_ 开头的字符串变量');
    }
  } catch (error) {
    return ElMessage.error(`环境变量格式不正确：${(error as Error).message}`);
  }
  busy.value = true;
  try {
    await api.update(props.project.id, {
      name: settings.name,
      device: settings.device,
      baseLibVersion: settings.baseLibVersion || undefined,
      autoStart: settings.autoStart,
      env
    });
    ElMessage.success('配置已保存');
    emit('refresh');
    await loadPages();
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    busy.value = false;
  }
}

async function screenshot() {
  if (props.project.state !== 'running') return ElMessage.warning('项目没有运行');
  screenshotSrc.value = api.screenshotUrl(props.project.id, route.value || undefined);
  screenshotVisible.value = true;
}

async function copyLink() {
  if (!previewUrl.value) return;
  await navigator.clipboard?.writeText(previewUrl.value).catch(() => undefined);
  ElMessage.success('预览地址已复制');
}

async function confirmRemove() {
  try {
    await ElMessageBox.confirm('确定删除这个项目？只删除后台配置，不会删除项目文件。', '删除项目', { type: 'warning' });
    emit('remove');
  } catch {
    // 取消
  }
}

function refreshPreview() {
  reloadKey.value++;
}

function connectEvents() {
  events?.close();
  events = new EventSource(api.eventsUrl(props.project.id));
  events.onmessage = event => {
    try {
      const message = JSON.parse(event.data);
      if (message.type === 'snapshot') return;
      if (message.type === 'event') {
        const payload = message.data;
        if (payload?.type === 'log' && payload.data) {
          logs.value.push(payload.data);
          if (logs.value.length > 500) logs.value.splice(0, logs.value.length - 500);
        }
        if (payload?.type === 'build' || payload?.type === 'status' || payload?.type === 'error') emit('refresh');
      }
    } catch {
      // 忽略心跳和坏消息
    }
  };
}

watch(() => props.initialTab, value => {
  if (value) activeTab.value = value;
});
watch(() => props.project.state, state => {
  if (state === 'running') {
    void loadPages();
    reloadKey.value++;
  }
});
watch(() => props.project.port, () => refreshPreview());

onMounted(async () => {
  await Promise.all([loadPages(), loadLogs()]);
  connectEvents();
  if (!route.value && props.project.pages?.length) route.value = props.project.pages[0];
});
onBeforeUnmount(() => events?.close());
</script>

<template>
  <div>
    <div class="project-head">
      <h2>{{ project.name }}</h2>
      <el-tag :type="project.state === 'running' ? 'success' : project.state === 'failed' ? 'danger' : 'info'">
        {{ ({ running: '运行中', starting: '启动中', stopping: '停止中', stopped: '已停止', failed: '异常' } as Record<string, string>)[project.state] || project.state }}
      </el-tag>
      <span class="appid">{{ project.appid || '无 appid' }}</span>
      <span class="muted">基础库 {{ project.baseLibVersion || '—' }}</span>
      <span class="muted" v-if="project.lastBuild">
        编译 {{ project.lastBuild.ok ? '成功' : '失败' }} · {{ project.lastBuild.pages }} 页 · {{ project.lastBuild.durationMs }}ms
      </span>
    </div>

    <el-alert
      v-if="!project.available"
      class="alert-space"
      type="error"
      :closable="false"
      :title="project.unavailableReason || '项目不可用'"
    />
    <el-alert
      v-if="project.lastBuild && !project.lastBuild.ok"
      class="alert-space"
      type="error"
      :closable="false"
      title="编译失败"
      :description="project.lastBuild.error"
    />

    <div class="toolbar">
      <el-button v-if="project.state !== 'running'" type="primary" :icon="VideoPlay" :loading="busy" @click="run('start')">启动</el-button>
      <el-button v-else type="danger" plain :icon="VideoPause" :loading="busy" @click="run('stop')">停止</el-button>
      <el-button :icon="RefreshRight" :loading="busy" :disabled="project.state !== 'running'" @click="run('restart')">重启</el-button>
      <el-select v-model="route" style="width: 230px" placeholder="页面路由" filterable :disabled="!pages.length">
        <el-option v-for="page in pages" :key="page" :label="page" :value="page" />
      </el-select>
      <el-select v-model="settings.device" style="width: 160px" @change="saveSettings">
        <el-option v-for="device in DEVICE_PRESETS" :key="device.id" :label="device.name" :value="device.id" />
      </el-select>
      <el-button :icon="Camera" @click="screenshot">截图</el-button>
      <el-button :icon="Refresh" @click="refreshPreview">刷新预览</el-button>
      <span class="grow" />
      <el-button v-if="previewUrl" :icon="Link" tag="a" :href="previewUrl" target="_blank">打开新窗口</el-button>
      <el-button v-if="previewUrl" :icon="CopyDocument" @click="copyLink">复制地址</el-button>
    </div>
    <div v-if="previewUrl" class="muted" style="margin-top: 6px">{{ previewUrl }}</div>

    <el-tabs v-model="activeTab" class="tab-pane">
      <el-tab-pane label="预览" name="preview">
        <div class="panel" style="margin-top: 0">
          <div class="panel-header">
            手机模拟器
            <span class="muted" v-if="project.state !== 'running'">项目没有运行，启动后这里会显示小程序</span>
          </div>
          <div class="panel-body preview-body">
            <iframe v-if="project.state === 'running' && previewUrl" :key="iframeKey" :src="iframeSrc" class="preview-frame" />
            <div v-else class="workspace-empty" style="height: 420px">
              <el-empty description="启动项目后预览" :image-size="90" />
            </div>
          </div>
        </div>
      </el-tab-pane>

      <el-tab-pane label="调试" name="debug">
        <DebugPanel v-if="activeTab === 'debug'" :project="project" />
      </el-tab-pane>

      <el-tab-pane label="日志" name="logs">
        <div class="panel" style="margin-top: 0">
          <div class="panel-header">编译与运行日志</div>
          <div class="console-list">
            <div v-for="line in logs" :key="line.id" :class="line.level === 'error' ? 'console-line error' : line.level === 'warn' ? 'console-line warn' : 'console-line'">
              <span class="console-time">{{ new Date(line.time).toLocaleTimeString() }}</span>[{{ line.source }}] {{ line.message }}
            </div>
            <el-empty v-if="!logs.length" description="还没有日志" :image-size="60" />
          </div>
        </div>
      </el-tab-pane>

      <el-tab-pane label="Mock / Setup" name="setup">
        <SetupPanel v-if="activeTab === 'setup'" :project="project" @refresh="emit('refresh')" />
      </el-tab-pane>

      <el-tab-pane label="交付" name="delivery">
        <DeliveryPanel v-if="activeTab === 'delivery'" :project="project" />
      </el-tab-pane>

      <el-tab-pane label="配置" name="config">
        <div class="panel" style="margin-top: 0">
          <div class="panel-header">项目配置</div>
          <div class="panel-body">
            <el-form label-width="110px" class="narrow-form" style="max-width: 680px">
              <el-form-item label="显示名称">
                <el-input v-model="settings.name" />
              </el-form-item>
              <el-form-item label="设备尺寸">
                <el-select v-model="settings.device" style="width: 100%">
                  <el-option v-for="device in DEVICE_PRESETS" :key="device.id" :label="`${device.name}（${device.screenWidth}×${device.screenHeight}）`" :value="device.id" />
                </el-select>
              </el-form-item>
              <el-form-item label="基础库版本">
                <el-input v-model="settings.baseLibVersion" placeholder="留空使用默认兼容版本，如 3.7.0" />
              </el-form-item>
              <el-form-item label="自动启动">
                <el-switch v-model="settings.autoStart" />
              </el-form-item>
              <el-form-item label="WXA_ 环境变量">
                <el-input v-model="settings.envText" type="textarea" :rows="5" placeholder='{"WXA_TOKEN": "test"}' />
              </el-form-item>
              <el-form-item>
                <el-button type="primary" :loading="busy" @click="saveSettings">保存配置</el-button>
                <el-button type="danger" plain :icon="Delete" @click="confirmRemove">删除项目</el-button>
              </el-form-item>
            </el-form>
            <div class="muted">
              项目根目录：{{ project.path }}<br />
              小程序目录：{{ project.projectPath }}<br />
              后台 setup：{{ project.setupFile || '未生成（使用项目自带 setup）' }}
            </div>
          </div>
        </div>
      </el-tab-pane>
    </el-tabs>

    <el-dialog v-model="screenshotVisible" title="页面截图" width="880px">
      <img :src="screenshotSrc" class="screenshot-image" alt="页面截图" />
      <template #footer>
        <el-button @click="screenshotVisible = false">关闭</el-button>
        <el-button type="primary" tag="a" :href="screenshotSrc" :download="`${project.name}.png`">下载 PNG</el-button>
      </template>
    </el-dialog>
  </div>
</template>