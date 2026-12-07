<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { ElButton, ElInput, ElMessage } from 'element-plus'
import CatalogCard from './CatalogCard.vue'
import PlazaIcon from './PlazaIcon.vue'
import { apiRequest } from '../lib/api.js'
import { track, uuid } from '../lib/analytics.js'
import { rotateSuggestions } from '../lib/suggestions.ts'

function lengthBucket(text) {
  const length = [...text.trim()].length
  return length === 0 ? '0' : length <= 10 ? '1-10' : length <= 50 ? '11-50' : length <= 200 ? '51-200' : '201-500'
}

const props = defineProps({ active: { type: Boolean, default: true } })
const emit = defineEmits(['detail', 'primary', 'tag', 'return', 'results', 'share'])

const task = ref('')
const messages = ref([])
const searching = ref(false)
const expandedOthers = ref({})
const suggestedPrompts = ref([])
const thread = ref(null)
const input = ref(null)
const demandFormFor = ref(-1)
const demandText = ref('')
const demandBusy = ref(false)
const demandDone = ref(-1)

// Suggested task descriptions for the empty state; a random subset rotates in each
// conversation so the page never feels like a wall of examples.
const PROMPT_POOL = [
  '把已有的工作记录整理成日报',
  '把一份 Word 文档转换成 Markdown',
  '生成会议纪要并提取待办事项',
  '整理知识库文档并归档',
  '写一份接口文档草稿',
  '排查一段代码里的性能问题',
  '给新同事准备入职资料清单',
  '把一段需求描述拆成可执行的开发任务',
]
function pickSuggestions() {
  suggestedPrompts.value = rotateSuggestions(PROMPT_POOL)
}
pickSuggestions()
let searchToken = 0
let savedThreadScroll = 0
// When the assistant asked a clarifying question, the next reply continues that task.
let pendingQuestionTask = null

const submittedTask = computed(() => [...messages.value].reverse().find(message => message.kind === 'user')?.text ?? '')
const hasResults = () => messages.value.some(m => m.kind === 'results' || m.kind === 'empty')
// Only an actual unsubmitted draft marks the visible results as the previous round;
// the cleared composer right after a submit is not a draft.
const draftDirty = () => hasResults() && task.value.trim() !== '' && task.value.trim() !== submittedTask.value
const activeResultsIndex = computed(() => {
  for (let index = messages.value.length - 1; index >= 0; index--) if (messages.value[index].kind === 'results') return index
  return -1
})

function scrollBottom() {
  void nextTick(() => { if (thread.value) thread.value.scrollTop = thread.value.scrollHeight })
}

function newConversation() {
  searchToken++
  messages.value = []
  task.value = ''
  searching.value = false
  expandedOthers.value = {}
  pendingQuestionTask = null
  demandFormFor.value = -1
  demandText.value = ''
  demandDone.value = -1
  pickSuggestions()
}

function openDemand(index) {
  demandFormFor.value = index
  demandText.value = ''
}

function cancelDemand() {
  demandFormFor.value = -1
  demandText.value = ''
}

async function submitDemand(index) {
  const description = demandText.value.trim()
  if (!description || demandBusy.value) return
  demandBusy.value = true
  try {
    await apiRequest('/api/smart-search-requests', { method: 'POST', body: { description } })
    demandFormFor.value = -1
    demandText.value = ''
    demandDone.value = index
  } catch (error) {
    ElMessage.error(error.message || '登记暂时不可用，请稍后重试。')
  } finally {
    demandBusy.value = false
  }
}

async function runSearch(text, display = text, followUp = false, suggested = false) {
  const token = ++searchToken
  const startedAt = Date.now()
  searching.value = true
  scrollBottom()
  try {
    const params = new URLSearchParams({ query: text })
    const result = await apiRequest(`/api/apps/smart-search?${params}`)
    if (token !== searchToken) return
    searching.value = false
    const question = typeof result.question === 'string' ? result.question.trim() : ''
    const resultSetId = uuid()
    // A pending question replaces the empty state: the task is not concluded yet.
    if (!result.items?.length && !question) {
      messages.value.push({ kind: 'empty', taskSummary: display, payload: text, resultSetId, followUp, suggested, guidance: result.emptyGuidance })
      emit('results', [], resultSetId)
    } else if (result.items?.length) {
      messages.value.push({
        kind: 'results', taskSummary: display, payload: text, mode: result.mode === 'ai' ? 'ai' : 'basic',
        resultSetId, followUp, suggested,
        candidates: result.items.map(item => ({ app: item, matched: result.matches?.[item.id] || [], why: result.reasons?.[item.id] || '' })),
      })
      emit('results', result.items, resultSetId)
    }
    if (resultSetId) {
      track('smart_search_completed', {
        pageContext: 'search', entryMode: 'catalog', searchMode: result.mode === 'ai' ? 'ai' : 'basic',
        resultCount: result.items?.length || 0, hasQuery: true, queryLengthBucket: lengthBucket(text),
        durationMs: Math.min(60000, Date.now() - startedAt), followUp, questionPending: Boolean(question),
        ...(suggested ? { suggested: true } : {}),
      }, { resultSetId })
    }
    // The follow-up context only survives while the question stays unanswered.
    pendingQuestionTask = question ? text : null
    if (question) messages.value.push({ kind: 'question', text: question })
    scrollBottom()
  } catch (error) {
    if (token !== searchToken) return
    searching.value = false
    pendingQuestionTask = null
    messages.value.push({ kind: 'error', taskSummary: display, payload: text, followUp, suggested, message: error.message || '检索暂时不可用，请重试。' })
    scrollBottom()
  }
}

function submit(fromSuggestion = false) {
  const text = task.value.trim()
  if (!text || searching.value) return
  messages.value.push({ kind: 'user', text })
  task.value = ''
  // A pending clarifying question keeps its task as context for this answer.
  const followUp = Boolean(pendingQuestionTask)
  const sent = pendingQuestionTask ? `${pendingQuestionTask}\n补充：${text}` : text
  void runSearch(sent, text, followUp, fromSuggestion)
}

function applySuggestion(text) {
  if (searching.value) return
  // A suggestion starts a fresh task; it must not inherit a pending question.
  pendingQuestionTask = null
  if (task.value.trim()) {
    // Keep the draft and let the user review the added keywords before submitting.
    if (task.value.trim() !== text) {
      const combined = `${task.value.trimEnd()} ${text}`
      if (combined.length <= 200) task.value = combined
      else ElMessage.info('输入已接近 200 字，缩短草稿后可以加入建议。')
    }
    void nextTick(() => input.value?.focus())
    return
  }
  task.value = text
  submit(true)
}

function onEnter(event) {
  // The Enter that commits an IME composition must not submit the half-typed task.
  if (event.isComposing) return
  submit()
}

function cancelSearch() {
  searchToken++
  searching.value = false
  scrollBottom()
}

function editTask(text) {
  // Editing the requirement starts a fresh round; the old question context must not
  // leak into the resubmitted task.
  pendingQuestionTask = null
  task.value = text
  void nextTick(() => input.value?.focus())
}

function toggleOthers(index) {
  expandedOthers.value = { ...expandedOthers.value, [index]: !expandedOthers.value[index] }
}

// v-show switches destroy the thread's scroll position; save it on leaving and restore
// on returning, covering tab switches, detail round trips and plaza overlays.
watch(() => props.active, active => {
  if (!active) { savedThreadScroll = thread.value?.scrollTop ?? 0; return }
  void nextTick(() => { if (thread.value) thread.value.scrollTop = savedThreadScroll })
})

// Results can age while the page is in the background (access revoked, app taken
// offline). Revalidate the active round on focus like the random wheel does.
async function revalidateResults() {
  const index = activeResultsIndex.value
  const message = messages.value[index]
  if (!props.active || !message || message.kind !== 'results' || !message.candidates.length) return
  const checked = await Promise.allSettled(message.candidates.map(candidate => apiRequest(`/api/apps/${encodeURIComponent(candidate.app.id)}`)))
  if (messages.value[activeResultsIndex.value] !== message) return
  let dropped = false
  let updated = false
  const candidates = []
  for (const [position, result] of checked.entries()) {
    const candidate = message.candidates[position]
    if (result.status === 'fulfilled') {
      if (JSON.stringify(candidate.app.visibility ?? null) !== JSON.stringify(result.value.visibility ?? null)
        || JSON.stringify(candidate.app.entryAvailability ?? null) !== JSON.stringify(result.value.entryAvailability ?? null)
        || candidate.app.revision !== result.value.revision
        || candidate.app.snapshotId !== result.value.snapshotId) {
        updated = true
      }
      const { documents: _documents, distributions: _distributions, ...card } = result.value
      candidates.push({ ...candidate, app: { ...card, documents: {} } })
    } else if ([403, 404].includes(result.reason?.status)) dropped = true
    else candidates.push(candidate)
  }
  if (!dropped && !updated) return
  if (!candidates.length) {
    messages.value[index] = {
      kind: 'empty', taskSummary: message.taskSummary, payload: message.payload, resultSetId: message.resultSetId,
      followUp: message.followUp, suggested: message.suggested,
      guidance: { advice: '这轮结果里的应用当前已无法查看。可以用更宽泛的关键词重新检索，或回到目录浏览。' },
    }
  }
  else message.candidates = candidates
  // Keep the original result-set id so refreshed exposures stay linked to the completion event.
  emit('results', candidates.map(candidate => candidate.app), message.resultSetId)
}

function syncApp(updatedApp) {
  if (!updatedApp?.id) return
  const { documents: _documents, distributions: _distributions, ...card } = updatedApp
  const nextCard = { ...card, documents: {} }
  for (const [index, message] of messages.value.entries()) {
    if (message.kind !== 'results' || !Array.isArray(message.candidates)) continue
    let matched = false
    const candidates = message.candidates.map(candidate => {
      if (candidate.app?.id !== updatedApp.id) return candidate
      matched = true
      return { ...candidate, app: nextCard }
    })
    if (!matched) continue
    message.candidates = candidates
    if (index === activeResultsIndex.value) {
      emit('results', candidates.map(candidate => candidate.app), message.resultSetId)
    }
  }
}

onMounted(() => window.addEventListener('focus', revalidateResults))
onUnmounted(() => window.removeEventListener('focus', revalidateResults))
defineExpose({ syncApp })
</script>

<template>
  <section class="smart-search" aria-label="智能查找">
    <div class="smart-head">
      <div class="smart-title"><h1>智能查找</h1><p>说说你要完成的工作，好用的应用就在对话里。</p></div>
      <div class="smart-actions"><el-button text @click="newConversation">新对话</el-button></div>
    </div>

    <div ref="thread" class="thread" role="region" aria-label="对话记录">
      <div v-if="!messages.length" class="empty-hero">
        <span class="hero-mark"><PlazaIcon name="agent" /></span>
        <h2>你想完成什么工作？</h2>
        <p>直接描述任务和已有材料，不用先知道工具名称。</p>
        <div class="suggestions" aria-label="试试这些任务">
          <button v-for="suggestion in suggestedPrompts" :key="suggestion" type="button" class="suggested-prompt" data-testid="suggested-prompt" @click="applySuggestion(suggestion)">{{ suggestion }}</button>
        </div>
      </div>

      <template v-for="(m, i) in messages" :key="i">
        <div v-if="m.kind === 'user'" class="msg user"><p>{{ m.text }}</p></div>

        <div v-else-if="m.kind === 'error'" class="msg assistant">
          <div class="msg-label"><small>广场助手</small></div>
          <p class="msg-text">{{ m.message }}</p>
          <div class="inline-actions"><el-button text size="small" @click="runSearch(m.payload ?? m.taskSummary, m.taskSummary, m.followUp === true, m.suggested === true)">重试</el-button><el-button text size="small" @click="emit('return')">回到目录</el-button></div>
        </div>

        <div v-else-if="m.kind === 'empty'" class="msg assistant" :class="{ stale: draftDirty() && i === messages.length - 1 }">
          <div class="msg-label"><small>广场助手</small></div>
          <p class="msg-text">当前可见的上架应用中没有匹配结果。</p>
          <div class="empty-guidance" data-testid="empty-search-guidance">
            <p class="msg-text">{{ m.guidance?.advice || '试试只保留一个动作和要处理的对象，或回到目录按标签浏览。' }}</p>
            <template v-if="m.guidance?.suggestedQueries?.length">
              <p class="guidance-label">试试换这些关键词继续找</p>
              <p class="reason-hint">均为改词建议，不代表已有对应应用</p>
              <div class="guidance-chips">
                <button v-for="query in m.guidance.suggestedQueries" :key="query" type="button" class="suggested-prompt" data-testid="empty-search-suggestion" :disabled="searching" @click="applySuggestion(query)">{{ query }}</button>
              </div>
            </template>
            <template v-if="m.guidance?.suggestedTags?.length">
              <p class="guidance-label">按相关标签浏览目录</p>
              <div class="guidance-chips">
                <button v-for="tag in m.guidance.suggestedTags" :key="tag" type="button" class="suggested-prompt" data-testid="empty-search-tag" :aria-label="`按标签 ${tag} 筛选`" @click="emit('tag', tag)">{{ tag }}</button>
              </div>
            </template>
          </div>
          <div class="inline-actions"><span v-if="draftDirty() && i === messages.length - 1" class="stale-tag">上一轮结果</span><el-button text size="small" @click="editTask(m.taskSummary)">调整描述</el-button><el-button text size="small" @click="emit('return')">回到目录</el-button></div>
          <div v-if="demandFormFor === i" class="demand-form">
            <el-input v-model="demandText" type="textarea" :rows="2" maxlength="200" show-word-limit placeholder="一句话描述你想完成的工作，例如：帮我汇总每周门诊量" aria-label="想完成的工作" data-testid="demand-description" />
            <div class="demand-actions">
              <el-button size="small" @click="cancelDemand">取消</el-button>
              <el-button size="small" type="primary" :disabled="!demandText.trim() || demandBusy" data-testid="demand-submit" @click="submitDemand(i)">{{ demandBusy ? '正在提交…' : '提交登记' }}</el-button>
            </div>
          </div>
          <p v-else-if="demandDone === i" class="demand-done">已登记。我们会据此完善应用供给，感谢反馈。</p>
          <el-button v-else text size="small" data-testid="demand-register" @click="openDemand(i)">登记我想要的应用</el-button>
        </div>

        <div v-else-if="m.kind === 'question'" class="msg assistant">
          <div class="msg-label"><small>广场助手</small></div>
          <p class="msg-text">{{ m.text }}</p>
        </div>

        <div v-else-if="m.kind === 'results'" class="msg assistant results" :class="{ stale: draftDirty() && i === messages.length - 1 }" :data-active="i === activeResultsIndex ? 'true' : null">
          <div class="msg-label"><small>广场助手</small></div>
          <el-alert v-if="m.mode === 'ai'" title="由内网智能服务理解任务后推荐；理由依据应用资料，仍请以详情为准。" type="success" :closable="false" show-icon class="basic-banner" />
          <el-alert v-else title="当前为基础检索：按关键词匹配，不代表对任务的理解。" type="info" :closable="false" show-icon class="basic-banner" />
          <div class="result-context">
            <span class="result-task">{{ m.taskSummary }}</span>
            <span v-if="draftDirty() && i === messages.length - 1" class="stale-tag">上一轮结果</span>
            <el-button text size="small" @click="editTask(m.taskSummary)">修改需求</el-button>
          </div>
          <div class="recommendations">
            <template v-for="(c, ci) in m.candidates" :key="c.app.id">
              <div v-if="ci === 0 || expandedOthers[i]" class="recommendation">
                <CatalogCard :app="c.app" @detail="emit('detail', $event)" @primary="emit('primary', $event)" @tag="emit('tag', $event)" @share="emit('share', $event)" />
                <div class="rec-reason">
                  <div class="reason-block">
                    <strong>为什么出现</strong>
                    <p v-if="c.why">{{ c.why }}</p>
                    <p v-else-if="c.matched.length">命中：{{ c.matched.join('、') }}。</p>
                    <p>{{ c.app.manifest?.summary || '暂无应用简介。' }}</p>
                  </div>
                  <p class="reason-hint">适用条件、入口与版本以详情为准；推荐不代表效果承诺。</p>
                </div>
              </div>
            </template>
          </div>
          <el-button v-if="m.candidates.length > 1" text class="others-toggle" @click="toggleOthers(i)">
            {{ expandedOthers[i] ? '收起其他匹配应用' : `其他匹配应用（${m.candidates.length - 1}）` }}
          </el-button>
        </div>
      </template>

      <div v-if="searching" class="msg assistant searching">
        <div class="msg-label"><small>广场助手</small></div>
        <p class="msg-text">正在检索适用应用… <el-button text size="small" @click="cancelSearch">取消</el-button></p>
      </div>
    </div>

    <div class="composer">
      <div class="composer-row">
        <el-input ref="input" v-model="task" class="composer-input" maxlength="200" placeholder="描述目标、已有材料与必要条件" aria-label="描述你想完成的任务" clearable @keydown.enter="onEnter" />
        <el-button type="primary" class="composer-send" :disabled="!task.trim() || searching" @click="submit()">发送</el-button>
      </div>
      <p class="composer-hint">输入会用于站内检索与内网智能推荐；不会上传到外部互联网。</p>
    </div>
  </section>
</template>

<style scoped>
.smart-search { display: flex; flex-direction: column; height: 100%; min-height: 0; padding: 26px 32px 16px; }
.smart-head { display: flex; flex: none; align-items: flex-start; justify-content: space-between; gap: 16px; margin: 2px 0 18px; padding-bottom: 18px; border-bottom: 1px solid var(--plaza-line); }
.smart-title h1 { margin: 0; font-size: 27px; font-weight: 680; letter-spacing: -.025em; color: var(--plaza-ink); }
.smart-title p { margin: 7px 0 0; color: var(--plaza-muted); font-size: 12.5px; line-height: 20px; }
.smart-actions { display: flex; flex: none; align-items: center; }
.thread { display: flex; flex: 1; flex-direction: column; min-height: 0; overflow-y: auto; overscroll-behavior: contain; width: 100%; max-width: 1080px; margin: 0 auto; padding: 12px 8px; }
.empty-hero { margin: auto; padding: 32px 0; text-align: center; }
.hero-mark { display: grid; width: 58px; height: 58px; margin: 0 auto; place-items: center; border-radius: 18px; background: var(--plaza-brand-soft); color: var(--plaza-brand); }
.hero-mark :deep(svg) { width: 28px; height: 28px; }
.empty-hero h2 { margin: 18px 0 10px; font-size: 23px; color: var(--plaza-ink); }
.empty-hero p { margin: 0; color: var(--plaza-muted); font-size: 13px; }
.suggestions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; max-width: 560px; margin: 22px auto 0; }
.suggested-prompt { padding: 7px 14px; border: 1px solid var(--plaza-line); border-radius: 999px; background: var(--plaza-surface); color: var(--plaza-text); font: inherit; font-size: 12.5px; cursor: pointer; transition: border-color .12s, color .12s, box-shadow .12s; }
.suggested-prompt:hover { border-color: var(--plaza-brand); color: var(--plaza-brand); box-shadow: 0 2px 8px -4px rgb(28 37 51 / .2); }
.suggested-prompt:focus-visible { outline: 2px solid var(--plaza-brand); outline-offset: 1px; }
.msg { flex: none; width: 100%; min-width: 0; padding: 14px 0; margin-bottom: 12px; }
.msg.user { width: fit-content; max-width: 85%; margin-left: auto; padding: 12px 18px; border-radius: 14px 14px 4px 14px; background: var(--plaza-brand-soft); }
.msg.user p { margin: 0; color: var(--plaza-ink); font-size: 14px; line-height: 1.7; overflow-wrap: anywhere; }
.msg-label { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; color: var(--plaza-muted); }
.msg-label small { font-size: 11px; }
.msg-text { margin: 5px 0; color: var(--plaza-text); font-size: 14px; line-height: 1.8; overflow-wrap: anywhere; }
.empty-guidance { margin: 8px 0; }
.guidance-label { margin: 12px 0 0; color: var(--plaza-ink); font-size: 13px; font-weight: 600; }
.guidance-chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
.guidance-chips button { max-width: 100%; overflow-wrap: anywhere; }
.guidance-chips button:disabled { opacity: .6; cursor: default; }
.inline-actions { display: flex; gap: 4px; margin-top: 8px; }
.demand-form { display: grid; gap: 8px; margin-top: 10px; max-width: 560px; }
.demand-actions { display: flex; justify-content: flex-end; gap: 8px; }
.demand-done { margin: 8px 0 0; padding: 8px 12px; border: 1px solid #cfe3cf; border-radius: 10px; background: #f1f8f1; color: #2f6b3a; font-size: 12.5px; }
.basic-banner { margin-bottom: 10px; }
.result-context { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 4px 0 10px; padding: 8px 12px; border: 1px solid var(--plaza-line); border-radius: 10px; background: var(--plaza-canvas); }
.results.stale .result-context { opacity: .6; }
.msg.assistant.stale .msg-text { opacity: .6; }
.result-task { color: var(--plaza-ink); font-size: 13px; font-weight: 600; }
.stale-tag { padding: 2px 8px; border: 1px solid var(--plaza-line); border-radius: 999px; color: var(--plaza-muted); font-size: 11px; }
.recommendations { display: grid; gap: 18px; margin-top: 12px; }
.recommendation { --catalog-card-height: 200px; min-width: 0; }
.rec-reason { margin-top: 8px; padding: 14px 16px; border: 1px solid var(--plaza-line); border-radius: 10px; background: var(--plaza-canvas); font-size: 12px; color: var(--plaza-text); line-height: 1.7; }
.reason-block strong { color: var(--plaza-ink); font-size: 12px; }
.reason-block p { margin: 5px 0; }
.reason-hint { margin: 6px 0 0; color: var(--plaza-muted); font-size: 11px; }
.others-toggle { margin-top: 10px; }
.searching .msg-text { color: var(--plaza-muted); }
.composer { flex: none; width: 100%; max-width: 1080px; margin: 16px auto 0; padding-top: 16px; border-top: 1px solid var(--plaza-line); }
.composer-row { display: flex; gap: 8px; }
.composer-input { flex: 1; }
.composer-input :deep(.el-input__wrapper) { min-height: 44px; }
.composer-send { height: 44px; padding: 0 24px; }
.composer-hint { margin: 9px 0 0; color: var(--plaza-muted); font-size: 11px; }
@media (max-width: 760px) {
  .smart-search { padding: 20px 16px 12px; }
  .smart-title h1 { font-size: 24px; line-height: 32px; }
  .composer-send { padding: 0 16px; }
}
</style>
