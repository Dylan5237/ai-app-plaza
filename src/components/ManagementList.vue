<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, toRefs, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { apiRequest } from '../lib/api.js'
import ListPagination from './ListPagination.vue'
import { formatDateTime } from '../lib/date.ts'
import { identity } from '../lib/identity.js'

const emit = defineEmits([
  'open-app', 'open-update', 'open-publication', 'open-editor', 'open-create', 'open-access',
  'edit-publication', 'open-transfer', 'decide-transfer',
])
const props = defineProps({
  state: { type: Object, required: true },
  ready: { type: Boolean, default: true },
  managementEnabled: { type: Boolean, default: false },
  managementMode: { type: String, default: 'disabled' },
  transferDecision: { type: Object, default: null },
})
const { view, query, status, kind, sort, pendingSort, page, pageSize } = toRefs(props.state)
const records = ref(null)
const table = ref(null)
const footer = ref(null)
let layoutObserver
let layoutFrame = 0
const rows = ref([])
const transfers = ref([])
const transferError = ref('')
const progress = ref(null)
const total = ref(0)
const loading = ref(false)
const error = ref('')
const mutating = ref('')
const isApps = computed(() => ['apps', 'trash'].includes(view.value))
const identityPending = computed(() => props.managementMode === 'identity' && !identity.user)
const identityPendingTitle = computed(() => identity.busy
  ? '正在核验天宫身份…'
  : identity.switchRequired
    ? '检测到天宫账号已切换，请在左侧身份区确认切换后管理本人应用。'
    : '请先在左侧核验天宫身份后再管理本人应用。')
const legacyTransferHint = ref(false)
const showTransfers = computed(() => !identityPending.value && view.value === 'apps' && props.managementMode === 'identity' && props.managementEnabled)
const incoming = computed(() => transfers.value.filter(row => row.receiver_id === identity.user?.id))
const transferByApp = computed(() => new Map(transfers.value.map(row => [row.app_id, row])))
let sequence = 0
const title = computed(() => ({ apps: '应用管理', publications: '待收录与更新', trash: '回收站' })[view.value])
const description = computed(() => ({
  apps: '集中管理应用详情、版本更新和上下架。',
  publications: '核对发布预览、确认收录或更新，也可以查看尚未生成预览的上传进度。',
  trash: '删除的应用保留源码与历史版本，恢复后保持下架状态。',
})[view.value])
const appSorts = [['updated_desc', '最近更新'], ['updated_asc', '最早更新'], ['name_asc', '名称 A–Z'], ['name_desc', '名称 Z–A']]
function date(value) { return formatDateTime(value) }
function name(row) { return row.manifest?.name || row.name || row.appKey || '待核验应用' }
function key(row) { return row.manifest?.appKey || row.appKey || '' }
function authors(row) { const list = row.manifest?.maintainers || row.maintainers || []; return list.map(item => typeof item === 'string' ? item : item.name).filter(Boolean).join('、') || '资料待就绪' }
function version(row) { const value = row.version || row.tag; return value ? (/^v/.test(value) ? value : `v${value}`) : '—' }
function stateLabel(row) { return isApps.value ? ({ published: '已上架', offline: '已下架', deleted: '已删除' })[row.lifecycle?.status || 'published'] : row.stageLabel }
async function loadTransfers(current) {
  transferError.value = ''
  if (!props.ready || !showTransfers.value) { transfers.value = []; return }
  try {
    const response = await apiRequest('/api/access/transfers')
    if (current === sequence) transfers.value = response.items.filter(row => row.status === 'pending')
  } catch (e) {
    if (current !== sequence) return
    if ([401, 403].includes(e.status)) transfers.value = []
    else transferError.value = e.message || '暂时无法读取交接请求。'
  }
}
async function load() {
  if (!props.ready) return
  const current = ++sequence
  if (identityPending.value) {
    rows.value = []; total.value = 0; transfers.value = []; transferError.value = ''; error.value = ''; loading.value = false
    return
  }
  loading.value = true
  error.value = ''
  const params = new URLSearchParams({ query: query.value.trim(), page: String(page.value), pageSize: String(pageSize.value) })
  const path = isApps.value ? (props.managementEnabled ? '/api/management/apps' : '/api/apps') : '/api/management/pending'
  if (isApps.value) {
    params.set('sort', props.managementEnabled ? sort.value : 'updated')
    if (props.managementEnabled) params.set('status', view.value === 'trash' ? 'deleted' : status.value)
  } else {
    params.set('status', status.value)
    params.set('kind', kind.value)
    params.set('sort', pendingSort.value)
  }
  void loadTransfers(current)
  try {
    const response = await apiRequest(`${path}?${params}`)
    if (current !== sequence) return
    total.value = Number(response.total) || 0
    const lastPage = Math.max(1, Math.ceil(total.value / pageSize.value))
    if (page.value > lastPage) { page.value = lastPage; await load(); return }
    rows.value = response.items || []
    table.value?.setScrollTop(0)
  } catch (e) {
    if (current === sequence) {
      if ([401, 403, 404].includes(e.status)) { rows.value = []; total.value = 0 }
      error.value = e.message || '暂时无法读取记录。'
    }
  }
  finally { if (current === sequence) loading.value = false }
}
function changeView(value) { if (view.value === value) return; view.value = value; query.value = ''; status.value = 'all'; kind.value = 'all'; page.value = 1; load() }
function search() { page.value = 1; load() }
function changePage(value) { page.value = value; load() }
function updatePageSize(reload = true) {
  if (!records.value || !footer.value || (reload && error.value)) return
  const header = records.value.querySelector('.el-table__header-wrapper')
  // Reserve the horizontal scrollbar as well as the table heading and pager.
  const available = records.value.clientHeight - footer.value.offsetHeight - (header?.offsetHeight || 40) - 14
  if (available <= 0) return
  const capacity = Math.max(1, Math.min(20, Math.floor(available / 64)))
  if (capacity === pageSize.value) return
  pageSize.value = capacity
  // Keep the current page across remounts and layout settling. View, query and
  // filter changes reset it explicitly; an out-of-range page is clamped after load.
  if (reload && props.ready && !identityPending.value) load()
}
function scheduleLayout() {
  cancelAnimationFrame(layoutFrame)
  layoutFrame = requestAnimationFrame(() => updatePageSize())
}
async function changeLifecycle(row, action) {
  const texts = {
    offline: ['下架应用', '下架后广场将隐藏此应用，后台仍可查看和修改。', '确认下架'],
    online: ['上架应用', '上架后，广场访问者可以查看和使用当前已收录版本。', '确认上架'],
    delete: ['删除应用', '应用将移入回收站，并从广场隐藏；GitLab 源码与历史版本继续保留。', '移入回收站'],
    restore: ['恢复应用', '应用将恢复到管理列表，保持下架状态。核对后可手动上架。', '恢复为下架'],
  }
  const [title, message, confirmButtonText] = texts[action]
  try { await ElMessageBox.confirm(message, title, { confirmButtonText, cancelButtonText: '取消', type: action === 'delete' ? 'warning' : 'info' }) } catch { return }
  mutating.value = row.id
  error.value = ''
  try {
    await apiRequest(`/api/management/apps/${encodeURIComponent(row.id)}/lifecycle`, { method: 'POST', body: { action, expectedAppRevision: row.revision, expectedLifecycleRevision: row.lifecycle?.revision || 1 } })
    ElMessage.success({ offline: '应用已下架', online: '应用已上架', delete: '应用已移入回收站', restore: '应用已恢复，当前为下架状态' }[action])
    await load()
  } catch (e) { error.value = e.message || '操作未完成，请刷新后核对当前状态。' }
  finally { mutating.value = '' }
}
async function changePending(row, action) {
  if (mutating.value || (action === 'cancel' ? !row.capabilities.canCancel : !row.capabilities.canRetry)) return
  const upload = row.recordKind === 'upload'
  if (action === 'cancel') {
    try {
      const object = upload ? '上传占位' : '发布候选'
      await ElMessageBox.confirm(`取消“${name(row)}”的${object}？不会删除 GitLab 源码、已上架应用或历史版本。`, `取消${object}`, {
        confirmButtonText: '确认取消', cancelButtonText: '返回', type: 'warning',
      })
    } catch { return }
  }
  mutating.value = row.id
  error.value = ''
  try {
    const collection = upload ? 'uploads' : 'publications'
    const result = await apiRequest(`/api/management/${collection}/${encodeURIComponent(row.id)}/${action}`, { method: 'POST', body: {} })
    await load()
    if (action === 'cancel') ElMessage.success(upload ? '上传占位已取消' : '发布候选已取消')
    else if (result.status === 'failed') error.value = result.error?.message || '核验仍未完成，请查看记录详情。'
    else if (result.status === 'registered') {
      ElMessage.success({ update: '应用已更新', unchanged: '已是当前收录版本' }[result.change?.kind] || '应用已收录')
    } else if (result.status === 'preview_ready') ElMessage.success('核验完成，请查看预览')
    else ElMessage.info(result.status === 'cancelled' ? '发布候选已取消' : '来源核验仍在执行中')
  } catch (e) {
    if ([404, 409].includes(e.status)) await load()
    error.value = e.message || '操作未完成，请刷新后核对当前状态。'
  } finally { mutating.value = '' }
}
defineExpose({ reload: load })
function syncLegacyTransferHash() {
  if (window.location.hash !== '#transfers') return
  legacyTransferHint.value = true
  if (view.value !== 'apps') {
    view.value = 'apps'; query.value = ''; status.value = 'all'; kind.value = 'all'; page.value = 1
  }
}
function revalidateAccess() { if (props.ready && props.managementMode === 'identity' && identity.user && !mutating.value) void load() }
watch([() => props.ready, () => props.managementEnabled, () => props.managementMode, () => identity.user?.id], load)
onMounted(async () => {
  syncLegacyTransferHash()
  window.addEventListener('hashchange', syncLegacyTransferHash)
  window.addEventListener('focus', revalidateAccess)
  await nextTick()
  updatePageSize(false)
  layoutObserver = new ResizeObserver(scheduleLayout)
  layoutObserver.observe(records.value)
  layoutObserver.observe(footer.value)
  load()
})
onUnmounted(() => { ++sequence; window.removeEventListener('hashchange', syncLegacyTransferHash); window.removeEventListener('focus', revalidateAccess); layoutObserver?.disconnect(); cancelAnimationFrame(layoutFrame) })

</script>

<template>
  <main class="management-main">
    <div class="management-heading"><div><h1>{{ title }}</h1><p>{{ description }}</p></div><div class="management-heading-actions"><span v-if="managementMode === 'local'" class="local-label">本地集成版本</span><span v-else-if="managementMode === 'intranet'" class="local-label">内网管理</span><el-button v-if="managementEnabled && !identityPending" type="primary" data-testid="management-create" @click="emit('open-create')">{{ isApps ? '新增应用' : '发布应用' }}</el-button></div></div>
    <nav class="management-tabs" aria-label="后台管理视图">
      <button v-for="item in [['apps','应用管理'],['publications','待收录与更新'],['trash','回收站']]" :key="item[0]" type="button" :disabled="(!managementEnabled || identityPending) && item[0] !== 'apps'" :class="{ active: view === item[0] }" :data-testid="`management-tab-${item[0]}`" @click="changeView(item[0])">{{ item[1] }}</button>
    </nav>
    <el-alert v-if="ready && !managementEnabled" class="management-alert" title="管理写入尚未启用，当前仅可查看应用。" description="本地试用可设置 PLAZA_LOCAL_MANAGEMENT=1；受信任的内网部署可设置 PLAZA_INTRANET_MANAGEMENT=1 并使用 RFC1918 私网 IPv4 门户地址。" type="info" :closable="false" />
    <el-alert v-else-if="ready && identityPending" class="management-alert" :title="identityPendingTitle" :type="identity.switchRequired ? 'warning' : 'info'" :closable="false" show-icon data-testid="management-identity-pending" />
    <el-alert v-if="legacyTransferHint && !identityPending" class="management-alert" title="应用交接已迁入「我的应用」" description="待你处理的交接请求展示在上方；发起或取消交接请点击对应应用行的「应用交接」。" type="info" show-icon data-testid="legacy-transfer-hint" @close="legacyTransferHint = false" />
    <section v-if="showTransfers && incoming.length" class="incoming-transfers" data-testid="incoming-transfers" aria-labelledby="incoming-transfers-title">
      <h2 id="incoming-transfers-title">待你处理的交接请求</h2>
      <div v-for="row in incoming" :key="row.id" class="incoming-transfer">
        <div><strong>{{ row.name }}</strong><span>{{ row.owner_name }} → 你</span></div>
        <div class="management-actions">
          <el-button size="small" type="primary" :disabled="transferDecision?.busy || transferDecision?.uncertain" @click="emit('decide-transfer', row, 'accept')">接受负责人职责</el-button>
          <el-button size="small" :disabled="transferDecision?.busy || transferDecision?.uncertain" @click="emit('decide-transfer', row, 'decline')">拒绝</el-button>
        </div>
      </div>
    </section>
    <div v-if="showTransfers && transferDecision?.error && !transferDecision.inDialog" class="transfer-feedback">
      <el-alert :title="transferDecision.error" type="error" :closable="false" />
      <el-button v-if="transferDecision.uncertain" size="small" :loading="transferDecision.busy" @click="emit('decide-transfer', transferDecision.row, transferDecision.action)">核对并重试原操作</el-button>
    </div>
    <p v-if="showTransfers && transferError" class="management-note" role="status">{{ transferError }}</p>
    <form class="management-toolbar" @submit.prevent="search">
      <el-input v-model="query" clearable maxlength="200" :placeholder="isApps ? '搜索应用名称、标识或作者' : '搜索应用名称、标识、版本或维护者'" aria-label="搜索后台应用" data-testid="management-search-input" @clear="search" />
      <template v-if="isApps">
        <el-select v-if="view === 'apps' && managementEnabled" v-model="status" aria-label="按应用状态筛选" data-testid="management-status" @change="search"><el-option label="全部状态" value="all" /><el-option label="已上架" value="published" /><el-option label="已下架" value="offline" /></el-select>
        <el-select v-if="managementEnabled" v-model="sort" aria-label="应用排序" data-testid="management-sort" @change="search">
          <el-option v-for="[value, label] in appSorts" :key="value" :label="label" :value="value" />
        </el-select>
      </template>
      <template v-else>
        <el-select v-model="kind" aria-label="按记录类型筛选" data-testid="management-pending-kind" @change="search">
          <el-option label="全部类型" value="all" /><el-option label="待确认预览" value="publication" /><el-option label="上传占位" value="upload" />
        </el-select>
        <el-select v-model="status" aria-label="按发布状态筛选" data-testid="management-status" @change="search">
          <el-option label="全部状态" value="all" /><el-option label="等待确认" value="preview_ready" /><el-option label="来源核验中" value="checking" /><el-option label="发布未完成" value="failed" /><el-option label="预览已过期" value="expired" /><el-option label="上传阶段" value="uploading" />
        </el-select>
        <el-select v-model="pendingSort" aria-label="发布记录排序" data-testid="management-pending-sort" @change="search">
          <el-option label="最近更新" value="updated_desc" /><el-option label="最早更新" value="updated_asc" /><el-option label="最近创建" value="created_desc" />
        </el-select>
      </template>
      <el-button type="primary" native-type="submit" data-testid="management-search">查询</el-button><el-button :disabled="loading" @click="load">刷新</el-button>
      <el-button v-if="!isApps" data-testid="management-pending-create" @click="emit('open-create')">新增待收录</el-button>
    </form>
    <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon class="management-alert" />
    <section ref="records" class="management-records" :aria-busy="loading">
      <el-table ref="table" :key="view" :data="rows" :row-key="row => `${row.recordKind || 'app'}:${row.id}`" height="100%" v-loading="loading" empty-text="暂无符合条件的记录" data-testid="management-table">
        <el-table-column v-if="!isApps" label="类型" width="124"><template #default="{ row }">
          <el-tag effect="plain" :type="row.recordKind === 'upload' ? 'info' : 'primary'">{{ row.recordKind === 'upload' ? '上传占位' : '待确认预览' }}</el-tag>
        </template></el-table-column>
        <el-table-column label="应用" min-width="168"><template #default="{ row }"><div class="record-app">
          <button v-if="isApps" type="button" :title="name(row)" class="record-name" @click="emit('open-app', row.id)">{{ name(row) }}</button>
          <strong v-else-if="name(row) !== key(row)" :title="name(row)">{{ name(row) }}</strong>
          <span :title="key(row)" :class="{ 'record-key-name': !isApps && name(row) === key(row) }">{{ key(row) }}</span>
          <small v-if="showTransfers && transferByApp.has(row.id)" class="transfer-state">{{ transferByApp.get(row.id).receiver_id === identity.user?.id ? '待你接收' : '交接待确认' }}</small>
        </div></template></el-table-column>
        <el-table-column label="版本" min-width="72" show-overflow-tooltip><template #default="{ row }">{{ version(row) }}</template></el-table-column>
        <el-table-column :label="isApps ? '作者' : '维护者'" min-width="88" show-overflow-tooltip><template #default="{ row }">{{ authors(row) }}</template></el-table-column>
        <el-table-column label="状态" min-width="82"><template #default="{ row }">
          <el-tag :type="row.expired || row.status === 'failed' ? 'warning' : 'info'" effect="light">{{ stateLabel(row) }}</el-tag>
          <small v-if="row.inProgress" class="record-reason">上传处理中</small>
        </template></el-table-column>
        <el-table-column label="更新时间" min-width="136" show-overflow-tooltip><template #default="{ row }">{{ date(row.updatedAt || row.createdAt) }}</template></el-table-column>
        <el-table-column label="操作" :width="isApps ? managementMode === 'identity' ? 400 : 340 : 310"><template #default="{ row }"><div class="management-actions">
          <template v-if="isApps">
            <el-button link type="primary" :data-testid="`management-detail-${row.id}`" @click="emit('open-app', row.id)">详情</el-button>
            <el-button v-if="managementMode === 'identity'" link type="primary" :disabled="transferDecision?.busy || transferDecision?.uncertain" @click="emit('open-access', row.id)">归属与权限</el-button>
            <el-button v-if="showTransfers" link type="primary" :disabled="transferDecision?.busy || transferDecision?.uncertain" :data-testid="`management-transfer-${row.id}`" @click="emit('open-transfer', row.id)">应用交接</el-button>
            <template v-if="view !== 'trash'">
              <el-button link type="primary" :disabled="!managementEnabled || Boolean(mutating)" :data-testid="`management-edit-${row.id}`" @click="emit('open-editor', row.id)">修改</el-button>
              <el-button link type="primary" :disabled="!managementEnabled || Boolean(mutating)" :data-testid="`management-update-${row.id}`" @click="emit('open-update', row.id)">发布新版本</el-button>
              <el-button link type="primary" :disabled="!managementEnabled || Boolean(mutating)" :data-testid="`management-visibility-${row.id}`" @click="changeLifecycle(row, row.lifecycle?.status === 'offline' ? 'online' : 'offline')">{{ row.lifecycle?.status === 'offline' ? '上架' : '下架' }}</el-button>
              <el-button link type="danger" :disabled="!managementEnabled || Boolean(mutating)" :data-testid="`management-delete-${row.id}`" @click="changeLifecycle(row, 'delete')">删除</el-button>
            </template>
            <el-button v-else link type="primary" :disabled="!managementEnabled || Boolean(mutating)" :data-testid="`management-restore-${row.id}`" @click="changeLifecycle(row, 'restore')">恢复</el-button>
          </template>
          <template v-else-if="row.capabilities">
            <el-button v-if="row.capabilities.canView && row.recordKind === 'publication'" link type="primary" :data-testid="`management-preview-${row.id}`" @click="emit('open-publication', row.id)">{{ row.capabilities.canConfirm ? '查看并确认' : '查看详情' }}</el-button>
            <el-button v-if="row.capabilities.canView && row.recordKind === 'upload'" link type="primary" :data-testid="`management-progress-${row.id}`" @click="progress = row">查看进度</el-button>
            <el-button v-if="row.recordKind === 'publication'" link type="primary" :disabled="!row.capabilities.canEdit || Boolean(mutating)" @click="emit('edit-publication', row.id)">编辑资料</el-button>
            <el-button v-if="row.capabilities.canRetry" link type="primary" :disabled="Boolean(mutating)" @click="changePending(row, 'retry')">重试核验</el-button>
            <el-button link type="danger" :disabled="!row.capabilities.canCancel || Boolean(mutating)" :data-testid="`management-cancel-${row.id}`" @click="changePending(row, 'cancel')">取消</el-button>
          </template>
        </div>
          <template v-if="row.capabilities">
            <small v-if="row.capabilities.editDisabledReason" class="record-reason">{{ row.capabilities.editDisabledReason }}</small>
            <small v-if="row.capabilities.cancelDisabledReason" class="record-reason">{{ row.capabilities.cancelDisabledReason }}</small>
          </template>
        </template></el-table-column>
      </el-table>
      <footer ref="footer" class="management-footer" data-testid="management-pagination"><span>共 {{ total }} 项</span><div class="management-pager"><ListPagination :page="page" :page-size="pageSize" :total="total" @change="changePage" /></div></footer>
    </section>
    <el-dialog :model-value="Boolean(progress)" title="上传进度" width="min(520px, 92vw)" append-to-body @close="progress = null">
      <dl v-if="progress" class="upload-progress">
        <dt>应用标识</dt><dd>{{ key(progress) }}</dd>
        <dt>版本</dt><dd>{{ version(progress) }}</dd>
        <dt>当前阶段</dt><dd>{{ progress.stageLabel }}</dd>
        <dt>更新时间</dt><dd>{{ date(progress.updatedAt) }}</dd>
      </dl>
      <p>可使用原发布命令或私有回执继续上传。生成预览后，请在「待收录与更新」中核对并确认。</p>
      <template #footer><el-button @click="progress = null">关闭</el-button></template>
    </el-dialog>
  </main>
</template>

<style scoped>
.management-main { box-sizing: border-box; display: flex; flex-direction: column; width: min(1480px, 100%); height: 100%; min-height: 360px; margin: 0 auto; padding: 26px 32px 20px; color: var(--plaza-ink); }
.management-heading, .management-tabs, .management-toolbar, .management-alert, .management-note { flex-shrink: 0; }
.management-heading { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 16px; }
.management-heading h1 { margin: 0 0 6px; color: var(--plaza-ink); font-size: 27px; line-height: 36px; font-weight: 680; letter-spacing: -.025em; }
.management-heading p { margin: 0; color: var(--plaza-muted); font-size: 12.5px; line-height: 20px; }
.local-label { flex: none; padding: 4px 9px; border: 1px solid var(--plaza-line); border-radius: 999px; background: var(--plaza-surface); color: var(--plaza-muted); font-size: 11px; line-height: 18px; }
.management-heading-actions { display: flex; align-items: center; gap: 12px; }
.management-tabs { display: flex; gap: 22px; margin-bottom: 16px; border-bottom: 1px solid rgb(32 42 59 / .08); }
.management-tabs button { position: relative; padding: 7px 1px 11px; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--plaza-muted); font-size: 12.5px; font-weight: 500; cursor: pointer; line-height: 20px; }
.management-tabs button:hover { color: var(--plaza-ink); }
.management-tabs button.active { border-bottom-color: var(--plaza-brand); color: var(--plaza-ink); font-weight: 600; }
.management-toolbar { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; flex-wrap: wrap; }
.management-toolbar :deep(.el-input) { width: 300px; max-width: 100%; }
.management-toolbar :deep(.el-select) { width: 150px; }
.management-toolbar :deep(.el-button + .el-button) { margin-left: 0; }
.management-alert { margin-bottom: 14px; }
.management-records { display: flex; flex: 1; flex-direction: column; min-height: 118px; overflow: hidden; border: 1px solid rgb(32 42 59 / .07); border-radius: 14px; background: var(--plaza-surface); box-shadow: 0 1px 2px rgb(28 37 51 / .03); }
.management-records :deep(.el-table) { flex: 1; min-height: 0; background: transparent; }
.management-records :deep(.el-table__row) { height: 56px; }
.management-records :deep(.cell) { white-space: nowrap; }
.management-records :deep(.el-table th.el-table__cell) { padding: 12px 0 9px; }
.management-records :deep(.el-table td.el-table__cell) { padding: 11px 0; }
.record-app > * { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.record-app { display: grid; gap: 2px; line-height: 20px; }
.record-app strong, .record-name { color: var(--plaza-ink); font-size: 12.5px; font-weight: 600; line-height: 20px; }
.record-name { width: fit-content; padding: 0; border: 0; background: transparent; line-height: 20px; text-align: left; cursor: pointer; }
.record-name:hover { color: var(--plaza-brand); }
.record-app span { color: var(--plaza-muted); font-size: 11px; line-height: 16px; }
.record-app .record-key-name { color: var(--plaza-ink); font-size: 12.5px; font-weight: 600; }
.transfer-state { color: var(--plaza-brand); }
.record-reason { display: block; color: var(--plaza-muted); font-size: 11px; line-height: 16px; white-space: normal; }
.incoming-transfers { flex: 0 0 auto; max-height: 175px; overflow: auto; display: grid; gap: 8px; margin-bottom: 14px; padding: 12px 14px; border: 1px solid var(--plaza-line); border-radius: var(--plaza-control-radius, 9px); background: var(--plaza-surface); }
.incoming-transfers h2 { margin: 0; font-size: 13px; }
.incoming-transfer { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; justify-content: space-between; font-size: 12px; }
.incoming-transfer span { margin-left: 12px; color: var(--plaza-muted); }
.transfer-feedback { display: grid; flex-shrink: 0; gap: 8px; justify-items: start; margin-bottom: 14px; }
.upload-progress { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 8px 16px; }
.upload-progress dt { color: var(--plaza-muted); }
.upload-progress dd { margin: 0; overflow-wrap: anywhere; }
.management-actions { display: flex; gap: 4px 8px; align-items: center; flex-wrap: wrap; }
.management-actions :deep(.el-button + .el-button) { margin-left: 0; }
.management-actions :deep(.el-button) { font-size: 12px; padding: 0 2px; }
.management-footer { position: relative; display: flex; flex-shrink: 0; align-items: center; justify-content: center; gap: 12px; min-height: 48px; padding: 0 16px; border-top: 1px solid rgb(32 42 59 / .06); color: var(--plaza-muted); font-size: 11.5px; line-height: 18px; }
.management-pager { display: flex; min-height: 30px; align-items: center; justify-content: center; }
.management-footer > span { position: absolute; left: 16px; }
.management-note { color: var(--plaza-muted); font-size: 11.5px; line-height: 1.6; margin-top: 10px; }
@media (max-width: 650px) { .management-footer { flex-direction: column; gap: 8px; padding: 10px 16px; } .management-footer > span { position: static; align-self: flex-start; } .management-main { padding: 20px 14px; } .management-heading { flex-wrap: wrap; align-items: flex-start; } .management-heading-actions { margin-left: auto; } .management-heading h1 { font-size: 24px; line-height: 32px; } .management-toolbar { flex-wrap: wrap; } .management-toolbar :deep(.el-input) { flex: 1 1 100%; width: 100%; } .management-tabs { gap: 18px; } .local-label { font-size: 11px; padding: 4px 6px; line-height: 18px; } }
</style>
