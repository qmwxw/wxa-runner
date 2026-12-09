<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Refresh, Upload } from '@element-plus/icons-vue';
import { api } from '../api';
import type { CiDashboard, CiProjectStatus } from '@shared/types';

const state = ref<CiDashboard | null>(null);
const loading = ref(false);
const busy = ref('');
const loadedAt = ref('');

const remote = computed(() => state.value?.remote || null);
const projects = computed(() => state.value?.projects || []);
const candidates = computed(() => (state.value?.candidates || []).filter(item => !item.added));

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    state.value = await api.ciState(true);
    loadedAt.value = new Date().toLocaleTimeString();
  } catch (error) {
    if (!silent) ElMessage.error(`读取远程 CI 状态失败：${(error as Error).message}`);
  } finally {
    loading.value = false;
  }
}

async function syncAll() {
  loading.value = true;
  try {
    state.value = await api.ciSyncAll();
    ElMessage.success('已按管理员批准的项目增量同步远端白名单');
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    loading.value = false;
  }
}

async function check(project: CiProjectStatus) {
  busy.value = `${project.projectId}:check`;
  try {
    await api.ciStatus(project.projectId);
    await load(true);
    ElMessage.success(`已刷新 ${project.name} 的远端状态`);
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    busy.value = '';
  }
}

async function approve(project: CiProjectStatus, syncKey = false) {
  const extra = syncKey
    ? '并读取项目 .key 私钥同步到腾讯云执行器（只返回 SHA-256 指纹）。'
    : '；私钥需要在下一步单独确认同步。';
  try {
    await ElMessageBox.confirm(
      `批准后 NAS 会自动把 ${project.name}（${project.appid}）加入腾讯云白名单${extra}`,
      syncKey ? '批准并同步私钥' : '批准远程 CI',
      { type: 'warning', confirmButtonText: '确认批准', cancelButtonText: '取消', distinguishCancelAndClose: true }
    );
  } catch {
    return;
  }
  busy.value = `${project.projectId}:approve`;
  try {
    await api.ciApprove(project.projectId, { syncKey });
    await load(true);
    ElMessage.success(syncKey ? '已批准并完成私钥同步' : '已批准，远端白名单将自动同步');
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    busy.value = '';
  }
}

async function syncProject(project: CiProjectStatus) {
  busy.value = `${project.projectId}:sync`;
  try {
    await api.ciSyncProject(project.projectId);
    await load(true);
    ElMessage.success('远端白名单已增量同步');
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    busy.value = '';
  }
}

async function syncKey(project: CiProjectStatus) {
  if (!project.localKey.detected || !project.localKey.sha256) {
    return ElMessage.warning(project.localKey.error || '没有检测到项目私钥');
  }
  const remoteDesc = project.remoteKey.sha256
    ? `远端已有私钥（${project.remoteKey.short}），本次将按确认覆盖。`
    : '远端尚未配置私钥。';
  try {
    await ElMessageBox.confirm(
      `将读取项目 ${project.localKey.path}（SHA-256 ${project.localKey.short}），通过 Tailscale 同步到腾讯云执行器。${remoteDesc}私钥内容不会返回浏览器，也不写入日志，仅记录 SHA-256。`,
      '确认同步私钥',
      { type: 'warning', confirmButtonText: '确认同步', cancelButtonText: '取消', distinguishCancelAndClose: true }
    );
  } catch {
    return;
  }
  busy.value = `${project.projectId}:key`;
  try {
    const result = await api.ciKeySync(project.projectId, project.localKey.sha256);
    await load(true);
    ElMessage.success(result.skipped ? result.message : `私钥已同步，指纹 ${result.keyFingerprint}`);
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    busy.value = '';
  }
}

async function revoke(project: CiProjectStatus) {
  try {
    await ElMessageBox.confirm(
      `撤销后 NAS 会从腾讯云白名单移除 ${project.appid}，真实微信预览/上传将回到未授权状态。此操作不会删除项目文件。`,
      '撤销远程 CI 授权',
      { type: 'warning', confirmButtonText: '确认撤销', cancelButtonText: '取消', distinguishCancelAndClose: true }
    );
  } catch {
    return;
  }
  busy.value = `${project.projectId}:revoke`;
  try {
    await api.ciRevoke(project.projectId, { revokeRemote: true, revokeKey: false });
    await load(true);
    ElMessage.success('已撤销远程 CI 授权');
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    busy.value = '';
  }
}

function approvalTag(approval: CiProjectStatus['approval']) {
  if (approval === 'approved') return { type: 'success', text: '已批准' };
  if (approval === 'revoked') return { type: 'danger', text: '已撤销' };
  return { type: 'warning', text: '待批准' };
}

function remoteTag(allowed: boolean | null) {
  if (allowed === true) return { type: 'success', text: '已授权' };
  if (allowed === false) return { type: 'danger', text: '未授权' };
  return { type: 'info', text: '未检查' };
}

function keyMatchTag(project: CiProjectStatus) {
  if (project.keyMatch === true) return { type: 'success', text: '一致' };
  if (project.keyMatch === false) return { type: 'danger', text: '不一致' };
  return { type: 'info', text: '—' };
}

function isBusy(project: CiProjectStatus, action: string): boolean {
  return busy.value === `${project.projectId}:${action}`;
}

let timer: number | undefined;
onMounted(async () => {
  await load();
  timer = window.setInterval(() => {
    if (!document.hidden && !busy.value) void load(true);
  }, 15_000);
});
onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer);
});
</script>

<template>
  <div>
    <div class="dashboard-head">
      <h2>远程 CI 统一授权</h2>
      <span class="muted">{{ projects.length }} 个项目</span>
      <span class="grow" />
      <el-button :icon="Refresh" :loading="loading" @click="load()">刷新状态</el-button>
      <el-button type="primary" :icon="Upload" :loading="loading" @click="syncAll">立即同步配置</el-button>
    </div>

    <el-alert
      v-if="state && !state.autoSync"
      type="info"
      :closable="false"
      style="margin-bottom: 12px"
      title="自动同步未启用"
      description="设置 WXA_CI_AUTO_SYNC=1 后，NAS 会在启动、项目变更和定时任务中自动同步已批准 AppID；当前仍可手动批准和同步。"
    />

    <div class="panel" style="margin-top: 0">
      <div class="panel-header">
        腾讯云执行器
        <span class="grow" />
        <span class="muted">{{ loadedAt ? `页面刷新 ${loadedAt}` : '尚未刷新' }}</span>
      </div>
      <div class="panel-body">
        <el-descriptions :column="4" border size="small">
          <el-descriptions-item label="地址">{{ remote?.url || '未配置' }}</el-descriptions-item>
          <el-descriptions-item label="连通性">
            <el-tag :type="remote?.reachable ? 'success' : remote?.reachable === false ? 'danger' : 'info'" size="small">
              {{ remote?.reachable ? '在线' : remote?.reachable === false ? '不可达' : '未检查' }}
            </el-tag>
          </el-descriptions-item>
          <el-descriptions-item label="白名单">
            rev {{ remote?.allowlistRevision ?? '—' }} · {{ remote?.allowlistCount ?? '—' }} 个 AppID
          </el-descriptions-item>
          <el-descriptions-item label="最近同步">{{ remote?.lastSyncAt ? new Date(remote.lastSyncAt).toLocaleString() : '—' }}</el-descriptions-item>
        </el-descriptions>
        <el-alert
          v-if="remote?.lastError"
          type="warning"
          :closable="false"
          style="margin-top: 10px"
          :title="remote.lastError"
          :description="remote.nextRetryAt ? `下次重试：${new Date(remote.nextRetryAt).toLocaleString()}（第 ${remote.attempts} 次）` : undefined"
        />
      </div>
    </div>

    <div class="panel">
      <div class="panel-header">项目授权明细</div>
      <div class="panel-body">
        <el-table v-loading="loading" :data="projects" size="small" row-key="projectId">
          <el-table-column type="expand">
            <template #default="{ row }">
              <div style="padding: 4px 24px 12px">
                <div class="muted" v-if="row.messages?.length">
                  <div v-for="(message, index) in row.messages" :key="index">· {{ message }}</div>
                </div>
                <div class="muted" style="margin-top: 6px">
                  本地私钥：{{ row.localKey.path || '未检测到' }}<br />
                  批准：{{ row.approvedBy || '—' }} · {{ row.approvedAt ? new Date(row.approvedAt).toLocaleString() : '—' }}<br />
                  项目目录：{{ row.path || '—' }}
                </div>
              </div>
            </template>
          </el-table-column>
          <el-table-column label="项目 / AppID" min-width="190">
            <template #default="{ row }">
              <div>{{ row.name }}</div>
              <div class="muted">{{ row.appid }}</div>
            </template>
          </el-table-column>
          <el-table-column label="本地私钥" width="120">
            <template #default="{ row }">
              <el-tag v-if="row.localKey.detected" type="success" size="small">{{ row.localKey.short }}</el-tag>
              <el-tooltip v-else :content="row.localKey.error || '未检测到 .key 私钥'" placement="top">
                <el-tag type="info" size="small">未检测到</el-tag>
              </el-tooltip>
            </template>
          </el-table-column>
          <el-table-column label="NAS 授权" width="90">
            <template #default="{ row }">
              <el-tag :type="approvalTag(row.approval).type" size="small">{{ approvalTag(row.approval).text }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="腾讯云授权" width="100">
            <template #default="{ row }">
              <el-tag :type="remoteTag(row.remoteAuthorization.allowed).type" size="small">{{ remoteTag(row.remoteAuthorization.allowed).text }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="远端私钥" width="110">
            <template #default="{ row }">
              <el-tag v-if="row.remoteKey.configured" type="success" size="small">{{ row.remoteKey.short }}</el-tag>
              <el-tag v-else type="info" size="small">{{ row.remoteKey.configured === false ? '未配置' : '未检查' }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="指纹一致" width="85">
            <template #default="{ row }">
              <el-tag :type="keyMatchTag(row).type" size="small">{{ keyMatchTag(row).text }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="最近同步" width="160">
            <template #default="{ row }">
              <span class="muted">{{ row.lastSyncAt ? new Date(row.lastSyncAt).toLocaleString() : '—' }}</span>
            </template>
          </el-table-column>
          <el-table-column label="失败原因" min-width="180" show-overflow-tooltip>
            <template #default="{ row }">
              <span :class="row.lastError ? 'text-danger' : 'muted'">{{ row.lastError || '—' }}</span>
            </template>
          </el-table-column>
          <el-table-column label="操作" width="330" fixed="right">
            <template #default="{ row }">
              <el-button size="small" text :loading="isBusy(row, 'check')" @click="check(row)">检查</el-button>
              <el-button
                v-if="row.approval !== 'approved'"
                size="small"
                type="primary"
                :loading="isBusy(row, 'approve')"
                @click="approve(row)"
              >批准</el-button>
              <el-button
                v-if="row.approval === 'approved' && row.localKey.detected"
                size="small"
                text
                type="primary"
                :loading="isBusy(row, 'key')"
                @click="syncKey(row)"
              >同步私钥</el-button>
              <el-button size="small" text :loading="isBusy(row, 'sync')" @click="syncProject(row)">同步配置</el-button>
              <el-button
                v-if="row.approval === 'approved'"
                size="small"
                text
                type="danger"
                :loading="isBusy(row, 'revoke')"
                @click="revoke(row)"
              >撤销</el-button>
            </template>
          </el-table-column>
        </el-table>
        <el-empty v-if="!projects.length && !loading" description="还没有已添加的项目" :image-size="60" />
      </div>
    </div>

    <div v-if="candidates.length" class="panel">
      <div class="panel-header">发现但未添加的项目</div>
      <div class="panel-body">
        <el-table :data="candidates" size="small">
          <el-table-column prop="name" label="项目" min-width="160" />
          <el-table-column prop="appid" label="AppID" width="190" />
          <el-table-column prop="path" label="路径" min-width="240" show-overflow-tooltip />
          <el-table-column label="状态" width="110">
            <template #default>未添加，不参与同步</template>
          </el-table-column>
        </el-table>
      </div>
    </div>
  </div>
</template>
