<script setup lang="ts">
import { computed } from 'vue';
import { Camera, Delete, Monitor, RefreshRight, Setting, Upload, VideoPause, VideoPlay, View } from '@element-plus/icons-vue';
import type { ProjectView } from '@shared/types';

const props = defineProps<{ project: ProjectView; busy?: boolean }>();
const emit = defineEmits<{
  preview: [];
  start: [];
  stop: [];
  restart: [];
  delivery: [];
  config: [];
  remove: [];
}>();

const statusText = computed(() => ({
  running: '运行中', starting: '启动中', stopping: '停止中', stopped: '已停止', failed: '异常'
} as Record<string, string>)[props.project.state] || props.project.state);
const statusType = computed(() => props.project.state === 'running' ? 'success' : props.project.state === 'failed' ? 'danger' : 'info');
const iconText = computed(() => (props.project.name || props.project.appid || '小').slice(0, 1));
const compileText = computed(() => {
  const build = props.project.lastBuild;
  if (!build) return '尚未编译';
  return build.ok ? `${build.pages} 页 · ${build.durationMs}ms` : '编译失败';
});
</script>

<template>
  <el-card class="project-card" shadow="hover" :body-style="{ padding: '0' }">
    <div class="project-card-body">
      <div class="project-card-head">
        <div class="project-icon">{{ iconText }}</div>
        <div style="min-width: 0; flex: 1">
          <div class="project-card-title">{{ project.name }}</div>
          <div class="muted">{{ project.appid || '无 appid' }}</div>
        </div>
        <el-tag :type="statusType" size="small">{{ statusText }}</el-tag>
      </div>

      <div class="project-card-meta">
        <span>基础库 {{ project.baseLibVersion || '—' }}</span>
        <span>{{ compileText }}</span>
        <span v-if="project.port">:{{ project.port }}</span>
        <span v-if="!project.available" style="color: #f56c6c">{{ project.unavailableReason || '不可用' }}</span>
      </div>
      <el-alert v-if="project.lastBuild && !project.lastBuild.ok" type="error" :closable="false" :title="project.lastBuild.error" style="margin-top: 10px" />

      <div class="project-card-actions">
        <el-button type="primary" :icon="Monitor" :loading="busy" @click="emit('preview')">在线预览</el-button>
        <el-button v-if="project.state !== 'running'" :icon="VideoPlay" :loading="busy" @click="emit('start')">启动</el-button>
        <el-button v-else :icon="VideoPause" :loading="busy" @click="emit('stop')">停止</el-button>
        <el-button :icon="RefreshRight" :disabled="project.state !== 'running'" :loading="busy" @click="emit('restart')">重启</el-button>
      </div>
      <div class="project-card-actions secondary">
        <el-button text :icon="View" @click="emit('delivery')">测试/报告</el-button>
        <el-button text :icon="Camera" @click="emit('delivery')">微信二维码</el-button>
        <el-button text :icon="Upload" @click="emit('delivery')">上传开发版</el-button>
        <el-button text :icon="Setting" @click="emit('config')">配置</el-button>
        <el-button text type="danger" :icon="Delete" @click="emit('remove')">删除</el-button>
      </div>
    </div>
  </el-card>
</template>