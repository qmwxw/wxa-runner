<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { Plus, Refresh, Search } from '@element-plus/icons-vue';
import { api } from './api';
import type { ConsoleHealth, DiscoveredProject, ProjectView } from '@shared/types';
import ProjectWorkspace from './components/ProjectWorkspace.vue';

const projects = ref<ProjectView[]>([]);
const health = ref<ConsoleHealth | null>(null);
const selectedId = ref<string | null>(null);
const loading = ref(false);
const addVisible = ref(false);
const addPath = ref('');
const addName = ref('');
const discoverVisible = ref(false);
const discovered = ref<DiscoveredProject[]>([]);
const discovering = ref(false);
let timer: number | undefined;

const selected = computed(() => projects.value.find(project => project.id === selectedId.value) || null);

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    const [nextProjects, nextHealth] = await Promise.all([api.projects(), api.health()]);
    projects.value = nextProjects;
    health.value = nextHealth;
    if (!selectedId.value && projects.value.length) selectedId.value = projects.value[0].id;
    if (selectedId.value && !projects.value.some(project => project.id === selectedId.value)) selectedId.value = projects.value[0]?.id || null;
  } catch (error) {
    if (!silent) ElMessage.error(`读取项目失败：${(error as Error).message}`);
  } finally {
    loading.value = false;
  }
}

function select(project: ProjectView) {
  selectedId.value = project.id;
}

async function addProject() {
  if (!addPath.value.trim()) return ElMessage.warning('请填写项目路径（project.config.json 所在目录）');
  try {
    const project = await api.add(addPath.value.trim(), addName.value.trim() || undefined);
    addVisible.value = false;
    addPath.value = '';
    addName.value = '';
    await load(true);
    selectedId.value = project.id;
    ElMessage.success('项目已添加');
  } catch (error) {
    ElMessage.error((error as Error).message);
  }
}

async function openDiscover() {
  discoverVisible.value = true;
  discovering.value = true;
  try {
    discovered.value = await api.discover();
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    discovering.value = false;
  }
}

async function addDiscovered(project: DiscoveredProject) {
  try {
    const added = await api.add(project.path);
    project.added = true;
    project.id = added.id;
    await load(true);
    ElMessage.success(`已添加 ${project.name}`);
  } catch (error) {
    ElMessage.error((error as Error).message);
  }
}

async function removeProject(project: ProjectView) {
  try {
    await api.remove(project.id);
    await load(true);
    ElMessage.success('项目已删除');
  } catch (error) {
    ElMessage.error((error as Error).message);
  }
}

function statusText(state: string): string {
  return ({ running: '运行中', starting: '启动中', stopping: '停止中', stopped: '已停止', failed: '异常' } as Record<string, string>)[state] || state;
}

onMounted(() => {
  void load();
  timer = window.setInterval(() => {
    if (!document.hidden) void load(true);
  }, 4000);
});
onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer);
});
</script>

<template>
  <div class="app-shell">
    <aside class="sidebar">
      <div class="sidebar-header">
        <div class="brand">
          <span class="brand-mark">微</span>
          <span>miniprogram-preview</span>
        </div>
        <div class="muted" style="margin-top: 6px">小程序预览与智能体调试</div>
        <div class="sidebar-actions">
          <el-button size="small" :icon="Plus" @click="addVisible = true">添加</el-button>
          <el-button size="small" :icon="Search" @click="openDiscover">发现</el-button>
        </div>
      </div>
      <div class="project-list">
        <div
          v-for="project in projects"
          :key="project.id"
          class="project-item"
          :class="{ active: project.id === selectedId }"
          @click="select(project)"
        >
          <div class="project-item-top">
            <span class="status-dot" :class="project.state" />
            <span class="project-name">{{ project.name }}</span>
            <el-tag size="small" :type="project.state === 'running' ? 'success' : project.state === 'failed' ? 'danger' : 'info'">
              {{ statusText(project.state) }}
            </el-tag>
          </div>
          <div class="project-meta">
            <span>{{ project.appid || '无 appid' }}</span>
            <span v-if="project.port">:{{ project.port }}</span>
            <span v-if="!project.available" style="color: #f56c6c">不可用</span>
          </div>
        </div>
        <el-empty v-if="!projects.length" description="还没有项目" :image-size="80" />
      </div>
    </aside>

    <main class="main">
      <div class="topbar">
        <span class="topbar-title">小程序预览与调试</span>
        <span class="topbar-spacer" />
        <div class="health">
          <span>
            基础库
            <b :class="health?.baseLib.available ? 'ok' : 'bad'">
              {{ health?.baseLib.available ? health.baseLib.versions.join(' / ') : '未找到' }}
            </b>
          </span>
          <span>
            公共浏览器
            <b :class="health?.browser.ok ? 'ok' : 'bad'">
              {{ health?.browser.ok ? health.browser.browser || '已连接' : '不可用' }}
            </b>
          </span>
          <el-button text :icon="Refresh" :loading="loading" @click="load()">刷新</el-button>
        </div>
      </div>

      <div class="workspace">
        <div v-if="!selected" class="workspace-empty">
          <el-empty description="选择左侧项目开始预览，或先添加项目" :image-size="110" />
        </div>
        <ProjectWorkspace
          v-else
          :key="selected.id"
          :project="selected"
          @refresh="load(true)"
          @remove="removeProject(selected)"
        />
      </div>
    </main>

    <el-dialog v-model="addVisible" title="添加小程序项目" width="520px">
      <el-form label-width="90px" class="narrow-form">
        <el-form-item label="项目路径">
          <el-input v-model="addPath" placeholder="/workspace/miniprograms/xxx（project.config.json 所在目录）" />
        </el-form-item>
        <el-form-item label="显示名称">
          <el-input v-model="addName" placeholder="留空时读取 project.config.json 的 projectname" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="addVisible = false">取消</el-button>
        <el-button type="primary" @click="addProject">添加</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="discoverVisible" title="自动发现工作区项目" width="760px">
      <el-table v-loading="discovering" :data="discovered" height="420">
        <el-table-column prop="name" label="项目" min-width="140" />
        <el-table-column prop="appid" label="appid" min-width="180" />
        <el-table-column prop="miniprogramRoot" label="miniprogramRoot" width="130" />
        <el-table-column prop="path" label="路径" min-width="240" show-overflow-tooltip />
        <el-table-column label="操作" width="90" fixed="right">
          <template #default="{ row }">
            <el-button v-if="!row.added" size="small" type="primary" @click="addDiscovered(row)">添加</el-button>
            <el-tag v-else size="small" type="success">已添加</el-tag>
          </template>
        </el-table-column>
      </el-table>
      <template #footer>
        <el-button @click="discoverVisible = false">关闭</el-button>
      </template>
    </el-dialog>
  </div>
</template>