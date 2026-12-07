<script setup>
import { onMounted, reactive, ref } from 'vue'
import { apiRequest } from '../lib/api.js'
import ToolDirectory from './ToolDirectory.vue'
import ApplicationMetadataEditor from '../components/ApplicationMetadataEditor.vue'
import ManagementList from '../components/ManagementList.vue'
import ApplicationAccessDialog from '../components/ApplicationAccessDialog.vue'
const listState = reactive({ view: 'apps', query: '', status: 'all', kind: 'all', sort: 'updated_desc', pendingSort: 'updated_desc', page: 1, pageSize: 5 })
const healthReady = ref(false)
const managementEnabled = ref(false)
const managementMode = ref('disabled')
const editorAppId = ref('')
const editorPublicationId = ref('')
const accessAppId = ref('')
const accessSection = ref('sharing')
const list = ref(null)
const access = ref(null)
function closeEditor() { editorAppId.value = ''; editorPublicationId.value = '' }
function saved(result, openPublication) {
  closeEditor()
  openPublication(typeof result === 'string' ? result : result.publicationId)
}
function openAccess(appId, section = 'sharing') {
  accessSection.value = section
  accessAppId.value = appId
}
onMounted(async () => {
  try {
    const health = await apiRequest('/api/health')
    managementEnabled.value = health.managementEnabled === true
    managementMode.value = ['local', 'intranet', 'identity'].includes(health.managementMode) ? health.managementMode : 'disabled'
  } catch { /* The list reports connection errors. */ }
  finally { healthReady.value = true }
})
</script>

<template>
  <div class="management-shell">
    <ToolDirectory management :management-enabled="managementEnabled">
      <template #management="{ openApp, openUpdate, openPublication, openCreate }">
        <ManagementList
          ref="list" :state="listState" :ready="healthReady" :management-enabled="managementEnabled" :management-mode="managementMode"
          :transfer-decision="access?.transferDecision"
          @open-access="openAccess" @open-transfer="openAccess($event, 'transfer')"
          @decide-transfer="(row, action) => access?.decideTransfer(row, action)"
          @open-editor="editorAppId = $event" @edit-publication="editorPublicationId = $event"
          @open-create="openCreate()" @open-app="openApp" @open-update="openUpdate" @open-publication="openPublication"
        />
        <ApplicationMetadataEditor
          :app-id="editorAppId" :publication-id="editorPublicationId" management
          @close="closeEditor" @saved="saved($event, openPublication)"
        />
        <ApplicationAccessDialog ref="access" :app-id="accessAppId" :initial-section="accessSection" @close="accessAppId = ''" @saved="list?.reload()" />
      </template>
    </ToolDirectory>
  </div>
</template>

<style scoped>
.management-shell { display: flex; flex: 1; min-height: 0; flex-direction: column; overflow: hidden; background: var(--plaza-canvas); }
.management-shell :deep(.directory-shell), .management-shell :deep(.publication-shell) { flex: 1; min-height: 0; height: auto; }
</style>
