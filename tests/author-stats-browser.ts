import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium, type Locator, type Page } from 'playwright';
import { startIdentityHarness } from './helpers/identity-fixture.js';
import { seedTagCatalog } from './helpers/tag-catalog.js';

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH,
  channel: process.env.PLAYWRIGHT_CHANNEL,
});
const h = await startIdentityHarness('/plaza', { analytics: true, superAdminAccount: 'fixture.admin' });
const path = h.origin + '/plaza/?space=author-stats';
const statsRoute = '**/api/access/author-stats?period=*';
const errors: string[] = [];
const dayMs = 86_400_000;

async function authorPage(token: string) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  await page.addInitScript(value => localStorage.setItem('fixture-sky-token', value), token);
  page.on('pageerror', error => errors.push(error.message));
  return page;
}

const rows = (page: Page) => page.locator('.stats-table tbody tr');
const rowFor = (page: Page, name: string) => rows(page).filter({ has: page.getByRole('rowheader', { name, exact: true }) });
const control = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const metric = (page: Page, title: string) => page.locator('.metric').filter({ has: page.getByRole('heading', { name: title, exact: true }) });

async function assertMetric(page: Page, title: string, text: string) {
  await metric(page, title).getByText(text, { exact: true }).waitFor();
}

async function assertPeriod(page: Page, days: number, exposure: number) {
  assert.equal(await control(page, '近 ' + days + ' 天').getAttribute('aria-pressed'), 'true');
  await assertMetric(page, '卡片曝光', exposure + ' 次');
  const times = await page.getByTestId('author-stats-range').locator('time').evaluateAll(nodes => nodes.map(node => node.getAttribute('datetime')!));
  assert.equal(Date.parse(times[1]) - Date.parse(times[0]), days * dayMs);
}

async function verifyRowCounts(row: Locator, values: number[]) {
  const cells = (await row.locator('td').allTextContents()).slice(0, 4);
  assert.deepEqual(cells.map(cell => Number(cell.trim().match(/\d+$/)?.[0])), values);
}

try {
  const settings = h.config.analytics!;
  const owner = await h.login('fixture-admin');
  const member = await h.login('fixture-member');
  const apps: Awaited<ReturnType<typeof seedTagCatalog>>[] = [];
  for (let index = 1; index <= 16; index++) {
    const app = await seedTagCatalog(h.db, h.config.audience, ['合成统计'], index);
    await h.db.query("INSERT INTO plaza_app_access(app_id,owner_id,scope) VALUES($1,$2,'all')", [app.appId, owner.user.id]);
    apps.push(app);
  }
  const other = await seedTagCatalog(h.db, h.config.audience, ['合成统计'], 17);
  const [first, second] = apps;
  const offline = apps[15];
  await h.db.query("INSERT INTO catalog_app_lifecycle(app_id,status,revision,updated_at) VALUES($1,'offline',1,now())", [offline.appId]);
  const sameSession = randomUUID();
  async function record(target: typeof first, name: string, ageHours = 1, attributes = {}, heat = false, session = sameSession) {
    const at = new Date(Date.now() - ageHours * 3_600_000).toISOString();
    await h.db.query(`INSERT INTO analytics_events(event_id,event_name,occurred_at,received_at,effective_at,clock_adjusted,
      environment,site_instance_id,identity_scope,session_id,view_id,app_id,snapshot_id,heat_counted,attributes)
      VALUES($1,$2,$3,$3,$3,false,$4,$5,'session_only',$6,$7,$8,$9,$10,$11::jsonb)`,
    [randomUUID(), name, at, settings.environment, settings.siteInstanceId, session, randomUUID(),
      target.appId, target.snapshotId, heat, JSON.stringify({ pageContext: 'catalog', ...attributes })]);
  }
  await record(first, 'app_card_exposed');
  await record(second, 'app_card_exposed');
  await record(second, 'app_card_exposed');
  await record(second, 'app_card_exposed');
  await record(first, 'app_card_exposed', 14 * 24);
  await record(first, 'app_card_exposed', 60 * 24);
  await record(first, 'app_detail_viewed');
  await record(second, 'app_detail_viewed');
  await record(offline, 'app_detail_viewed');
  await record(first, 'app_entry_clicked', 2, { entryKind: 'web' }, true);
  await record(first, 'app_entry_clicked', 1, { entryKind: 'web' }, true);
  await record(second, 'prompt_copy_result', 1, { promptPurpose: 'usage', result: 'success' }, true);
  await record(offline, 'app_share_link_copied');

  const memberPage = await authorPage('fixture-member');
  await memberPage.goto(path);
  await memberPage.getByText('你还没有负责或维护的应用').waitFor();
  assert.equal(await rows(memberPage).count(), 0);
  assert.equal(await memberPage.getByRole('link', { name: '前往目录分享应用' }).getAttribute('href'), '/plaza/?discover=catalog');
  await h.db.query("INSERT INTO plaza_app_access(app_id,owner_id,scope) VALUES($1,$2,'all')", [other.appId, member.user.id]);
  await control(memberPage, '刷新').click();
  await memberPage.getByText('所选区间暂无互动记录，可切换统计时段或查看下方应用明细。').waitFor();
  await memberPage.getByText('所选区间暂无详情会话或使用意向。').waitFor();
  await rowFor(memberPage, other.source.name).waitFor();
  await verifyRowCounts(rowFor(memberPage, other.source.name), [0, 0, 0, 0]);
  assert.equal(await rows(memberPage).count(), 1);
  await record(other, 'app_share_link_copied', 1, {}, false, randomUUID());
  await record(other, 'app_detail_viewed', 1, {}, false, randomUUID());
  await control(memberPage, '刷新').click();
  await assertMetric(memberPage, '查看详情会话', '1 次');
  assert.equal(await rows(memberPage).count(), 1, 'members cannot read apps they can only browse');
  await memberPage.close();

  const page = await authorPage('fixture-admin');
  let status = 503;
  const failure = '合成统计请求暂时失败';
  const failStats = () => page.route(statsRoute, route => route.fulfill({
    status, json: { error: { code: 'FIXTURE_ERROR', message: failure } },
  }));
  await failStats();
  await page.goto(path);
  const alert = page.getByRole('alert').filter({ hasText: failure });
  await alert.waitFor();
  assert.equal(await page.locator('.metrics').count(), 0, 'initial failures show no assumed zero values');
  await page.unroute(statsRoute);
  await control(page, '重试').click();
  await assertPeriod(page, 30, 5);
  await assertMetric(page, '我管理的应用', '16 个');
  await assertMetric(page, '查看详情会话', '1 次');
  await assertMetric(page, '使用意向与分享', '3 次使用意向');
  await metric(page, '使用意向与分享').getByText('分享链接复制 1 次').waitFor();
  await page.getByRole('img', { name: '详情会话与使用意向的日趋势折线图' }).waitFor();
  assert.equal(await rows(page).count(), 10);

  await control(page, '近 7 天').click();
  await assertPeriod(page, 7, 4);
  await control(page, '近 90 天').click();
  await assertPeriod(page, 90, 6);
  await control(page, '近 30 天').click();
  await assertPeriod(page, 30, 5);

  await page.getByLabel('对比指标').selectOption('shares');
  await page.locator('.ranking').getByText(offline.source.name, { exact: true }).waitFor();
  await page.getByLabel('对比指标').selectOption('exposed');
  assert.equal(await page.locator('.ranking li').first().locator('.rank-row span').innerText(), second.source.name);
  await control(page, '有使用意向').click();
  assert.equal(await rows(page).count(), 2);
  assert.match(await rows(page).first().innerText(), /DocPilot 文档助手 1\s/);
  assert.equal(await rowFor(page, first.source.name).getByRole('link', { name: '查看详情：' + first.source.name }).getAttribute('href'), '/plaza/?app=' + first.appId);
  await control(page, '全部').click();
  await page.getByLabel('排序').selectOption('exposed');
  assert.equal(await rows(page).first().getByRole('rowheader').innerText(), second.source.name);
  await page.getByLabel('排序').selectOption('name');
  const nextPage = page.locator('.pagination .btn-next');
  await nextPage.click();
  assert.equal(await rows(page).count(), 6);
  assert.equal(await rows(page).first().getByRole('rowheader').innerText(), apps[10].source.name);
  const nameFilter = page.getByRole('textbox', { name: '应用名称' });
  await nameFilter.fill(apps[2].source.name);
  await rowFor(page, apps[2].source.name).waitFor();
  assert.equal(await rows(page).count(), 1, 'changing the search goes back to page one');
  await nameFilter.fill(other.source.name);
  await page.getByText('没有符合当前条件的应用。').waitFor();
  await control(page, '清除筛选').click();
  await control(page, '查看零曝光应用（14）').click();
  assert.equal(await control(page, '零曝光').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'author-details-title');
  await control(page, '已下架').click();
  const offlineRow = rows(page).filter({ hasText: offline.source.name });
  await offlineRow.getByText('已下架 · 保留历史').waitFor();
  await verifyRowCounts(offlineRow, [0, 1, 0, 1]);
  await offlineRow.getByRole('button', { name: '查看详情：' + offline.source.name }).click();
  await page.getByRole('dialog').getByTestId('app-detail').getByText(offline.source.name, { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });

  await page.setViewportSize({ width: 390, height: 844 });
  await control(page, '全部').click();
  const firstRow = rowFor(page, first.source.name);
  await firstRow.getByText('卡片曝光', { exact: true }).waitFor();
  for (const label of ['详情会话', '使用意向', '分享复制']) await firstRow.getByText(label, { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'mobile document fits the viewport');
  assert.ok(await page.locator('.author-stats').evaluate(node => node.scrollWidth <= node.clientWidth), 'mobile metrics and cards fit the scroll pane');
  await verifyRowCounts(firstRow, [2, 1, 2, 0]);
  await page.setViewportSize({ width: 1280, height: 820 });

  await failStats();
  await control(page, '刷新').click();
  await alert.waitFor();
  await page.getByText('仍显示上次成功读取的结果').waitFor();
  await assertMetric(page, '我管理的应用', '16 个');
  await page.unroute(statsRoute);
  await control(page, '重试').click();
  await alert.waitFor({ state: 'hidden' });
  await assertMetric(page, '我管理的应用', '16 个');
  for (const responseStatus of [403, 401]) {
    status = responseStatus;
    await failStats();
    await control(page, '刷新').click();
    await alert.waitFor();
    assert.equal(await page.locator('.metrics').count(), 0);
    assert.equal(await rows(page).count(), 0);
    await page.unroute(statsRoute);
    await control(page, '重试').click();
    await assertMetric(page, '我管理的应用', '16 个');
  }

  const isStatsRequest = (url: string) => url.includes('/api/access/author-stats?period=30d');
  const lastRead = page.waitForResponse(response => isStatsRequest(response.url()) && response.ok());
  await control(page, '刷新').click();
  const priorStats = await (await lastRead).json();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(statsRoute, async route => {
    await held;
    await route.fulfill({ json: priorStats });
  });
  try {
    const inFlight = page.waitForRequest(request => isStatsRequest(request.url()));
    await control(page, '刷新').click();
    await inFlight;
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('plaza-identity-invalid', {
      detail: { code: 'PORTAL_IDENTITY_INVALID', message: '合成身份已失效' },
    })));
    await page.getByRole('heading', { name: '请先核验天宫身份' }).waitFor();
    assert.equal(await rows(page).count(), 0);
    const restoredResponse = page.waitForResponse(response => isStatsRequest(response.url()));
    release();
    await restoredResponse;
    assert.equal(await page.locator('.metrics').count(), 0, 'the old response cannot restore data after invalidation');
  } finally {
    release();
    await page.unroute(statsRoute);
  }
  await control(page, '使用天宫身份登录').click();
  await assertMetric(page, '我管理的应用', '16 个');

  await page.route(statsRoute, async route => {
    const response = await route.fetch();
    const { period, rangeDays, start, end } = await response.json();
    await route.fulfill({ json: { status: 'unavailable', reason: '统计采集未启用', period, rangeDays, start, end } });
  });
  await control(page, '刷新').click();
  await page.getByRole('heading', { name: '统计采集未启用' }).waitFor();
  assert.equal(await page.locator('.metrics').count(), 0);
  await page.unroute(statsRoute);
  await control(page, '刷新').click();
  await assertMetric(page, '我管理的应用', '16 个');

  await control(page, '退出广场').click();
  await page.getByRole('heading', { name: '请先核验天宫身份' }).waitFor();
  assert.equal(await page.locator('.metrics').count(), 0);
  assert.equal(await rows(page).count(), 0);
  assert.deepEqual(errors, []);

  console.log('PASS: Author stats scope, period/trend, empty states, ranking, filtering/pagination, mobile, retries and identity clearing (synthetic portal).');
} finally {
  await browser.close();
  await h.close();
}
