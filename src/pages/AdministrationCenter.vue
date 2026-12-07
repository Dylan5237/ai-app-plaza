<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import { ElMessageBox } from 'element-plus'
import ListPagination from '../components/ListPagination.vue'
import { apiRequest } from '../lib/api.js'
import { identity } from '../lib/identity.js'
import { publicPath } from '../lib/public-path.js'

const props = defineProps({ mode: { type: String, default: 'governance' } })
const rows = ref([]), choices = ref([]), loading = ref(false), busy = ref(false), error = ref(''), notice = ref('')
const selected = ref(null), ownerId = ref(''), role = ref('member'), uncertain = ref(false), conflict = ref(false), conflictRefreshing = ref(false)
const query = ref(''), ownershipFilter = ref('all'), statusFilter = ref('all'), roleFilter = ref('all'), page = ref(1)
const pageSize = 10
let pending = null, generation = 0

const title = computed(() => ({ governance: '应用负责人', administrators: '管理员配置', transfers: '应用交接' })[props.mode] || '应用负责人')
const subtitle = computed(() => {
  if (props.mode === 'governance') return '为存量或未归属应用指定负责人；原公开范围、上架状态与稳定应用 ID 保持不变，不按显示姓名自动认领。'
  if (props.mode === 'administrators') return '平台管理与应用维护分别授权。普通管理员可查看看板和治理清单，超级管理员还可配置管理员与名册。'
  return '接受前负责人不变；应用交接已迁入「我的应用」，可在此处理或跳转单应用管理操作。'
})
const label = user => `${user.name}${user.account ? `（${user.account}）` : ''}`
const versionText = version => version ? `v${String(version).replace(/^v/i, '')}` : '—'
const statusLabel = status => ({ published: '已上架', offline: '已下架', deleted: '已删除' })[status] || '已上架'
const statusTagType = status => ({ published: 'success', offline: 'warning', deleted: 'info' })[status] || 'info'
const roleLabel = value => ({ super_administrator: '超级管理员', administrator: '管理员', member: '普通成员' })[value] || '普通成员'
const roleTagType = value => ({ super_administrator: 'primary', administrator: 'success', member: 'info' })[value] || 'info'
const roleScope = value => ({
  super_administrator: '运营看板、应用治理、管理员配置与名册管理',
  administrator: '运营看板与应用治理清单',
  member: '应用发现与个人应用维护',
})[value] || '应用发现与个人应用维护'

const unassignedCount = computed(() => rows.value.filter(row => !row.owner_id).length)
const assignedCount = computed(() => rows.value.filter(row => Boolean(row.owner_id)).length)
const superAdminCount = computed(() => rows.value.filter(row => row.role === 'super_administrator').length)
const adminCount = computed(() => rows.value.filter(row => row.role === 'administrator').length)

const filteredRows = computed(() => {
  if (props.mode === 'transfers') return rows.value
  const keyword = query.value.trim().toLowerCase()
  if (props.mode === 'governance') {
    return rows.value.filter(row => {
      if (ownershipFilter.value === 'unassigned' && row.owner_id) return false
      if (ownershipFilter.value === 'assigned' && !row.owner_id) return false
      const currentStatus = row.status || 'published'
      if (statusFilter.value !== 'all' && currentStatus !== statusFilter.value) return false
      if (!keyword) return true
      return [row.name, row.version, versionText(row.version), row.owner_name].some(part => String(part || '').toLowerCase().includes(keyword))
    })
  }
  return rows.value.filter(row => {
    if (roleFilter.value !== 'all' && row.role !== roleFilter.value) return false
    if (!keyword) return true
    return [row.name, row.account].some(part => String(part || '').toLowerCase().includes(keyword))
  })
})

const hasActiveFilters = computed(() => {
  if (props.mode === 'transfers') return false
  if (query.value.trim()) return true
  return props.mode === 'governance'
    ? ownershipFilter.value !== 'all' || statusFilter.value !== 'all'
    : roleFilter.value !== 'all'
})

const pagedRows = computed(() => (
  props.mode === 'transfers'
    ? rows.value
    : filteredRows.value.slice((page.value - 1) * pageSize, page.value * pageSize)
))

function resetFilters() {
  query.value = ''
  ownershipFilter.value = 'all'
  statusFilter.value = 'all'
  roleFilter.value = 'all'
  page.value = 1
}

function toggleOwnershipFilter(value) {
  ownershipFilter.value = ownershipFilter.value === value ? 'all' : value
}

function toggleRoleFilter(value) {
  roleFilter.value = roleFilter.value === value ? 'all' : value
}

watch([query, ownershipFilter, statusFilter, roleFilter], () => { page.value = 1 })
watch(() => filteredRows.value.length, total => {
  const maxPage = Math.max(1, Math.ceil(total / pageSize))
  if (page.value > maxPage) page.value = maxPage
})
watch(() => props.mode, resetFilters)

async function load() {
  const version = ++generation
  loading.value = true
  if (!uncertain.value) error.value = ''
  try {
    const path = props.mode === 'governance' ? 'governance' : props.mode === 'administrators' ? 'administrators' : 'transfers'
    const data = await apiRequest(`/api/access/${path}`)
    if (version === generation) {
      rows.value = data.items
      if (!uncertain.value) error.value = ''
    }
  } catch (err) {
    if (version === generation) {
      if ([401, 403].includes(err.status)) rows.value = []
      error.value = err.message || '读取失败，请稍后重试。'
    }
  } finally { if (version === generation) loading.value = false }
}
async function edit(row) {
  if (busy.value) return
  if (pending || uncertain.value) {
    try {
      await ElMessageBox.confirm('有待完成的操作，丢弃还是继续？丢弃后将失去原请求的核对与重试入口。', '待完成操作', {
        confirmButtonText: '丢弃并编辑', cancelButtonText: '继续原操作', type: 'warning',
      })
    } catch { return }
  }
  error.value = ''; notice.value = ''; pending = null; uncertain.value = false; conflict.value = false; ownerId.value = ''; role.value = row.role || 'member'
  if (props.mode === 'governance') {
    try { choices.value = (await apiRequest('/api/access/candidates')).users } catch (err) { error.value = err.message; return }
  }
  selected.value = row
}
async function write(path, method, body, message) {
  if (busy.value) return
  if (!pending) pending = { path, method, body: { ...body, requestId: crypto.randomUUID(), confirmed: true }, message }
  const request = pending
  busy.value = true; error.value = ''; notice.value = ''
  try {
    await apiRequest(request.path, { method: request.method, body: request.body })
    pending = null; uncertain.value = false; selected.value = null; notice.value = request.message
    await load()
  } catch (err) {
    uncertain.value = !err.status || err.status >= 500
    if (err.status === 409 && selected.value) { pending = null; conflict.value = true; error.value = '记录已变化，填写内容已保留。请刷新当前记录后再确认。' }
    else { error.value = uncertain.value ? '操作结果尚未确认。请重试同一请求，或先读取原操作结果。' : err.message; if (!uncertain.value) { pending = null; if (err.status === 409) await load() } }
  } finally { busy.value = false }
}
async function refreshConflict() {
  if (!conflict.value || !selected.value || busy.value || conflictRefreshing.value) return
  conflictRefreshing.value = true
  const id = selected.value.id
  const path = props.mode === 'governance' ? 'governance' : 'administrators'
  try {
    const data = await apiRequest(`/api/access/${path}`)
    if (selected.value?.id !== id) return
    const latest = data.items.find(item => item.id === id)
    if (!latest) { error.value = '当前记录已不存在，未提交这次修改。'; return }
    selected.value = latest
    conflict.value = false
    error.value = ''
    notice.value = '记录已刷新。填写内容已保留，请核对后重新确认。'
  } catch (err) { error.value = `刷新记录失败，填写内容仍已保留：${err.message}` }
  finally { conflictRefreshing.value = false }
}
function save() {
  if (conflict.value || conflictRefreshing.value) return
  if (uncertain.value && pending) { write(); return }
  if (!selected.value) return
  if (props.mode === 'governance') {
    if (!ownerId.value) return
    write(`/api/access/apps/${selected.value.id}/adopt`, 'POST', { ownerId: ownerId.value, expectedAppRevision: selected.value.revision }, '负责人已指定，原公开范围保持不变。')
  } else write('/api/access/administrators', 'PUT', { userId: selected.value.id, role: role.value, revision: selected.value.revision }, '管理员配置已保存并回读。')
}
async function transfer(row, action) {
  if (busy.value || uncertain.value) return
  if (action === 'accept' || action === 'cancel') {
    const accepting = action === 'accept'
    const impact = accepting
      ? '接受后保留当前版本与分享范围；原负责人不自动保留维护权。接受后不能单方面撤销，需要现负责人重新发起交接。'
      : '取消后负责人和现有版本、分享范围保持不变。需要交接时可由负责人重新发起。'
    try {
      await ElMessageBox.confirm(`应用：${row.name}。${row.owner_name} → ${row.receiver_name}。${impact}`, accepting ? '接受负责人职责' : '取消负责人交接', {
        confirmButtonText: accepting ? '确认接受职责' : '确认取消交接', cancelButtonText: '返回', type: 'warning',
      })
    } catch { return }
  }
  write(`/api/access/transfers/${row.id}`, 'POST', { action }, action === 'accept' ? '已接受负责人职责。' : action === 'decline' ? '已拒绝本次交接。' : '交接请求已取消。')
}
onMounted(load)
</script>

<template>
  <main class="administration-center" :aria-labelledby="`center-title-${mode}`">
    <header class="page-head">
      <div>
        <div class="eyebrow">{{ mode === 'transfers' ? '我的' : '管理中心' }} <span>·</span> {{ title }}</div>
        <h1 :id="`center-title-${mode}`">{{ title }}</h1>
        <p>{{ subtitle }}</p>
      </div>
      <div class="page-head-actions">
        <el-button :disabled="loading || busy" @click="load">刷新</el-button>
      </div>
    </header>

    <p v-if="mode === 'transfers'" class="center-note">应用交接已迁入「我的应用」的单个应用管理操作中。 <a :href="publicPath('/admin')">回到我的应用</a></p>

    <div v-if="uncertain && !selected" class="state warn" role="alert">
      <span>{{ error || '操作结果尚未确认。请重试同一请求，或先读取原操作结果。' }}</span>
      <el-button type="primary" size="small" :loading="busy" @click="write()">核对并重试原操作</el-button>
    </div>
    <div v-else-if="error && !selected" class="state error" role="alert">
      <span>{{ error }}</span>
      <el-button size="small" :disabled="loading || busy" @click="load">重试</el-button>
    </div>
    <div v-if="notice && !selected && !uncertain" class="state ok" role="status"><span>{{ notice }}</span></div>

    <section v-if="mode === 'governance'" class="summary-strip" data-testid="governance-summary" aria-label="应用归属概览">
      <button type="button" class="kpi-card" :class="{ active: ownershipFilter === 'all' }" :aria-pressed="ownershipFilter === 'all'" @click="ownershipFilter = 'all'">
        <span class="kpi-label">全部纳管应用</span>
        <strong class="kpi-value">{{ rows.length }}</strong>
        <span class="kpi-note">当前受治理清单总量</span>
      </button>
      <button type="button" class="kpi-card" :class="{ active: ownershipFilter === 'unassigned', warn: unassignedCount > 0 }" :aria-pressed="ownershipFilter === 'unassigned'" @click="toggleOwnershipFilter('unassigned')">
        <span class="kpi-label">待指定负责人</span>
        <strong class="kpi-value">{{ unassignedCount }}</strong>
        <span class="kpi-note">尚无归属记录，需人工指定</span>
      </button>
      <button type="button" class="kpi-card" :class="{ active: ownershipFilter === 'assigned' }" :aria-pressed="ownershipFilter === 'assigned'" @click="toggleOwnershipFilter('assigned')">
        <span class="kpi-label">已指定负责人</span>
        <strong class="kpi-value">{{ assignedCount }}</strong>
        <span class="kpi-note">后续变更加由负责人发起交接</span>
      </button>
    </section>

    <section v-else-if="mode === 'administrators'" class="summary-strip" data-testid="administrators-summary" aria-label="平台角色概览">
      <button type="button" class="kpi-card" :class="{ active: roleFilter === 'all' }" :aria-pressed="roleFilter === 'all'" @click="roleFilter = 'all'">
        <span class="kpi-label">平台成员总数</span>
        <strong class="kpi-value">{{ rows.length }}</strong>
        <span class="kpi-note">已核验登记成员</span>
      </button>
      <button type="button" class="kpi-card" :class="{ active: roleFilter === 'super_administrator' }" :aria-pressed="roleFilter === 'super_administrator'" @click="toggleRoleFilter('super_administrator')">
        <span class="kpi-label">超级管理员</span>
        <strong class="kpi-value">{{ superAdminCount }}</strong>
        <span class="kpi-note">可配置管理员与名册</span>
      </button>
      <button type="button" class="kpi-card" :class="{ active: roleFilter === 'administrator' }" :aria-pressed="roleFilter === 'administrator'" @click="toggleRoleFilter('administrator')">
        <span class="kpi-label">管理员</span>
        <strong class="kpi-value">{{ adminCount }}</strong>
        <span class="kpi-note">可看运营看板与治理清单</span>
      </button>
    </section>

    <div v-if="mode !== 'transfers'" class="center-toolbar" role="search" :aria-label="mode === 'governance' ? '筛选应用治理清单' : '筛选平台成员'">
      <el-input
        v-model="query"
        clearable
        maxlength="200"
        :placeholder="mode === 'governance' ? '搜索应用名称、版本号或负责人' : '搜索成员姓名或登录账号'"
        :aria-label="mode === 'governance' ? '搜索治理应用' : '搜索平台成员'"
        data-testid="center-search-input"
      />
      <template v-if="mode === 'governance'">
        <el-select v-model="ownershipFilter" :teleported="false" aria-label="按归属状态筛选" data-testid="governance-ownership-filter">
          <el-option label="全部归属" value="all" />
          <el-option label="待指定负责人" value="unassigned" />
          <el-option label="已归属" value="assigned" />
        </el-select>
        <el-select v-model="statusFilter" :teleported="false" aria-label="按上架状态筛选" data-testid="governance-status-filter">
          <el-option label="全部状态" value="all" />
          <el-option label="已上架" value="published" />
          <el-option label="已下架" value="offline" />
          <el-option label="已删除" value="deleted" />
        </el-select>
      </template>
      <template v-else>
        <el-select v-model="roleFilter" :teleported="false" aria-label="按平台角色筛选" data-testid="administrators-role-filter">
          <el-option label="全部角色" value="all" />
          <el-option label="超级管理员" value="super_administrator" />
          <el-option label="管理员" value="administrator" />
          <el-option label="普通成员" value="member" />
        </el-select>
      </template>
      <el-button v-if="hasActiveFilters" data-testid="center-reset-filters" @click="resetFilters">重置筛选</el-button>
    </div>

    <div class="center-table" v-loading="loading">
      <el-table :data="pagedRows" row-key="id" :empty-text="hasActiveFilters ? '暂无符合筛选条件的记录' : '暂无记录'">
        <template v-if="mode === 'governance'">
          <el-table-column label="应用" min-width="210">
            <template #default="{ row }"><strong class="cell-main">{{ row.name }}</strong></template>
          </el-table-column>
          <el-table-column label="版本" width="108">
            <template #default="{ row }"><span class="cell-mono">{{ versionText(row.version) }}</span></template>
          </el-table-column>
          <el-table-column label="上架状态" width="106">
            <template #default="{ row }"><el-tag :type="statusTagType(row.status)" effect="light">{{ statusLabel(row.status) }}</el-tag></template>
          </el-table-column>
          <el-table-column label="负责人" min-width="140">
            <template #default="{ row }">
              <span v-if="row.owner_id">{{ row.owner_name || '已核验用户' }}</span>
              <el-tag v-else type="warning" effect="light">未指定</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="操作" min-width="190">
            <template #default="{ row }">
              <el-button v-if="!row.owner_id" link type="primary" :disabled="busy" @click="edit(row)">指定负责人</el-button>
              <div v-else class="assigned-cell"><span class="assigned-label">已归属</span><small class="cell-sub">由负责人发起交接</small></div>
            </template>
          </el-table-column>
        </template>

        <template v-else-if="mode === 'administrators'">
          <el-table-column label="成员" min-width="230">
            <template #default="{ row }">
              <div class="member-cell"><strong class="cell-main">{{ row.name }}</strong><span v-if="row.account" class="cell-account">（{{ row.account }}）</span></div>
            </template>
          </el-table-column>
          <el-table-column label="平台角色" width="136">
            <template #default="{ row }"><el-tag :type="roleTagType(row.role)" effect="light">{{ roleLabel(row.role) }}</el-tag></template>
          </el-table-column>
          <el-table-column label="权限范围" min-width="240">
            <template #default="{ row }"><span class="cell-desc">{{ roleScope(row.role) }}</span></template>
          </el-table-column>
          <el-table-column label="操作" width="116">
            <template #default="{ row }"><el-button link type="primary" :disabled="busy" @click="edit(row)">调整角色</el-button></template>
          </el-table-column>
        </template>

        <template v-else>
          <el-table-column label="应用" min-width="200"><template #default="{ row }">{{ row.name }}</template></el-table-column>
          <el-table-column label="交接关系" min-width="200"><template #default="{ row }">{{ row.owner_name }} → {{ row.receiver_name }}</template></el-table-column>
          <el-table-column label="操作" min-width="170"><template #default="{ row }">
            <el-button v-if="row.receiver_id === identity.user?.id" link type="primary" :disabled="busy || uncertain" @click="transfer(row,'accept')">接受负责人职责</el-button>
            <el-button v-if="row.receiver_id === identity.user?.id" link :disabled="busy || uncertain" @click="transfer(row,'decline')">拒绝</el-button>
            <el-button v-if="row.owner_id === identity.user?.id" link :disabled="busy || uncertain" @click="transfer(row,'cancel')">取消交接</el-button>
          </template></el-table-column>
        </template>
      </el-table>
      <footer v-if="mode !== 'transfers'" class="center-footer" data-testid="center-pagination">
        <span>{{ hasActiveFilters ? `显示 ${filteredRows.length} / 共 ${rows.length} 项` : `共 ${rows.length} 项` }}</span>
        <ListPagination :page="page" :page-size="pageSize" :total="filteredRows.length" @change="page = $event" />
      </footer>
    </div>

    <p v-if="mode === 'transfers'" class="center-note">接受后保留原版本和分享。原负责人不自动保留维护权；若权限已变化，需要负责人重新发起交接。</p>

    <el-dialog :model-value="Boolean(selected)" :title="mode === 'governance' ? '指定应用负责人' : '调整平台角色'" width="min(560px, 92vw)" :close-on-click-modal="false" :show-close="!busy && !conflictRefreshing" :close-on-press-escape="!busy && !conflictRefreshing" @close="selected = null">
      <el-form v-if="selected" class="dialog-form" label-position="top" :disabled="busy || uncertain" @submit.prevent="save">
        <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon class="dialog-alert" />
        <p v-if="notice" role="status">{{ notice }}</p>
        <div class="dialog-subject">
          <template v-if="mode === 'governance'">
            <strong>{{ selected.name }}</strong>
            <div class="subject-meta">
              <span class="cell-mono">{{ versionText(selected.version) }}</span>
              <el-tag size="small" :type="statusTagType(selected.status)" effect="light">{{ statusLabel(selected.status) }}</el-tag>
            </div>
          </template>
          <template v-else>
            <strong>{{ label(selected) }}</strong>
            <el-tag size="small" :type="roleTagType(selected.role)" effect="light">{{ roleLabel(selected.role) }}</el-tag>
          </template>
        </div>
        <el-form-item v-if="mode === 'governance'" label="应用负责人"><el-select v-model="ownerId" filterable aria-label="应用负责人"><el-option v-for="person in choices" :key="person.id" :value="person.id" :label="label(person)" /></el-select></el-form-item>
        <el-form-item v-else label="平台角色"><el-select v-model="role" aria-label="平台角色"><el-option label="普通成员" value="member" /><el-option label="管理员" value="administrator" /><el-option label="超级管理员" value="super_administrator" /></el-select></el-form-item>
        <p class="impact-box">{{ mode === 'governance' ? '只指定负责人，原公开范围与稳定应用 ID 保持不变。旧发布凭据需要另行交接，不自动转移。' : '变更将影响平台管理与看板访问，不自动认领或读取私有应用。最后一位超级管理员须先安排替代。' }}</p>
      </el-form>
      <template #footer><el-button :disabled="busy || conflictRefreshing" @click="selected = null">取消</el-button><el-button v-if="conflict" :loading="conflictRefreshing" :disabled="busy || conflictRefreshing" @click="refreshConflict">刷新记录并保留填写</el-button><el-button type="primary" :loading="busy" :disabled="conflict || conflictRefreshing || (!uncertain && (mode === 'governance' ? !ownerId : role === selected?.role))" @click="save">{{ uncertain ? '核对并重试原操作' : mode === 'governance' ? '确认指定负责人' : '确认更改角色' }}</el-button></template>
    </el-dialog>
  </main>
</template>

<style scoped>
.administration-center { box-sizing: border-box; flex: 1; min-width: 0; max-width: 100%; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 14px; padding: 26px 32px 32px; color: var(--plaza-ink); background: var(--plaza-canvas); }
.administration-center > * { flex-shrink: 0; }
.page-head { display: flex; gap: 16px; justify-content: space-between; align-items: flex-start; }
.eyebrow { margin: 0 0 6px; color: var(--plaza-muted); font-size: 12px; letter-spacing: .06em; }
.eyebrow span { color: var(--plaza-line); }
.page-head h1 { margin: 0; color: var(--plaza-ink); font-size: 27px; line-height: 36px; font-weight: 680; letter-spacing: -.025em; }
.page-head p { margin: 6px 0 0; color: var(--plaza-muted); font-size: 12.5px; line-height: 20px; }
.page-head-actions { display: flex; flex: none; gap: 8px; }
.center-note { margin: 0; color: var(--plaza-muted); font-size: 12px; line-height: 1.7; }
.state { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 14px; border-radius: 10px; font-size: 13px; border: 1px solid var(--plaza-line); background: var(--plaza-surface); }
.state.ok { border-color: #cfe3cf; background: #f1f8f1; color: #267154; }
.state.warn { border-color: #ebd6b2; background: #fdf8ef; color: #925a16; }
.state.error { border-color: #f3c6c6; background: #fdf1f1; color: #b83f4b; }
.summary-strip { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.kpi-card { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; padding: 14px 16px; border: 1px solid rgb(32 42 59 / .07); border-radius: 14px; background: var(--plaza-surface); box-shadow: 0 1px 2px rgb(28 37 51 / .03); text-align: left; cursor: pointer; transition: border-color .16s ease, box-shadow .16s ease; }
.kpi-card:hover { border-color: rgb(62 88 206 / .32); }
.kpi-card.active { border-color: var(--plaza-brand); background: linear-gradient(180deg, #fff 0%, #f5f7fe 100%); box-shadow: 0 0 0 1px rgb(62 88 206 / .15); }
.kpi-card.warn .kpi-value { color: #925a16; }
.kpi-label { color: var(--plaza-muted); font-size: 12px; line-height: 18px; }
.kpi-value { color: var(--plaza-ink); font-size: 24px; line-height: 30px; font-weight: 700; font-variant-numeric: tabular-nums; }
.kpi-note { color: var(--plaza-muted); font-size: 11.5px; line-height: 17px; }
.center-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.center-toolbar :deep(.el-input) { width: 300px; max-width: 100%; }
.center-toolbar :deep(.el-select) { width: 156px; }
.center-table { box-sizing: border-box; flex: none; min-width: 0; max-width: 100%; border: 1px solid rgb(32 42 59 / .07); border-radius: 14px; overflow: hidden; background: var(--plaza-surface); box-shadow: 0 1px 2px rgb(28 37 51 / .03); }
.center-table :deep(.el-table) { width: 100%; background: transparent; }
.center-table :deep(.el-table__body-wrapper), .center-table :deep(.el-table__inner-wrapper) { overflow-x: auto; }
.center-footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; min-height: 48px; padding: 8px 16px; border-top: 1px solid rgb(32 42 59 / .06); color: var(--plaza-muted); font-size: 12px; }
.cell-main { color: var(--plaza-ink); font-weight: 600; }
.cell-mono { font-family: Consolas, monospace; font-size: 12px; color: var(--plaza-muted); }
.cell-account { color: var(--plaza-muted); font-size: 12.5px; }
.cell-desc { color: var(--plaza-muted); font-size: 12.5px; }
.assigned-cell { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.assigned-label { color: var(--plaza-ink); font-size: 12.5px; font-weight: 500; }
.cell-sub { color: var(--plaza-muted); font-size: 11.5px; }
.dialog-alert { margin-bottom: 12px; }
.dialog-subject { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; padding: 12px 14px; border: 1px solid rgb(32 42 59 / .07); border-radius: 10px; background: var(--plaza-canvas); }
.subject-meta { display: flex; align-items: center; gap: 8px; }
.impact-box { margin: 4px 0 0; padding: 12px 14px; border-radius: var(--plaza-control-radius, 9px); background: var(--plaza-canvas); color: var(--plaza-muted); font-size: 12px; line-height: 1.7; }
.dialog-form :deep(.el-select) { width: 100%; }
@media (max-width: 760px) {
  .summary-strip { grid-template-columns: 1fr; }
  .center-toolbar :deep(.el-input), .center-toolbar :deep(.el-select) { width: 100%; }
}
@media (max-width: 650px) {
  .administration-center { padding: 20px 16px; }
  .page-head { flex-wrap: wrap; gap: 10px; }
}
</style>
