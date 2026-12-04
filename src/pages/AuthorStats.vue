<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import ListPagination from '../components/ListPagination.vue'
import PlazaIcon from '../components/PlazaIcon.vue'
import ToolDirectory from './ToolDirectory.vue'
import { apiRequest } from '../lib/api.js'
import { publicPath } from '../lib/public-path.js'

const periods = [['7d', '近 7 天'], ['30d', '近 30 天'], ['90d', '近 90 天']]
const metrics = [['usages', '使用意向'], ['detailSessions', '详情会话'], ['exposed', '卡片曝光'], ['shares', '分享复制']]
const filters = [['all', '全部'], ['usage', '有使用意向'], ['zero', '零曝光'], ['offline', '已下架']]
const timeFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit',
})
const formatCount = new Intl.NumberFormat('zh-CN').format

const period = ref('30d')
const data = ref(null)
const loading = ref(false)
const error = ref('')
let requestVersion = 0

async function load() {
  const version = ++requestVersion
  loading.value = true
  error.value = ''
  try {
    const result = await apiRequest('/api/access/author-stats?period=' + period.value)
    if (version === requestVersion) data.value = result
  } catch (err) {
    if (version === requestVersion) {
      if (err.status === 401 || err.status === 403) data.value = null
      error.value = err.message || '应用数据加载失败，请稍后重试。'
    }
  } finally {
    if (version === requestVersion) loading.value = false
  }
}

function choosePeriod(value) {
  if (period.value === value) return
  period.value = value
  void load()
}

function clearOnIdentityChange() {
  requestVersion++
  data.value = null
  loading.value = false
  error.value = '身份状态已变化，请重新核验后重试。'
}

onMounted(() => {
  window.addEventListener('plaza-identity-invalid', clearOnIdentityChange)
  void load()
})
onUnmounted(() => {
  requestVersion++
  window.removeEventListener('plaza-identity-invalid', clearOnIdentityChange)
})

const items = computed(() => data.value?.items ?? [])
const summary = computed(() => data.value?.summary)
const cards = computed(() => {
  if (!summary.value) return []
  const s = summary.value
  return [
    { title: '我管理的应用', value: s.totalAppCount, unit: '个', icon: 'management',
      note: '近 ' + data.value.rangeDays + ' 天有互动 ' + formatCount(s.activeAppCount) + ' 个 · 零曝光 ' + formatCount(s.zeroExposureAppCount) + ' 个' },
    { title: '卡片曝光', value: s.totalExposed, unit: '次', icon: 'catalog', note: '含所有可见列表曝光' },
    { title: '查看详情会话', value: s.distinctDetailSessions, unit: '次', icon: 'search', note: '整个区间跨应用按会话去重' },
    { title: '使用意向与分享', value: s.totalUsages, unit: '次使用意向', icon: 'operations', note: '分享链接复制 ' + formatCount(s.totalShares) + ' 次' },
  ]
})

const trend = computed(() => data.value?.days ?? [])
const peak = computed(() => trend.value.reduce((max, day) => Math.max(max, day.detailSessions, day.usages), 0))
const chartMax = computed(() => Math.ceil(peak.value / 2) * 2)
const trendLabels = computed(() => [trend.value[0], trend.value[Math.floor(trend.value.length / 2)], trend.value.at(-1)])
function points(metric) {
  return trend.value.map((day, index) => {
    const x = index * 600 / (trend.value.length - 1)
    const y = 160 * (1 - day[metric] / chartMax.value)
    return x + ',' + y
  }).join(' ')
}

const comparison = ref('usages')
const search = ref('')
const filter = ref('all')
const sort = ref('usages')
const page = ref(1)
const pageSize = 10
const detailsTitle = ref(null)
const offlineDetailRequested = ref(false)
const offlineDetail = ref(null)
const compareName = (a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }) || a.id.localeCompare(b.id)
const byUsage = (a, b) => b.usages - a.usages || b.detailSessions - a.detailSessions || b.exposed - a.exposed || compareName(a, b)
const topApps = computed(() => {
  const key = comparison.value
  return items.value.filter(item => item[key] > 0)
    .sort((a, b) => b[key] - a[key] || compareName(a, b)).slice(0, 5)
})
const maxExposed = computed(() => items.value.reduce((max, item) => Math.max(max, item.exposed), 0))
const relativeWidth = (value, max) => (max ? 100 * value / max : 0) + '%'

const filteredItems = computed(() => {
  const term = search.value.trim().toLocaleLowerCase()
  const key = sort.value
  return items.value.filter(item => {
    if (!item.name.toLocaleLowerCase().includes(term)) return false
    if (filter.value === 'usage') return item.usages > 0
    if (filter.value === 'zero') return item.exposed === 0
    if (filter.value === 'offline') return item.lifecycleStatus === 'offline'
    return true
  }).sort(key === 'name' ? compareName : (a, b) => b[key] - a[key] || byUsage(a, b))
})
const visibleItems = computed(() => filteredItems.value.slice((page.value - 1) * pageSize, page.value * pageSize))
watch([search, filter, sort, period], () => { page.value = 1 })
watch(() => filteredItems.value.length, count => {
  page.value = Math.min(page.value, Math.max(1, Math.ceil(count / pageSize)))
})

function clearFilters() {
  search.value = ''
  filter.value = 'all'
}

async function findUnexposedApps() {
  search.value = ''
  filter.value = 'zero'
  page.value = 1
  await nextTick()
  detailsTitle.value?.focus()
}

async function openManagedDetail(id) {
  offlineDetailRequested.value = true
  await nextTick()
  await offlineDetail.value?.openApp(id)
}
</script>

<template>
  <main class="author-stats" aria-labelledby="author-stats-title">
    <header class="page-head">
      <div>
        <div class="eyebrow">我的 <span>·</span> 应用数据</div>
        <h1 id="author-stats-title">我的应用数据</h1>
        <p>仅统计你负责或维护的应用。使用意向指打开平台或成功复制接入词，不代表安装或运行成功。</p>
      </div>
      <div class="page-actions">
        <div class="period-control" role="group" aria-label="统计时段">
          <button v-for="[key, label] in periods" :key="key" type="button" :aria-pressed="period === key" @click="choosePeriod(key)">{{ label }}</button>
        </div>
        <el-button :disabled="loading" @click="load">刷新</el-button>
      </div>
    </header>
    <div v-if="data || loading" class="range-line">
      <span v-if="data" data-testid="author-stats-range">
        <time :datetime="data.start">{{ timeFormat.format(new Date(data.start)) }}</time>
        至 <time :datetime="data.end">{{ timeFormat.format(new Date(data.end)) }}</time>（北京时间）
      </span>
      <span v-if="loading" role="status">{{ data ? '正在更新应用数据…' : '正在读取应用数据…' }}</span>
      <span v-else-if="data && error">仍显示上次成功读取的结果</span>
    </div>
    <div v-if="error" class="state error" role="alert">
      <span>{{ error }}</span>
      <el-button @click="load">重试</el-button>
    </div>

    <div v-if="data?.status === 'unavailable'" class="panel state">
      <div><h2>{{ data.reason }}</h2><p>暂时无法提供应用数据。</p></div>
    </div>
    <div v-else-if="data?.status === 'available' && !items.length" class="panel state no-apps">
      <span class="metric-icon"><PlazaIcon name="catalog" /></span>
      <h2>你还没有负责或维护的应用</h2>
      <p>分享应用后，可以在这里查看它的曝光、详情会话、使用意向和分享复制次数。</p>
      <a class="primary-link" :href="publicPath('/?discover=catalog')">前往目录分享应用</a>
    </div>

    <template v-else-if="summary">
      <section aria-label="整体概览" class="metrics">
        <article v-for="card in cards" :key="card.title" class="panel metric">
          <div class="metric-top"><h2>{{ card.title }}</h2><span class="metric-icon"><PlazaIcon :name="card.icon" /></span></div>
          <strong>{{ formatCount(card.value) }} <small>{{ card.unit }}</small></strong>
          <p>{{ card.note }}</p>
        </article>
      </section>
      <p v-if="summary.activeAppCount === 0" class="notice" role="status">所选区间暂无互动记录，可切换统计时段或查看下方应用明细。</p>

      <div class="insights-grid">
        <section class="panel" aria-labelledby="author-trend-title">
          <header class="section-head">
            <div><h2 id="author-trend-title">整体互动趋势</h2><p>按北京时间逐日去重。同一会话跨日查看时，可能在多天计入。</p></div>
            <div class="legend"><span><i />详情会话</span><span><i class="dashed" />使用意向</span></div>
          </header>
          <div v-if="peak" class="chart">
            <div class="chart-scale" aria-hidden="true"><span>{{ chartMax }}</span><span>{{ chartMax / 2 }}</span><span>0</span></div>
            <div class="chart-plot">
              <svg viewBox="0 0 600 160" preserveAspectRatio="none" role="img" aria-label="详情会话与使用意向的日趋势折线图">
                <path class="chart-rule" d="M0 0 H600 M0 80 H600 M0 160 H600" vector-effect="non-scaling-stroke" />
                <polyline class="detail-line" :points="points('detailSessions')" vector-effect="non-scaling-stroke" />
                <polyline class="usage-line" :points="points('usages')" vector-effect="non-scaling-stroke" />
              </svg>
              <div class="chart-labels"><time v-for="day in trendLabels" :key="day.day" :datetime="day.day">{{ day.day.slice(5) }}</time></div>
            </div>
          </div>
          <p v-else class="panel-empty">所选区间暂无详情会话或使用意向。</p>
        </section>

        <section class="panel comparison" aria-labelledby="author-comparison-title">
          <header class="section-head">
            <h2 id="author-comparison-title">单应用横向对比（Top 5）</h2>
            <select v-model="comparison" aria-label="对比指标">
              <option v-for="[key, label] in metrics" :key="key" :value="key">{{ label }}</option>
            </select>
          </header>
          <ol v-if="topApps.length" class="ranking">
            <li v-for="item in topApps" :key="item.id">
              <div class="rank-row"><span :title="item.name">{{ item.name }}</span><strong>{{ formatCount(item[comparison]) }}</strong></div>
              <div class="bar" aria-hidden="true"><span :style="{ width: relativeWidth(item[comparison], topApps[0][comparison]) }" /></div>
            </li>
          </ol>
          <p v-else class="panel-empty">所选指标暂无记录。</p>
          <button class="text-button" type="button" @click="findUnexposedApps">查看零曝光应用（{{ formatCount(summary.zeroExposureAppCount) }}）</button>
        </section>
      </div>

      <section class="panel details" aria-labelledby="author-details-title">
        <header class="section-head">
          <h2 id="author-details-title" ref="detailsTitle" tabindex="-1">单应用明细</h2>
          <span class="hint" aria-live="polite">{{ formatCount(filteredItems.length) }} 个应用</span>
        </header>
        <div class="detail-controls">
          <label class="search-control"><span>应用名称</span><el-input v-model="search" placeholder="输入名称关键词" clearable /></label>
          <div class="filter-chips" role="group" aria-label="应用快筛">
            <button v-for="[key, label] in filters" :key="key" type="button" :aria-pressed="filter === key" @click="filter = key">{{ label }}</button>
          </div>
          <label class="sort-control"><span>排序</span><select v-model="sort">
            <option v-for="[key, label] in metrics" :key="key" :value="key">{{ label }}降序</option>
            <option value="name">名称排序</option>
          </select></label>
        </div>
        <table v-if="visibleItems.length" class="stats-table" role="table" aria-labelledby="author-details-title">
          <colgroup><col class="name-col"><col class="exposure-col"><col><col><col><col class="link-col"></colgroup>
          <thead role="rowgroup"><tr role="row">
            <th scope="col" role="columnheader">应用</th><th scope="col" role="columnheader">卡片曝光</th>
            <th scope="col" role="columnheader">详情会话</th><th scope="col" role="columnheader">使用意向</th>
            <th scope="col" role="columnheader">分享复制</th><th scope="col" role="columnheader">操作</th>
          </tr></thead>
          <tbody role="rowgroup">
            <tr v-for="item in visibleItems" :key="item.id" role="row">
              <th scope="row" role="rowheader" class="app-name">
                <span>{{ item.name }}</span><small v-if="item.lifecycleStatus === 'offline'" class="offline-label">已下架 · 保留历史</small>
              </th>
              <td role="cell"><span class="mobile-label" aria-hidden="true">卡片曝光</span>{{ formatCount(item.exposed) }}
                <div class="bar exposure-bar" aria-hidden="true"><span :style="{ width: relativeWidth(item.exposed, maxExposed) }" /></div>
              </td>
              <td role="cell"><span class="mobile-label" aria-hidden="true">详情会话</span>{{ formatCount(item.detailSessions) }}</td>
              <td role="cell" class="usage-value"><span class="mobile-label" aria-hidden="true">使用意向</span>{{ formatCount(item.usages) }}</td>
              <td role="cell"><span class="mobile-label" aria-hidden="true">分享复制</span>{{ formatCount(item.shares) }}</td>
              <td role="cell" class="detail-link">
                <a v-if="item.lifecycleStatus === 'published' && item.publiclyBrowsable" :href="publicPath('/?app=' + encodeURIComponent(item.id))" :aria-label="'查看详情：' + item.name">查看详情</a>
                <button v-else class="text-button" type="button" :aria-label="'查看详情：' + item.name" @click="openManagedDetail(item.id)">查看详情</button>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-else class="panel-empty">
          <p>没有符合当前条件的应用。</p>
          <button class="text-button" type="button" @click="clearFilters">清除筛选</button>
        </div>
        <div class="pagination"><ListPagination :page="page" :total="filteredItems.length" :page-size="pageSize" @change="page = $event" /></div>
      </section>
    </template>
    <ToolDirectory v-if="summary && offlineDetailRequested" ref="offlineDetail" class="offline-detail-host" management management-enabled />
  </main>
</template>

<style scoped>
.author-stats {
  box-sizing: border-box; width: 100%; min-width: 0; max-width: 1560px;
  margin: 0 auto; padding: 26px 32px 32px; overflow-y: auto;
  background: var(--plaza-canvas); color: var(--plaza-ink); font: 13px/20px var(--plaza-font);
  scrollbar-width: thin;
}
.author-stats * { box-sizing: border-box; }
.page-head, .page-actions, .range-line, .section-head, .metric-top, .rank-row, .detail-controls {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.page-head { align-items: flex-end; flex-wrap: wrap; margin-bottom: 14px; }
.eyebrow { color: var(--plaza-brand); font-size: 12px; line-height: 18px; font-weight: 650; }
.eyebrow span { color: var(--plaza-muted); }
h1 { margin: 6px 0 4px; font-size: 27px; line-height: 36px; font-weight: 680; letter-spacing: -.025em; }
h2 { margin: 0; font-size: 15px; line-height: 24px; }
p { margin: 4px 0 0; color: var(--plaza-muted); }
.page-actions { justify-content: flex-start; flex-wrap: wrap; gap: 8px; }
.period-control { display: flex; gap: 2px; padding: 3px; border-radius: var(--plaza-control-radius); background: var(--plaza-line); }
.period-control button, .filter-chips button, .text-button {
  border: 1px solid transparent; padding: 5px 9px; border-radius: var(--plaza-control-radius);
  background: transparent; color: var(--plaza-text); font: inherit; font-size: 12px; cursor: pointer;
}
.period-control button[aria-pressed="true"] { background: var(--plaza-surface); color: var(--plaza-ink); box-shadow: var(--plaza-shadow); font-weight: 650; }
.range-line { flex-wrap: wrap; margin-bottom: 14px; color: var(--plaza-muted); font-size: 12px; line-height: 18px; }
.range-line time { white-space: nowrap; }
.panel { min-width: 0; padding: 16px; border: 1px solid var(--plaza-line); border-radius: 14px; background: var(--plaza-surface); box-shadow: var(--plaza-shadow); }
.state { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
.state.error, .notice {
  margin: 0 0 14px; padding: 12px 14px; border: 1px solid var(--plaza-line);
  border-radius: var(--plaza-control-radius); background: var(--plaza-surface); color: var(--plaza-danger);
}
.notice { background: var(--plaza-brand-soft); color: var(--plaza-text); }
.no-apps { display: grid; justify-items: start; padding: 24px; gap: 6px; }
.primary-link {
  margin-top: 6px; padding: 7px 12px; border-radius: var(--plaza-control-radius);
  background: var(--plaza-brand); color: var(--plaza-surface); text-decoration: none;
}
.metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 14px; }
.metric-top { align-items: flex-start; }
.metric h2 { font-size: 13px; line-height: 20px; }
.metric-icon { display: grid; flex: none; width: 30px; height: 30px; place-items: center; border-radius: 9px; background: var(--plaza-brand-soft); color: var(--plaza-brand); }
.metric-icon svg { width: 17px; height: 17px; }
.metric strong { display: block; margin-top: 5px; font-size: 26px; line-height: 34px; font-weight: 680; overflow-wrap: anywhere; }
.metric small { color: var(--plaza-muted); font-size: 12px; font-weight: 500; }
.metric p, .section-head p, .hint { font-size: 12px; line-height: 18px; }
.insights-grid { display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr); gap: 12px; margin-bottom: 14px; }
.section-head { flex-wrap: wrap; align-items: flex-start; }
.legend { display: flex; flex-wrap: wrap; gap: 5px 14px; color: var(--plaza-muted); font-size: 12px; }
.legend span { white-space: nowrap; }
.legend i { display: inline-block; width: 16px; margin-right: 5px; vertical-align: middle; border-top: 2px solid var(--plaza-brand); }
.legend i.dashed { border-top: 2px dashed var(--plaza-warning); }
.chart { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px; margin-top: 16px; color: var(--plaza-muted); font-size: 12px; }
.chart-scale { position: relative; display: flex; height: 164px; flex-direction: column; justify-content: space-between; align-items: flex-end; padding-bottom: 1px; }
.chart-plot svg { display: block; width: 100%; height: 164px; overflow: visible; fill: none; }
.chart-rule { stroke: var(--plaza-line); }
.detail-line { stroke: var(--plaza-brand); stroke-width: 2.5; }
.usage-line { stroke: var(--plaza-warning); stroke-width: 2.5; stroke-dasharray: 6 4; }
.chart-labels { display: flex; justify-content: space-between; margin-top: 5px; }
select {
  min-height: 36px; max-width: 100%; padding: 5px 8px; border: 1px solid var(--plaza-line);
  border-radius: var(--plaza-control-radius); background: var(--plaza-surface); color: var(--plaza-ink); font: inherit;
}
select:focus-visible { outline: 2px solid var(--plaza-brand); outline-offset: 1px; }
.comparison { display: flex; flex-direction: column; }
.ranking { display: grid; gap: 10px; margin: 12px 0 14px; padding-left: 22px; }
.ranking li::marker { color: var(--plaza-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.rank-row span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bar { height: 5px; margin-top: 4px; overflow: hidden; border-radius: 5px; background: var(--plaza-brand-soft); }
.bar span { display: block; height: 100%; border-radius: inherit; background: var(--plaza-brand); }
.text-button { align-self: flex-start; margin-top: auto; padding-left: 0; color: var(--plaza-brand); text-decoration: underline; text-underline-offset: 3px; }
.panel-empty { display: grid; min-height: 88px; place-content: center; justify-items: center; margin: 0; color: var(--plaza-muted); text-align: center; }
.details .section-head { align-items: center; }
.hint { color: var(--plaza-muted); }
.detail-controls { flex-wrap: wrap; justify-content: flex-start; margin: 12px 0; }
.search-control, .sort-control, .filter-chips { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.search-control .el-input { width: 168px; max-width: 100%; }
.sort-control { margin-left: auto; }
.filter-chips button { min-height: 32px; border-color: var(--plaza-line); border-radius: 999px; }
.filter-chips button[aria-pressed="true"] { background: var(--plaza-brand-soft); border-color: var(--plaza-brand); color: var(--plaza-brand); font-weight: 650; }
.stats-table { width: 100%; table-layout: fixed; border-collapse: collapse; }
.name-col { width: 33%; }
.exposure-col { width: 16%; }
.link-col { width: 98px; }
.stats-table th, .stats-table td { padding: 9px 8px; border-bottom: 1px solid var(--plaza-line); text-align: right; overflow-wrap: anywhere; }
.stats-table thead th { color: var(--plaza-muted); font-size: 12px; font-weight: 500; }
.stats-table th:first-child { text-align: left; }
.app-name { font-weight: 650; }
.offline-label { display: block; color: var(--plaza-warning); font-size: 12px; font-weight: 500; }
.stats-table td, .rank-row strong { font-variant-numeric: tabular-nums; }
.exposure-bar { margin: 4px 0 0 auto; max-width: 72px; }
.usage-value { color: var(--plaza-brand); font-weight: 650; }
.detail-link a { color: var(--plaza-brand); text-underline-offset: 3px; }
.detail-link button { padding: 0; font-size: inherit; }
.author-stats > .offline-detail-host { display: contents; }
.mobile-label { display: none; }
.pagination { display: flex; justify-content: flex-end; }
.pagination :deep(.el-pagination) { margin-top: 12px; }
@media (max-width: 1050px) {
  .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .insights-grid { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 760px) {
  .author-stats { padding: 16px; }
  .panel { padding: 12px; }
  .metric-top { gap: 4px; }
  .metric strong { font-size: 23px; }
  .metric-icon { width: 26px; height: 26px; }
  .sort-control { margin-left: 0; }
  .stats-table, .stats-table tbody { display: block; }
  .stats-table colgroup { display: none; }
  .stats-table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .stats-table tbody { display: grid; gap: 8px; }
  .stats-table tbody tr {
    display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px;
    padding: 10px; border: 1px solid var(--plaza-line); border-radius: 10px;
  }
  .stats-table th, .stats-table td { min-width: 0; padding: 0; border: 0; text-align: left; }
  .app-name, .detail-link { grid-column: 1 / -1; }
  .mobile-label { display: block; margin-bottom: 2px; color: var(--plaza-muted); font-size: 12px; font-weight: 400; }
  .exposure-bar { margin-left: 0; }
}
</style>
