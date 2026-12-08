<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { api } from '../api';
import type { ProjectView } from '@shared/types';

const props = defineProps<{ project: ProjectView }>();
const emit = defineEmits<{ refresh: [] }>();
const source = ref('');
const generated = ref(false);
const loading = ref(false);

const TEMPLATE = `export default {
  // 小程序启动前执行：预置 storage、mock 原生 API、拦截请求
  storage: { token: 'test-token' },
  network: {
    routes: {
      'POST **/api/login': { body: { code: 0, data: { token: 'test-token' } } }
    }
  },
  // 云开发本地测试适配：不连接真实 CloudBase
  cloud: {
    env: 'local-test',
    user: { openid: 'test-openid', nickName: '测试用户' },
    functions: {
      scoreRoom: (data, context) => ({ ok: true, data: { action: data.action, openid: context.openid } })
    },
    data: { todos: [{ _id: '1', title: '本地测试数据' }] }
  }
};
`;

async function load() {
  loading.value = true;
  try {
    const result = await api.setup(props.project.id);
    source.value = result.source;
    generated.value = result.generated;
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    loading.value = false;
  }
}

async function save() {
  if (!source.value.trim()) return ElMessage.warning('setup 内容不能为空');
  loading.value = true;
  try {
    await api.saveSetup(props.project.id, source.value);
    generated.value = true;
    ElMessage.success('已保存并重启项目');
    emit('refresh');
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    loading.value = false;
  }
}

async function clear() {
  loading.value = true;
  try {
    await api.clearSetup(props.project.id);
    source.value = '';
    generated.value = false;
    ElMessage.success('已清除后台 setup，恢复项目自带的 setup');
    emit('refresh');
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    loading.value = false;
  }
}

function useTemplate() {
  source.value = TEMPLATE;
}

onMounted(load);
</script>

<template>
  <div>
    <el-alert
      type="info"
      :closable="false"
      title="setup 在小程序启动前执行，可预置登录态、Mock 原生 API、拦截 wx.request，以及配置 wx.cloud 的本地测试适配。保存后会重启项目。"
    />
    <div class="toolbar">
      <el-tag v-if="generated" type="success">后台生成的 setup</el-tag>
      <el-tag v-else type="info">项目自带 setup（只读）</el-tag>
      <span class="grow" />
      <el-button size="small" @click="useTemplate">插入模板</el-button>
      <el-button size="small" @click="load">重新读取</el-button>
      <el-button size="small" type="danger" plain :disabled="!generated" @click="clear">清除后台 setup</el-button>
      <el-button size="small" type="primary" :loading="loading" @click="save">保存并重启</el-button>
    </div>
    <div class="panel setup-editor" style="margin-top: 12px">
      <div class="panel-header">
        setup 源码
        <span class="muted">保存在数据目录，不写入只读工作区</span>
      </div>
      <div class="panel-body">
        <el-input
          v-model="source"
          type="textarea"
          :rows="22"
          placeholder="export default { ... }"
          spellcheck="false"
        />
        <div v-if="!generated && source" class="muted" style="margin-top: 8px">
          项目自带 setup 不会被修改。直接保存会把当前内容复制到数据目录，成为后台 setup。
        </div>
      </div>
    </div>
  </div>
</template>