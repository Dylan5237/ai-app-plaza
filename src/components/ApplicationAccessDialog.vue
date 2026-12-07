<script setup>
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { apiRequest } from '../lib/api.js'
import { uuid } from '../lib/analytics.js'
import { identity } from '../lib/identity.js'

const props = defineProps({ appId: { type: String, default: '' }, initialSection: { type: String, default: 'sharing' } })
const emit = defineEmits(['close', 'saved'])
const current = ref(null), choices = ref({ users: [], groups: [] }), loading = ref(false), busy = ref(false)
const dialogContent = ref(null)
const section = ref('sharing'), scope = ref('self'), members = ref([]), groups = ref([]), maintainers = ref([]), receiver = ref('')
const error = ref(''), notice = ref(''), uncertain = ref(false), conflict = ref(false)
const transfer = ref(null), transferError = ref('')
const transferDecision = reactive({ row: null, action: '', inDialog: false, busy: false, uncertain: false, error: '' })
let pendingDecision = null
let confirmingDecision = false
let generation = 0, pending = null
let openSelectCount = 0, suppressNextSelectEsc = false, activeSelectWrapper = null
const label = person => `${person.name}${person.account ? `（${person.account}）` : ''}`
const scopes = { all: '全体成员（公开，可未登录浏览）', members: '指定成员', groups: '指定小组', self: '仅自己' }
const sorted = values => [...values].sort()
const payload = computed(() => section.value === 'sharing'
  ? { scope: scope.value, memberIds: scope.value === 'members' ? sorted(members.value) : [], groupIds: scope.value === 'groups' ? sorted(groups.value) : [] }
  : section.value === 'maintainers' ? { maintainerIds: sorted(maintainers.value) } : { receiverId: receiver.value })
const changed = computed(() => {
  if (!current.value?.canShare) return false
  if (section.value === 'transfer') return Boolean(receiver.value && receiver.value !== current.value.owner_id)
  const before = section.value === 'sharing' ? { scope: current.value.scope, memberIds: sorted(current.value.member_ids), groupIds: sorted(current.value.group_ids) } : { maintainerIds: sorted(current.value.maintainer_ids) }
  return JSON.stringify(payload.value) !== JSON.stringify(before)
})
const valid = computed(() => {
  if (section.value !== 'sharing') return true
  return scope.value === 'members' ? members.value.length > 0 : scope.value !== 'groups' || groups.value.length > 0
})
const effect = computed(() => section.value === 'sharing'
  ? scope.value === 'all' ? '保存后允许未登录浏览。对源码仓库和目标应用的权限仍由对应系统控制。'
    : scope.value === 'self' ? '普通访问仅负责人本人可见。旧链接与收藏不再授予他人读取权；明确维护者仍可读取维护所需资料。'
      : `${scope.value === 'members' ? members.value.length + ' 位成员' : groups.value.length + ' 个小组的当前成员'}可浏览；分享不授予维护或转授权。收紧后旧链接与收藏重新核权。`
  : section.value === 'maintainers' ? '所选人员可维护此应用，不能继续委派或更改分享。移除后停止维护权限，独立的分享可见权限按原设置判断。'
    : '接收人接受前，负责人保持不变。接受后保留版本与分享；原负责人不自动保留维护权限，发布凭据需重新核对。')
async function load(revalidating = false, acceptRevision = false) {
  const version = ++generation, id = props.appId
  if (!id) { current.value = null; transfer.value = null; loading.value = false; return }
  if (!revalidating) current.value = null
  loading.value = true
  try {
    const [data, transferResult] = await Promise.all([
      apiRequest(`/api/access/apps/${id}`),
      apiRequest('/api/access/transfers').catch(error => ({ error: error.message })),
    ])
    const options = data.canShare ? await apiRequest(`/api/access/candidates?appId=${id}`) : { users: data.people, groups: data.groups }
    if (version !== generation || id !== props.appId) return
    const preserveDraft = revalidating && current.value && (changed.value || acceptRevision) && data.canShare
    current.value = preserveDraft && !acceptRevision ? { ...data, revision: current.value.revision } : data; choices.value = options
    transfer.value = transferResult.items?.find(row => row.app_id === id && row.status === 'pending') || null
    transferError.value = transferResult.error || ''
    if (!preserveDraft) { scope.value = data.scope; members.value = [...data.member_ids]; groups.value = [...data.group_ids]; maintainers.value = [...data.maintainer_ids]; receiver.value = '' }
    if (acceptRevision) conflict.value = false
    return true
  } catch (err) {
    if (version === generation) {
      if ([401, 403, 404].includes(err.status)) { current.value = null; transfer.value = null }
      error.value = err.message
    }
  }
  finally { if (version === generation) loading.value = false }
}
watch([() => props.appId, () => props.initialSection], () => {
  pending = null; uncertain.value = false; conflict.value = false; error.value = ''; notice.value = ''
  transfer.value = null; transferError.value = ''
  openSelectCount = 0; suppressNextSelectEsc = false; activeSelectWrapper = null
  if (!transferDecision.uncertain && !transferDecision.busy) transferDecision.error = ''
  section.value = props.initialSection === 'transfer' ? 'transfer' : 'sharing'
  load()
}, { immediate: true })
const decisionBusy = computed(() => transferDecision.inDialog && transferDecision.busy)
const decisionUncertain = computed(() => transferDecision.inDialog && transferDecision.uncertain)
function revalidate() { if (props.appId && !busy.value && !uncertain.value && !decisionBusy.value && !decisionUncertain.value) void load(true) }
function beforeClose(done) {
  if (uncertain.value || decisionUncertain.value) { ElMessage.warning('原请求结果尚未确认，请先重试同一请求，确认后再关闭。'); return }
  done()
}
function requestClose() {
  if (uncertain.value || decisionUncertain.value) { ElMessage.warning('原请求结果尚未确认，请先重试同一请求，确认后再关闭。'); return }
  emit('close')
}
function onSelectVisibleChange(visible) {
  if (visible) {
    openSelectCount++
    suppressNextSelectEsc = true
    activeSelectWrapper = document.activeElement?.closest('.el-select') || null
  } else {
    openSelectCount = Math.max(0, openSelectCount - 1)
  }
}
function handleDialogFocusIn(event) {
  const dialogEl = dialogContent.value?.closest('.el-dialog')
  if (!dialogEl || !(event.target instanceof Element) || !dialogEl.contains(event.target)) return
  if (event.target.closest('.el-select') !== activeSelectWrapper) {
    suppressNextSelectEsc = false
    activeSelectWrapper = null
  }
}
function handleDialogEscape(event) {
  if (event.key !== 'Escape' || !props.appId) return
  if (document.querySelector('.el-message-box')) return
  if (busy.value || uncertain.value || decisionBusy.value || decisionUncertain.value) return
  if (openSelectCount > 0) return
  const dialogEl = dialogContent.value?.closest('.el-dialog')
  if (!dialogEl || !dialogEl.contains(document.activeElement)) return
  if (suppressNextSelectEsc) {
    suppressNextSelectEsc = false
    return
  }
  event.preventDefault()
  event.stopPropagation()
  requestClose()
}
onMounted(() => {
  window.addEventListener('focus', revalidate)
  window.addEventListener('focusin', handleDialogFocusIn, true)
  window.addEventListener('keydown', handleDialogEscape, true)
})
onUnmounted(() => {
  generation++
  window.removeEventListener('focus', revalidate)
  window.removeEventListener('focusin', handleDialogFocusIn, true)
  window.removeEventListener('keydown', handleDialogEscape, true)
})
async function save() {
  if (busy.value || decisionBusy.value || decisionUncertain.value || loading.value || conflict.value || !current.value || !valid.value || !changed.value && !uncertain.value) return
  const version = generation, id = props.appId
  if (!pending) {
    const requestId = uuid()
    if (!requestId) {
      error.value = '当前浏览器无法生成安全请求标识，请更换现代浏览器或通过 HTTPS 访问后再保存。'
      return
    }
    pending = { path: section.value === 'transfer' ? 'transfers' : section.value,
      method: section.value === 'transfer' ? 'POST' : 'PUT', body: { ...payload.value, revision: current.value.revision, requestId, confirmed: true } }
  }
  busy.value = true; error.value = ''; notice.value = ''
  try {
    await apiRequest(`/api/access/apps/${id}/${pending.path}`, { method: pending.method, body: pending.body })
    if (version !== generation || id !== props.appId) return
    const transfer = pending.path === 'transfers'
    pending = null; uncertain.value = false
    notice.value = transfer ? '交接请求已发送，等待接收人接受。' : '配置已保存，已回读当前结果。'
    await load(); emit('saved')
  } catch (err) {
    if (version !== generation || id !== props.appId) return
    uncertain.value = !err.status || err.status >= 500
    error.value = uncertain.value ? '保存结果尚未确认。保留本次请求，重试时核对原操作，不创建另一份变更。' : err.message
    if (!uncertain.value) {
      pending = null
      if (err.status === 409) {
        conflict.value = true
        const refreshed = await load(true, true)
        error.value = refreshed ? '配置已变化，核对后再次确认。填写内容已保留。' : `配置已变化，回读失败，填写内容已保留：${error.value}`
      }
      if ([401,403,404].includes(err.status)) current.value = null
    }
  } finally { busy.value = false }
}
async function decideTransfer(row, action) {
  if (!row || busy.value || uncertain.value || transferDecision.busy || confirmingDecision) return
  if ((action === 'cancel' ? row.owner_id : row.receiver_id) !== identity.user?.id) return
  if (pendingDecision && (pendingDecision.row.id !== row.id || pendingDecision.action !== action)) return
  const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  Object.assign(transferDecision, { row, action, inDialog: Boolean(props.appId), error: '' })
  try {
    if (!pendingDecision) {
      if (action !== 'decline') {
        const accepting = action === 'accept'
        const impact = accepting
          ? '接受后保留当前版本与分享范围。原负责人不自动保留维护权。接受后不能单方面撤销，需要现负责人重新发起交接。'
          : '取消后负责人和现有版本、分享范围保持不变。需要交接时可由负责人重新发起。'
        confirmingDecision = true
        try {
          await ElMessageBox.confirm(`应用：${row.name}。 ${row.owner_name} → ${row.receiver_name}。 ${impact}`, accepting ? '接受负责人职责' : '取消负责人交接', {
            confirmButtonText: accepting ? '确认接受职责' : '确认取消交接', cancelButtonText: '返回', type: 'warning',
          })
        } catch {
          transferDecision.row = null
          await nextTick()
          if (returnFocus?.isConnected) returnFocus.focus()
          else {
            const dialogTarget = dialogContent.value?.closest('.el-dialog')
            if (dialogTarget instanceof HTMLElement) { dialogTarget.setAttribute('tabindex', '-1'); dialogTarget.focus() }
          }
          return
        } finally {
          confirmingDecision = false
        }
      }
      const requestId = uuid()
      if (!requestId) { transferDecision.error = '当前浏览器无法生成安全请求标识，请更换现代浏览器或通过 HTTPS 访问。'; return }
      pendingDecision = { row, action, body: { action, requestId, confirmed: true } }
    }
    transferDecision.busy = true
    await apiRequest(`/api/access/transfers/${encodeURIComponent(row.id)}`, { method: 'POST', body: pendingDecision.body })
    pendingDecision = null
    transferDecision.uncertain = false
    transferDecision.row = null
    const message = { accept: '已接受负责人职责。', decline: '已拒绝本次交接。', cancel: '交接请求已取消。' }[action]
    if (props.appId) { notice.value = message; await load() }
    else ElMessage.success(message)
    emit('saved')
  } catch (err) {
    transferDecision.uncertain = !err.status || err.status >= 500
    transferDecision.error = transferDecision.uncertain ? '交接结果尚未确认，请核对并重试原操作。' : err.message
    if (!transferDecision.uncertain) {
      pendingDecision = null
      if ([401, 403, 404, 409].includes(err.status)) {
        if (props.appId) await load(true)
        emit('saved')
      }
    }
  } finally { transferDecision.busy = false }
}
defineExpose({ decideTransfer, transferDecision })
</script>

<template>
  <el-dialog :model-value="Boolean(appId)" title="应用归属与权限" width="min(680px, 92vw)" class="application-access-dialog" append-to-body :close-on-click-modal="false" :show-close="!busy && !uncertain && !decisionBusy && !decisionUncertain" :close-on-press-escape="!busy && !uncertain && !decisionBusy && !decisionUncertain" :before-close="beforeClose" @close="requestClose">
    <div ref="dialogContent" v-loading="loading" class="access-form">
      <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon />
      <p v-if="notice" role="status">{{ notice }}</p>
      <el-alert v-if="uncertain" title="原请求结果尚未确认。请重试同一请求，确认后再关闭此弹窗。" type="warning" :closable="false" show-icon />
      <template v-if="current">
        <p>负责人：{{ label(current.people.find(item => item.id === current.owner_id) || { name: '已核验用户' }) }}</p>
        <p v-if="!current.canShare">当前范围：{{ scopes[current.scope] }}。你可维护此应用，归属、分享及委派由负责人调整。</p>
        <template v-else>
          <el-radio-group v-model="section" :disabled="busy || uncertain || decisionBusy || decisionUncertain" aria-label="权限配置项目"><el-radio-button value="sharing">分享范围</el-radio-button><el-radio-button value="maintainers">维护授权</el-radio-button><el-radio-button value="transfer">负责人交接</el-radio-button></el-radio-group>
        </template>
        <template v-if="section === 'transfer'">
          <el-alert v-if="transferError" :title="transferError" type="warning" :closable="false" />
          <div v-if="transfer" class="access-impact pending-transfer">
            <p><strong>待确认交接</strong> {{ transfer.owner_name }} → {{ transfer.receiver_name }}</p>
            <div>
              <el-button v-if="transfer.owner_id === identity.user?.id" size="small" :disabled="busy || uncertain || decisionBusy || decisionUncertain" @click="decideTransfer(transfer, 'cancel')">取消交接</el-button>
              <template v-if="transfer.receiver_id === identity.user?.id">
                <el-button type="primary" size="small" :disabled="decisionBusy || decisionUncertain" @click="decideTransfer(transfer, 'accept')">接受负责人职责</el-button>
                <el-button size="small" :disabled="decisionBusy || decisionUncertain" @click="decideTransfer(transfer, 'decline')">拒绝</el-button>
              </template>
            </div>
            <p v-if="current.canShare">重新发起交接会替换当前请求。</p>
          </div>
        </template>
        <template v-if="current.canShare">
          <el-form label-position="top" :disabled="busy || uncertain || decisionBusy || decisionUncertain" @submit.prevent="save">
            <template v-if="section === 'sharing'">
              <el-form-item label="谁可以浏览"><el-select v-model="scope" aria-label="分享范围" @visible-change="onSelectVisibleChange"><el-option v-for="(name,key) in scopes" :key="key" :value="key" :label="name" /></el-select></el-form-item>
              <el-form-item v-if="scope === 'members'" label="指定成员"><el-select v-model="members" multiple filterable aria-label="指定成员" @visible-change="onSelectVisibleChange"><el-option v-for="person in choices.users" :key="person.id" :value="person.id" :label="label(person)" /></el-select></el-form-item>
              <el-form-item v-if="scope === 'groups'" label="指定小组"><el-select v-model="groups" multiple filterable aria-label="指定小组" @visible-change="onSelectVisibleChange"><el-option v-for="group in choices.groups" :key="group.id" :value="group.id" :label="group.name" /></el-select></el-form-item>
            </template>
            <el-form-item v-else-if="section === 'maintainers'" label="应用维护者"><el-select v-model="maintainers" multiple filterable aria-label="应用维护者" @visible-change="onSelectVisibleChange"><el-option v-for="person in choices.users.filter(item => item.id !== current.owner_id)" :key="person.id" :value="person.id" :label="label(person)" /></el-select></el-form-item>
            <el-form-item v-else label="交接接收人"><el-select v-model="receiver" filterable aria-label="交接接收人" @visible-change="onSelectVisibleChange"><el-option v-for="person in choices.users.filter(item => item.id !== current.owner_id)" :key="person.id" :value="person.id" :label="label(person)" /></el-select></el-form-item>
          </el-form>
          <p class="access-impact" role="status">{{ effect }}</p>
        </template>
      </template>
      <el-alert v-if="transferDecision.inDialog && transferDecision.error" :title="transferDecision.error" type="error" :closable="false" show-icon />
    </div>
    <template #footer>
      <el-button :disabled="busy || uncertain || decisionBusy || decisionUncertain" @click="requestClose">关闭</el-button>
      <el-button v-if="conflict" :disabled="busy || loading" @click="load(true, true)">刷新配置并保留填写</el-button>
      <el-button v-if="decisionUncertain" type="primary" :loading="decisionBusy" @click="decideTransfer(transferDecision.row, transferDecision.action)">核对并重试原操作</el-button>
      <el-button v-else-if="current?.canShare" type="primary" :loading="busy" :disabled="loading || conflict || decisionBusy || (!uncertain && (!changed || !valid))" @click="save">{{ uncertain ? '核对并重试原操作' : section === 'transfer' ? '确认发起交接' : section === 'maintainers' ? '确认更改维护授权' : '确认更改分享范围' }}</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.access-form { display: grid; gap: 16px; min-height: 140px; color: var(--plaza-ink); }.access-form p { margin: 0; line-height: 1.7; }.access-form :deep(.el-select) { width: 100%; }.access-form :deep(.el-form) { margin-top: 8px; }.access-impact { padding: 14px 16px; border-radius: var(--plaza-control-radius,9px); background: var(--plaza-canvas); color: var(--plaza-muted); }
.pending-transfer { display: grid; gap: 8px; }
</style>
