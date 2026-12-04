<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import ToolDirectory from './pages/ToolDirectory.vue'
import PortalFrame from './components/PortalFrame.vue'
import AppManagement from './pages/AppManagement.vue'
import PlazaRail from './components/PlazaRail.vue'
import IdentityGroups from './components/IdentityGroups.vue'
import PersonalSpace from './pages/PersonalSpace.vue'
import OperationsDashboard from './pages/OperationsDashboard.vue'
import AdministrationCenter from './pages/AdministrationCenter.vue'
import SmartSearchPromptAdmin from './pages/SmartSearchPromptAdmin.vue'
import AuthorStats from './pages/AuthorStats.vue'
import { identity } from './lib/identity.js'
import { publicBasePath, publicPath } from './lib/public-path.js'
import { primaryAction } from './lib/catalog.ts'
import { discoverTabFromParam } from './lib/discovery.ts'

const showPrototype = computed(() => new URLSearchParams(window.location.search).get('prototype') === '1')
const showManagement = computed(() => ['/admin', '/private-previews'].includes(window.location.pathname.slice(publicBasePath().length).replace(/\/$/, '')))
const showGroups = ref(false)
const showPersonal = ref(false), detailFromPersonal = ref(false), directory = ref(null)
const discoverView = ref(discoverTabFromParam(new URLSearchParams(location.search).get('discover')))
let personalFocus = null
let initialPersonalPending = new URLSearchParams(location.search).get('space') === 'favorites'
const center = new URLSearchParams(location.search).get('space') || ''
const isCenter = ['operations', 'governance', 'administrators', 'transfers', 'smart-search', 'author-stats'].includes(center)
const centerAllowed = computed(() => center === 'transfers' || center === 'author-stats' ? Boolean(identity.user) : center === 'administrators' || center === 'smart-search' ? identity.user?.superAdministrator : identity.user?.administrator)
const groupRoute = ref(center === 'groups')
const initialGroupPending = ref(groupRoute.value)
const railActive = computed(() => {
  if (showGroups.value || initialGroupPending.value) return 'groups'
  if (showManagement.value) return 'mine'
  if (isCenter) return { operations: 'dashboard', governance: 'governance', administrators: 'admins', transfers: 'mine', 'smart-search': 'smart-search', 'author-stats': 'author-stats' }[center] || ''
  if (showPersonal.value) return 'favorites'
  return discoverView.value
})
watch(() => identity.epoch, () => {
  showGroups.value = false; showPersonal.value = false; detailFromPersonal.value = false
  if (groupRoute.value && new URLSearchParams(location.search).get('space') === 'groups' && identity.user) {
    initialGroupPending.value = false
    showGroups.value = Boolean(identity.user.identityAdmin)
  }
  if (initialPersonalPending && identity.user) {
    initialPersonalPending = false
    detailFromPersonal.value = new URLSearchParams(location.search).has('app')
    showPersonal.value = !detailFromPersonal.value
  }
})
watch(() => identity.busy, busy => {
  if (!busy && !identity.retryable) initialGroupPending.value = false
})
async function openPersonalApp(id) {
  personalFocus = document.activeElement
  showPersonal.value = false; detailFromPersonal.value = true
  await nextTick()
  await directory.value?.openApp(id)
}
async function returnToPersonal() {
  if (!detailFromPersonal.value) return
  detailFromPersonal.value = false; showPersonal.value = true
  await nextTick()
  personalFocus?.focus({ preventScroll: true })
}
function filterTag(tag) { showPersonal.value = false; detailFromPersonal.value = false; directory.value?.filterByTag(tag) }
function showFavorites() {
  if (showManagement.value || isCenter) { location.assign(publicPath('/?space=favorites')); return }
  closeGroups()
  showPersonal.value = true; detailFromPersonal.value = false
}
function openGroups() {
  if (showManagement.value || isCenter) { location.assign(publicPath('/?space=groups')); return }
  showGroups.value = true; showPersonal.value = false
}
function closeGroups() {
  showGroups.value = false
  if (!groupRoute.value) return
  groupRoute.value = false
  initialGroupPending.value = false
  const url = new URL(location.href)
  url.searchParams.delete('space')
  history.replaceState(history.state, '', url)
}
function discoverTarget(tab) {
  if (tab === 'random') return publicPath('/?discover=random')
  if (tab === 'catalog') return publicPath('/?discover=catalog')
  return publicPath('/')
}
function showDiscovery(tab) {
  discoverView.value = tab
  const preview = new URLSearchParams(location.hash.replace(/^#/, '')).has('publish')
  if (preview || showManagement.value || isCenter) {
    location.assign(discoverTarget(tab))
    return
  }
  closeGroups()
  showPersonal.value = false
  detailFromPersonal.value = false
  if (directory.value) { void directory.value.selectDiscovery(tab); return }
  location.assign(discoverTarget(tab))
}
async function usePersonalApp(app) {
  if (primaryAction(app).entry?.kind === 'agent') await openPersonalApp(app.id)
  await directory.value?.usePrimary(app)
}
</script>

<template>
  <PortalFrame v-if="showPrototype" />
  <div v-else class="plaza-app plaza-public">
    <PlazaRail :active="railActive" @discover="showDiscovery" @favorites="showFavorites" @groups="openGroups" />
    <div class="plaza-content">
      <IdentityGroups v-if="showGroups && identity.user?.identityAdmin" :key="identity.epoch" @close="closeGroups" />
      <p v-if="groupRoute && !initialGroupPending && !identity.user?.identityAdmin" class="groups-denied" role="status">
        {{ identity.user ? '当前身份没有成员与小组管理权限。' : '请核验天宫身份后访问成员与小组。' }}
      </p>
      <PersonalSpace v-if="identity.user && (showPersonal || detailFromPersonal)" v-show="showPersonal" :key="identity.epoch" @close="showPersonal = false" @detail="openPersonalApp" @primary="usePersonalApp" @tag="filterTag" @share="app => directory?.copyShareLink(app, 'card')" />
      <template v-if="isCenter">
        <OperationsDashboard v-if="centerAllowed && center === 'operations'" :key="identity.epoch" />
        <SmartSearchPromptAdmin v-else-if="centerAllowed && center === 'smart-search'" :key="identity.epoch" />
        <AuthorStats v-else-if="centerAllowed && center === 'author-stats'" :key="identity.epoch" />
        <AdministrationCenter v-else-if="centerAllowed" :key="identity.epoch" :mode="center" />
        <main v-else class="center-denied plaza-public"><h1>{{ identity.user ? '当前身份没有此页面权限' : '请先核验天宫身份' }}</h1><p>运营看板与治理功能仅对获授权管理员开放，应用交接与应用数据需本人登录。</p><a :href="publicPath('/')">返回应用广场</a></main>
      </template>
      <template v-else>
        <AppManagement v-show="!showGroups && !showPersonal" v-if="showManagement && !detailFromPersonal" :key="identity.epoch" />
        <ToolDirectory v-show="!showGroups && !showPersonal" v-else :key="identity.epoch" ref="directory" :personal-return="detailFromPersonal" :discover="discoverView" :visible="!showGroups && !showPersonal" @discover="discoverView = $event" @return="returnToPersonal" />
      </template>
    </div>
  </div>
</template>

<style>
.plaza-app { display: grid; grid-template-columns: 252px minmax(0, 1fr); height: 100dvh; overflow: hidden; background: var(--plaza-canvas); }
.plaza-content { display: flex; min-width: 0; min-height: 0; flex-direction: column; overflow: hidden; }
.plaza-content > * { flex: 1; min-height: 0; }
.center-denied { padding: 32px; color: var(--plaza-ink); }.center-denied p { color: var(--plaza-muted); }.center-denied a { color: var(--plaza-brand); }
.plaza-content > .groups-denied { flex: none; margin: 12px 16px 0; padding: 8px 12px; border-radius: var(--plaza-control-radius); background: var(--plaza-brand-soft); color: var(--plaza-text); font-size: 13px; }
@media (max-width: 760px) { .plaza-app { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); width: 100%; max-width: 100vw; } .plaza-content { overflow: auto; min-width: 0; width: 100%; } }
</style>
