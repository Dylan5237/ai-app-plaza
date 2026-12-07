<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import { apiRequest } from '../lib/api.js'
import { uuid } from '../lib/analytics.js'
const emit = defineEmits(['close'])
const groups = ref([]), users = ref([]), error = ref(''), loading = ref(false), saving = ref(false), editing = ref(false)
const form = reactive({ id: '', requestId: '', revision: undefined, name: '', enabled: true, members: [] })
const previousMembers = computed(() => groups.value.find(group => group.id === form.id)?.members || [])
const added = computed(() => form.members.filter(id => !previousMembers.value.includes(id)))
const removed = computed(() => previousMembers.value.filter(id => !form.members.includes(id)))
const changed = computed(() => {
  const group = groups.value.find(item => item.id === form.id)
  return !group || group.name !== form.name.trim() || group.enabled !== form.enabled || added.value.length || removed.value.length
})
async function load() {
  loading.value = true; error.value = ''
  try {
    const [groupResult, userResult] = await Promise.all([apiRequest('/api/identity/groups'), apiRequest('/api/identity/users')])
    groups.value = groupResult.items; users.value = userResult.items
  } catch (e) { error.value = e.message }
  finally { loading.value = false }
}
function edit(group) {
  Object.assign(form, group ? { id: group.id, revision: group.revision, name: group.name, enabled: group.enabled, members: [...group.members] } :
    { id: '', requestId: uuid(), revision: undefined, name: '', enabled: true, members: [] })
  error.value = ''; editing.value = true
}
function userName(id) {
  const user = users.value.find(user => user.id === id)
  return user ? `${user.name}（${user.account || user.subject}）` : '未能读取成员'
}
async function save() {
  if (saving.value) return
  saving.value = true; error.value = ''
  try {
    await apiRequest(`/api/identity/groups${form.id ? `/${form.id}` : ''}`, { method: form.id ? 'PUT' : 'POST',
      body: { name: form.name.trim(), enabled: form.enabled, members: form.members, confirmed: true, ...(form.id ? { revision: form.revision } : { requestId: form.requestId }) } })
    editing.value = false
    await load()
  } catch (e) { error.value = e.code === 'REVISION_CONFLICT' ? '小组已被其他人修改。请取消后刷新，重新核对。' : e.status ? e.message : '保存结果尚未确认。重试会沿用本次内容，也可取消后刷新核对。' }
  finally { saving.value = false }
}
onMounted(load)
</script>

<template>
  <main class="identity-groups" aria-labelledby="groups-title">
    <header class="page-head">
      <div>
        <div class="eyebrow">管理中心 <span>·</span> 成员与小组</div>
        <h1 id="groups-title">成员与小组</h1>
        <p>小组由广场维护，用于限定分享可见范围；加入小组不代表拥有应用管理、维护或审核权限。</p>
      </div>
      <div class="page-head-actions">
        <el-button native-type="button" type="primary" @click="edit()">新建小组</el-button>
        <el-button native-type="button" :disabled="loading" @click="load">刷新</el-button>
        <el-button native-type="button" @click="emit('close')">返回应用广场</el-button>
      </div>
    </header>
    <p class="context-note">成员来自已通过天宫核验并登录广场的用户；新成员需先登录一次。</p>
    <div v-if="error && !editing" class="state error" role="alert">
      <span>{{ error }}</span>
      <el-button native-type="button" size="small" :disabled="loading" @click="load">重试</el-button>
    </div>
    <div v-if="loading" class="state" role="status">正在读取成员与小组…</div>
    <section v-else class="center-table" v-loading="loading">
      <el-table :data="groups" row-key="id" empty-text="暂无小组。" aria-label="广场小组">
        <el-table-column label="小组" prop="name" min-width="200">
          <template #default="{ row }"><strong class="cell-main">{{ row.name }}</strong></template>
        </el-table-column>
        <el-table-column label="状态" width="110">
          <template #default="{ row }"><el-tag :type="row.enabled ? 'success' : 'info'" effect="light">{{ row.enabled ? '启用' : '停用' }}</el-tag></template>
        </el-table-column>
        <el-table-column label="成员" width="120">
          <template #default="{ row }"><span class="cell-count">{{ row.members.length }} 人</span></template>
        </el-table-column>
        <el-table-column label="操作" width="110">
          <template #default="{ row }"><el-button native-type="button" link type="primary" :aria-label="`编辑 ${row.name}`" @click="edit(row)">编辑</el-button></template>
        </el-table-column>
      </el-table>
      <footer class="center-footer" data-testid="groups-footer">
        <span>共 {{ groups.length }} 个小组 · 已登记成员 {{ users.length }} 人</span>
      </footer>
    </section>
    <el-dialog v-model="editing" :title="form.id ? '编辑小组' : '新建小组'" width="min(600px, 92vw)" :close-on-click-modal="false" :before-close="done => { if (!saving) done() }">
        <label class="field-label" for="group-name">小组名称</label><el-input id="group-name" v-model="form.name" maxlength="80" :disabled="saving" />
        <label class="field-label" for="group-members">成员</label>
        <el-select id="group-members" v-model="form.members" multiple filterable placeholder="选择已登记成员" style="width: 100%" :disabled="saving">
          <el-option v-for="user in users" :key="user.id" :label="userName(user.id)" :value="user.id" />
        </el-select>
        <label class="field-label"><input v-model="form.enabled" type="checkbox" :disabled="saving" /> 启用此小组</label>
      <div class="group-confirm" aria-label="本次变更的影响">
        <p>保存后成员：{{ form.members.length ? form.members.map(userName).join('、') : '无' }}</p>
        <p v-if="added.length">新增成员：{{ added.map(userName).join('、') }}</p>
        <p v-if="removed.length">移出成员：{{ removed.map(userName).join('、') }}</p>
        <p>移出成员或停用小组后，该小组不再提供相应的分享访问资格；独立授权不随之撤销。此操作不改变应用归属。</p>
      </div>
      <div v-if="error" class="state error dialog-error" role="alert"><span>{{ error }}</span></div>
      <template #footer>
        <el-button native-type="button" :disabled="saving" @click="editing = false">取消</el-button>
        <el-button native-type="button" type="primary" :disabled="saving || !form.name.trim() || !changed" @click="save">{{ saving ? '正在保存…' : '确认保存小组' }}</el-button>
      </template>
    </el-dialog>
  </main>
</template>

<style scoped>
.identity-groups { box-sizing: border-box; flex: 1; min-width: 0; max-width: 100%; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 14px; padding: 26px 32px 32px; background: var(--plaza-canvas); color: var(--plaza-ink); }
.identity-groups > * { flex-shrink: 0; }
.page-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
.eyebrow { margin: 0 0 6px; color: var(--plaza-muted); font-size: 12px; letter-spacing: .06em; }
.eyebrow span { color: var(--plaza-line); }
h1 { margin: 0; color: var(--plaza-ink); font-size: 27px; font-weight: 680; line-height: 36px; letter-spacing: -.025em; }
.page-head p { margin: 6px 0 0; color: var(--plaza-muted); font-size: 12.5px; line-height: 20px; }
.page-head-actions { display: flex; flex: none; flex-wrap: wrap; gap: 8px; }
.context-note { margin: 0; color: var(--plaza-muted); font-size: 12px; line-height: 1.7; }
.state { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 14px; border: 1px solid var(--plaza-line); border-radius: 10px; background: var(--plaza-surface); font-size: 13px; color: var(--plaza-text); }
.state.error { border-color: #f3c6c6; background: #fdf1f1; color: var(--plaza-danger); }
.center-table { box-sizing: border-box; flex: none; min-width: 0; max-width: 100%; border: 1px solid rgb(32 42 59 / .07); border-radius: 14px; overflow: hidden; background: var(--plaza-surface); box-shadow: 0 1px 2px rgb(28 37 51 / .03); }
.identity-groups :deep(.el-table) { width: 100%; background: transparent; }
.identity-groups :deep(.el-table__body-wrapper), .identity-groups :deep(.el-table__inner-wrapper) { overflow-x: auto; }
.center-footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; min-height: 44px; padding: 8px 16px; border-top: 1px solid rgb(32 42 59 / .06); color: var(--plaza-muted); font-size: 12px; }
.cell-main { color: var(--plaza-ink); font-weight: 600; }
.cell-count { color: var(--plaza-muted); font-size: 12.5px; font-variant-numeric: tabular-nums; }
.field-label { display: block; margin: 18px 0 8px; }
.group-confirm { margin-top: 18px; padding: 12px 14px; background: var(--plaza-canvas); border-radius: var(--plaza-control-radius, 9px); color: var(--plaza-muted); font-size: 12.5px; overflow-wrap: anywhere; }
.group-confirm p { margin: 0; line-height: 1.7; color: inherit; }
.group-confirm p + p { margin-top: 6px; }
.dialog-error { margin-top: 14px; }
@media(max-width:650px) { .identity-groups { padding: 20px 16px; } .page-head { flex-wrap: wrap; gap: 10px; } }
@media(max-width:600px) { .identity-groups { padding: 18px; } .page-head { align-items: flex-start; } }
</style>
