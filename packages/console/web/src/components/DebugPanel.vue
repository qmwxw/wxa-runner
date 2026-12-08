<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { Camera, Refresh } from '@element-plus/icons-vue';
import { api } from '../api';
import type { DebugState, ProjectView } from '@shared/types';

const props = defineProps<{ project: ProjectView }>();
const state = ref<DebugState | null>(null);
const loading = ref(false);
const screenshotVisible = ref(false);
const screenshotSrc = ref('');
const action = ref('evaluate');
const selector = ref('');
const value = ref('');
const script = ref('document.title');
const path = ref('');
let timer: number | undefined;

async function refresh(silent = false) {
  if (props.project.state !== 'running') return;
  if (!silent) loading.value = true;
  try {
    state.value = await api.debugState(props.project.id);
  } catch (error) {
    if (!silent) ElMessage.error((error as Error).message);
  } finally {
    loading.value = false;
  }
}

async function start() {
  loading.value = true;
  try {
    state.value = await api.debugStart(props.project.id, path.value || undefined);
    ElMessage.success('浏览器上下文已创建');
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    loading.value = false;
  }
}

async function runAction() {
  try {
    const payload: Record<string, unknown> = { action: action.value };
    if (action.value === 'navigate') payload.path = path.value;
    if (['click', 'fill'].includes(action.value)) payload.selector = selector.value;
    if (action.value === 'fill') payload.value = value.value;
    if (action.value === 'evaluate') payload.script = script.value;
    state.value = await api.debugAction(props.project.id, payload);
    ElMessage.success('操作已执行');
  } catch (error) {
    ElMessage.error((error as Error).message);
  }
}

async function screenshot() {
  if (props.project.state !== 'running') return ElMessage.warning('项目没有运行');
  screenshotSrc.value = api.screenshotUrl(props.project.id, path.value || undefined);
  screenshotVisible.value = true;
}

async function closeSession() {
  try {
    await api.closeDebug(props.project.id);
    state.value = null;
    ElMessage.success('已关闭本任务的浏览器上下文');
  } catch (error) {
    ElMessage.error((error as Error).message);
  }
}

function levelClass(level: string) {
  return level === 'error' ? 'console-line error' : level === 'warn' ? 'console-line warn' : 'console-line';
}

watch(() => props.project.state, value => {
  if (value !== 'running') state.value = null;
});

onMounted(() => {
  void refresh();
  timer = window.setInterval(() => {
    if (!document.hidden) void refresh(true);
  }, 3000);
});
onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer);
});
</script>

<template>
  <div>
    <el-alert
      v-if="project.state !== 'running'"
      type="info"
      :closable="false"
      title="项目没有运行。启动后可以创建独立的浏览器上下文，查看控制台、网络请求和截图。"
    />
    <template v-else>
      <div class="toolbar" style="margin-top: 0">
        <el-button type="primary" :icon="Refresh" :loading="loading" @click="start">连接公共浏览器</el-button>
        <el-button :icon="Camera" @click="screenshot">截图</el-button>
        <el-button text @click="closeSession">关闭调试上下文</el-button>
        <span class="grow" />
        <span class="muted" v-if="state">仅关闭本任务创建的上下文，不影响公共浏览器和其他标签页</span>
      </div>

      <div class="toolbar">
        <el-select v-model="action" style="width: 120px">
          <el-option label="执行脚本" value="evaluate" />
          <el-option label="点击元素" value="click" />
          <el-option label="填写输入框" value="fill" />
          <el-option label="按键" value="press" />
          <el-option label="跳转页面" value="navigate" />
        </el-select>
        <el-input v-if="action === 'navigate'" v-model="path" placeholder="pages/board/board" style="width: 220px" />
        <el-input v-if="['click', 'fill'].includes(action)" v-model="selector" placeholder="CSS 选择器，如 .start-btn" style="width: 260px" />
        <el-input v-if="action === 'fill'" v-model="value" placeholder="输入内容" style="width: 180px" />
        <el-input v-if="action === 'evaluate'" v-model="script" placeholder="在宿主页面执行的 JS" style="width: 360px" />
        <el-button @click="runAction">执行</el-button>
      </div>

      <el-row :gutter="14" style="margin-top: 14px">
        <el-col :span="14">
          <div class="panel" style="margin-top: 0">
            <div class="panel-header">控制台</div>
            <div class="console-list">
              <div v-for="line in state?.console || []" :key="line.id" :class="levelClass(line.level)">
                <span class="console-time">{{ new Date(line.time).toLocaleTimeString() }}</span>{{ line.message }}
              </div>
              <el-empty v-if="!state?.console?.length" description="还没有控制台输出" :image-size="60" />
            </div>
          </div>
        </el-col>
        <el-col :span="10">
          <div class="panel" style="margin-top: 0">
            <div class="panel-header">网络请求（{{ state?.network?.length || 0 }}）</div>
            <el-table :data="(state?.network || []).slice(-100).reverse()" height="360" size="small">
              <el-table-column prop="method" label="方法" width="70" />
              <el-table-column prop="status" label="状态" width="70" />
              <el-table-column prop="url" label="地址" min-width="200" show-overflow-tooltip />
            </el-table>
          </div>
        </el-col>
      </el-row>
    </template>

    <el-dialog v-model="screenshotVisible" title="页面截图" width="880px">
      <img :src="screenshotSrc" class="screenshot-image" alt="页面截图" />
      <template #footer>
        <el-button @click="screenshotVisible = false">关闭</el-button>
        <el-button type="primary" tag="a" :href="screenshotSrc" :download="`${project.name}.png`">下载 PNG</el-button>
      </template>
    </el-dialog>
  </div>
</template>