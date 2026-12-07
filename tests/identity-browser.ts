import { createAppAccessService } from '../server/domain/app-access.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { startIdentityHarness } from './helpers/identity-fixture.js';
import { SHA, DEFAULT_TAG, TOKEN } from './helpers/gitlab-fixture.js';

const h = await startIdentityHarness('/plaza', { analytics: true, superAdminAccount: 'fixture.admin' });
const member = await h.login('fixture-member');
await mkdir('artifacts', { recursive: true });
const candidate = await h.service.submit({ projectId: 1, appKey: 'sample-1', manifestPath: 'ai-app.json', commitSha: SHA, tag: DEFAULT_TAG }, TOKEN, 'identity-preview-synthetic-app');
const registered = await h.service.confirm(candidate.id, candidate.ticket, { revision: candidate.revision, digest: candidate.digest! }, member.user.id);
await createAppAccessService(h.db, h.config.audience).update(member.user.id, registered.appId!, { revision: 1, requestId: crypto.randomUUID(), scope: 'all', memberIds: [], groupIds: [] });
if (process.argv.includes('--serve')) {
  console.log(`Identity preview: ${h.origin}/plaza/fixture/portal`);
  await new Promise(() => {});
}
const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL as any } : {}) });
// Administration entries collapse behind one toggle by default; open it before using them.
async function openAdminEntries(target: any) {
  const toggle = target.getByTestId('rail-admin-toggle');
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
}

async function verifyGroupNavigation() {
  const target = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const toggle = target.getByTestId('rail-admin-toggle');
  const groups = target.getByTestId('rail-groups');
  const groupsHeading = target.getByRole('heading', { name: '成员与小组', exact: true });
  async function assertGroupsActive() {
    await groupsHeading.waitFor();
    await groups.waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await groups.getAttribute('aria-current'), 'page');
  }
  try {
    await target.addInitScript(() => localStorage.setItem('fixture-sky-token', 'fixture-admin'));
    for (const path of ['/', '/admin', '/?space=operations', '/?space=author-stats']) {
      await target.goto(h.origin + '/plaza' + path);
      await toggle.waitFor();
      assert.equal(await target.locator('.plaza-rail').getByRole('link', { name: '应用交接', exact: true }).count(), 0);
      if (path === '/') {
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        assert.ok(await target.locator('.plaza-rail').evaluate(rail => rail.scrollHeight <= rail.clientHeight + 1));
      }
      if (path === '/?space=operations') {
        await target.getByRole('heading', { name: '看见应用的发现与增长', exact: true }).waitFor();
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      }
      await openAdminEntries(target);
      await groups.click();
      await assertGroupsActive();
    }

    await target.goto(h.origin + '/plaza/?space=groups');
    await assertGroupsActive();
    await toggle.click();
    await groups.waitFor({ state: 'hidden' });
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await groups.getAttribute('aria-current'), 'page');
    await toggle.click();
    await assertGroupsActive();
    await target.getByRole('button', { name: '返回应用广场', exact: true }).click();
    await groupsHeading.waitFor({ state: 'hidden' });
    assert.equal(await groups.getAttribute('aria-current'), null);
    assert.equal(new URL(target.url()).searchParams.has('space'), false);

    await groups.click();
    await assertGroupsActive();
    await target.getByTestId('tab-catalog').click();
    await groupsHeading.waitFor({ state: 'hidden' });
    assert.equal(await groups.getAttribute('aria-current'), null);
    assert.equal(await target.getByTestId('tab-catalog').getAttribute('aria-current'), 'page');

    await target.goto(h.origin + '/plaza/?space=transfers');
    await target.getByRole('heading', { name: '应用交接', exact: true }).waitFor();
    assert.equal(await target.getByRole('link', { name: '我的应用', exact: true }).getAttribute('aria-current'), 'page');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  } finally {
    await target.close();
  }

  const unauthorized = await browser.newPage();
  try {
    await unauthorized.addInitScript(() => localStorage.setItem('fixture-sky-token', 'fixture-member'));
    await unauthorized.goto(h.origin + '/plaza/?space=groups');
    await unauthorized.getByText('当前身份没有成员与小组管理权限。').waitFor();
    assert.equal(await unauthorized.getByTestId('rail-groups').count(), 0);
    await unauthorized.getByTestId('tab-catalog').click();
    await unauthorized.getByText('当前身份没有成员与小组管理权限。').waitFor({ state: 'hidden' });
  } finally {
    await unauthorized.close();
  }

  const signedOut = await browser.newPage();
  try {
    await signedOut.goto(h.origin + '/plaza/?space=groups');
    const login = signedOut.getByRole('button', { name: '使用天宫身份登录', exact: true });
    await signedOut.getByText('请核验天宫身份后访问成员与小组。').waitFor();
    await signedOut.evaluate(() => localStorage.setItem('fixture-sky-token', 'fixture-admin'));
    await login.click();
    const heading = signedOut.getByRole('heading', { name: '成员与小组', exact: true });
    await heading.waitFor();
    await signedOut.getByRole('button', { name: '返回应用广场', exact: true }).click();
    await signedOut.getByRole('button', { name: '退出广场', exact: true }).click();
    await login.click();
    await signedOut.getByRole('button', { name: '退出广场', exact: true }).waitFor();
    assert.equal(await heading.count(), 0);
  } finally {
    await signedOut.close();
  }
}
const errors: string[] = [];
const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
await page.addInitScript({ content: `(() => {
  const NativeObserver = window.ResizeObserver;
  const records = []; window.__plazaResizeAudit = records;
  window.ResizeObserver = class extends NativeObserver {
    constructor(callback) { super(callback); this.audit = { directory: false, disconnected: false }; records.push(this.audit); }
    observe(target, options) { this.audit.directory ||= target.matches('.directory-main,.catalog-section,.tag-filter-row'); this.audit.disconnected = false; super.observe(target, options); }
    disconnect() { this.audit.disconnected = true; super.disconnect(); }
  };
  const nativeFetch = window.fetch.bind(window);
  const reads = []; window.__plazaCatalogReads = reads;
  window.fetch = (input, options) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
    if (!url.pathname.endsWith('/api/apps')) return nativeFetch(input, options);
    const read = { finished: false }; reads.push(read);
    return nativeFetch(input, options).then(response => {
      const json = response.json.bind(response);
      response.json = (...args) => json(...args).finally(() => { read.finished = true; });
      return response;
    }, error => { read.finished = true; throw error; });
  };
})();` });
const analyticsPortalTokens: (string | undefined)[] = [];
let observedFailureEvents = 0;
page.on('request', request => {
  if (new URL(request.url()).pathname.endsWith('/api/analytics/events')) {
    analyticsPortalTokens.push(request.headers()['x-plaza-portal-token']);
    if (request.postDataJSON()?.eventName === 'portal_operation_failed') observedFailureEvents++;
  }
});
page.on('pageerror', error => errors.push(error.message));
try {
  await verifyGroupNavigation();
  await page.goto(`${h.origin}/plaza/fixture/portal`);
  const anonymousAnalytics = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/api/analytics/events'));
  await page.getByRole('button', { name: '以访客进入' }).click();
  await page.getByText('访客浏览', { exact: true }).waitFor();
  await anonymousAnalytics;
  assert.ok(analyticsPortalTokens.length > 0 && analyticsPortalTokens.filter(token => token !== undefined).length === 0, 'anonymous analytics omits the portal token');
  await page.getByRole('button', { name: '登录后收藏', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '未检测到天宫登录状态' }).waitFor();
  await page.goto(`${h.origin}/plaza/fixture/portal`);
  let failedFavoriteRead = false;
  const favoriteReadSteps: string[] = [];
  page.on('request', request => { if (request.method() === 'PUT' && new URL(request.url()).pathname.includes('/api/personal/favorites/')) favoriteReadSteps.push('save'); });
  await page.route('**/api/personal/favorite-ids', route => {
    favoriteReadSteps.push('ids');
    if (!failedFavoriteRead) { failedFavoriteRead = true; return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: '收藏状态暂不可用' } }) }); }
    return route.continue();
  });
  await page.getByRole('button', { name: '以测试名册管理员进入' }).click();
  const adminToggle = page.getByTestId('rail-admin-toggle');
  assert.equal(await adminToggle.getAttribute('aria-expanded'), 'false', 'the administration section stays collapsed by default');
  await openAdminEntries(page);
  assert.equal(await adminToggle.getAttribute('aria-expanded'), 'true', 'one click expands the merged administration entries');
  await page.getByRole('button', { name: '成员与小组' }).waitFor();
  const retryFavorite = page.getByRole('button', { name: '收藏状态读取失败，点击重试', exact: true });
  await retryFavorite.waitFor();
  assert.equal(await retryFavorite.isEnabled(), true, 'the star offers a local retry after a failed read');
  assert.deepEqual(favoriteReadSteps, ['ids'], 'the guest intent remains pending until favorite status is known');
  await retryFavorite.click();
  await page.getByRole('button', { name: '取消收藏', exact: true }).waitFor();
  assert.deepEqual(favoriteReadSteps, ['ids', 'ids', 'save'], 'successful status retry precedes the single favorite write');
  await adminToggle.click();
  await page.setViewportSize({ width: 1280, height: 720 });
  assert.equal(await page.evaluate(() => { const rail = document.querySelector('.plaza-rail') as HTMLElement; return rail.scrollHeight <= rail.clientHeight + 1; }), true, 'the merged rail fits a 720px viewport without a scrollbar');
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.unroute('**/api/personal/favorite-ids');
  for (let attempt = 0; attempt < 30 && !analyticsPortalTokens.includes('fixture-admin'); attempt++) await page.waitForTimeout(100);
  assert.ok(analyticsPortalTokens.includes('fixture-admin'), 'verified identity analytics carries the portal token');
  await page.route('**/api/auth/me', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'IDENTITY_UNAVAILABLE', message: '身份服务暂不可用' } }) }));
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await page.getByRole('alert').filter({ hasText: '身份服务暂不可用' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '退出广场', exact: true }).count(), 1, 'upstream outage does not sign the user out');
  await page.unroute('**/api/auth/me');
  await page.route('**/api/auth/me', route => route.abort('failed'));
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await page.getByRole('alert').filter({ hasText: '暂时无法连接应用广场服务' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '退出广场', exact: true }).count(), 1, 'network failure preserves the verified session');
  await page.unroute('**/api/auth/me');
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await page.getByRole('alert').filter({ hasText: '暂时无法连接应用广场服务' }).waitFor({ state: 'hidden' });
  await page.getByTestId('app-card').waitFor();
  let releaseCatalog: (() => void) | undefined;
  const catalogGate = new Promise<void>(resolve => { releaseCatalog = resolve; });
  await page.route('**/api/apps?*', async route => { await catalogGate; await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: '目录服务暂不可用' } }) }); });
  const refreshingCatalog = page.waitForRequest('**/api/apps?*');
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await refreshingCatalog;
  assert.equal(await page.getByTestId('app-card').count(), 1, 'focus refresh retains the catalog cards');
  releaseCatalog!();
  await page.getByRole('alert').filter({ hasText: '目录服务暂不可用' }).waitFor();
  assert.equal(await page.getByTestId('app-card').count(), 1, 'catalog service failure retains the last successful results');
  await page.unroute('**/api/apps?*');
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '目录服务暂不可用' }).waitFor({ state: 'hidden' });
  await page.getByTestId('tab-random').click();
  await page.getByTestId('wheel-current').waitFor();
  await page.route(`**/api/apps/${registered.appId}`, route => route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: { code: 'LOGIN_REQUIRED', message: '轮盘身份核验已失效' } }) }));
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await page.getByRole('alert').filter({ hasText: '轮盘身份核验已失效' }).waitFor();
  assert.equal(await page.getByTestId('catalog-wheel').count(), 0, 'confirmed authorization loss removes the previous random batch');
  await page.unroute(`**/api/apps/${registered.appId}`);
  await page.getByTestId('random-refresh').click();
  await page.getByTestId('wheel-current').waitFor();
  await page.getByTestId('tab-catalog').click();
  await page.getByRole('button', { name: '取消收藏', exact: true }).waitFor();
  assert.equal(page.context().pages().length, 1, 'a favorite never opens a primary-entry window');
  await page.reload();
  await page.getByRole('button', { name: '取消收藏', exact: true }).waitFor();
  await page.getByRole('button', { name: '我的收藏', exact: true }).click();
  await page.getByRole('heading', { name: '我的收藏', exact: true }).waitFor();
  await page.locator('.personal-grid [data-testid="app-card"]').waitFor();
  let releaseFavorites: (() => void) | undefined;
  const favoritesGate = new Promise<void>(resolve => { releaseFavorites = resolve; });
  await page.route('**/api/personal/favorites?*', async route => {
    await favoritesGate;
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: '收藏服务暂不可用' } }) });
  });
  const refreshingFavorites = page.waitForRequest('**/api/personal/favorites?*');
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await refreshingFavorites;
  assert.equal(await page.locator('.personal-grid [data-testid="app-card"]').count(), 1, 'focus refresh retains the saved grid');
  await page.getByText('正在更新收藏…', { exact: true }).waitFor();
  releaseFavorites!();
  await page.getByRole('alert').filter({ hasText: '收藏服务暂不可用' }).waitFor();
  assert.equal(await page.locator('.personal-grid [data-testid="app-card"]').count(), 1, 'failed refresh retains the saved grid');
  await page.unroute('**/api/personal/favorites?*');
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '收藏服务暂不可用' }).waitFor({ state: 'hidden' });
  await page.screenshot({ path: 'artifacts/personal-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'personal page does not overflow horizontally');
  await page.screenshot({ path: 'artifacts/personal-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.getByRole('button', { name: /查看 .* 详情/ }).click();
  await page.getByRole('button', { name: '← 返回我的收藏', exact: true }).waitFor();
  await page.getByTestId('use-agent').click();
  await page.getByTestId('agent-instruction-content').waitFor();
  await page.locator('.instruction-markdown').waitFor();
  const beforeFocus = await page.getByTestId('agent-instruction-content').innerText();
  let releaseDetail: (() => void) | undefined;
  const detailGate = new Promise<void>(resolve => { releaseDetail = resolve; });
  await page.route(`**/api/apps/${registered.appId}`, async route => { await detailGate; await route.continue(); }, { times: 1 });
  const refreshingDetail = page.waitForRequest(`**/api/apps/${registered.appId}`);
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await refreshingDetail;
  assert.equal(await page.getByTestId('app-detail').count(), 1, 'background permission check keeps the detail');
  assert.equal(await page.getByTestId('agent-instruction-content').innerText(), beforeFocus, 'focus preserves the active Agent instructions');
  const refreshedDetail = page.waitForResponse(`**/api/apps/${registered.appId}`);
  releaseDetail!();
  await refreshedDetail;
  await page.keyboard.press('Escape');
  await page.getByTestId('agent-instruction-dialog').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '← 返回我的收藏', exact: true }).click();
  await page.getByRole('heading', { name: '我的收藏', exact: true }).waitFor();
  await page.getByRole('button', { name: '返回应用广场', exact: true }).click();
  await page.goto(`${h.origin}/plaza/admin`);
  await page.getByRole('button', { name: '我的收藏', exact: true }).click();
  await page.getByRole('heading', { name: '我的收藏', exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/plaza/', 'personal navigation leaves the legacy management surface');
  await page.getByTestId('tab-random').click();
  await page.getByTestId('wheel-current').waitFor();
  const favoritesRandomUrl = new URL(page.url());
  assert.equal(favoritesRandomUrl.searchParams.has('space'), false, 'wheel navigation from favorites clears the favorites parameter');
  assert.equal(favoritesRandomUrl.searchParams.get('discover'), 'random', 'wheel navigation from favorites stays refreshable as the wheel');
  await page.reload();
  await page.getByTestId('wheel-current').waitFor();
  await page.getByTestId('tab-catalog').click();
  await page.getByTestId('app-card').first().waitFor();
  assert.equal(new URL(page.url()).searchParams.has('space'), false, 'the refreshed wheel does not fall back to favorites');
  await openAdminEntries(page);
  await page.getByRole('button', { name: '成员与小组' }).click();
  await page.getByText('暂无小组。', { exact: true }).waitFor();
  await page.getByRole('button', { name: '新建小组', exact: true }).click();
  const creationRequests: string[] = [];
  await page.route('**/api/identity/groups', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    creationRequests.push(route.request().postData()!);
    if (creationRequests.length === 1) { await route.fetch(); await route.abort('failed'); }
    else await route.continue();
  });
  await page.getByRole('textbox', { name: '小组名称' }).fill('浏览器验证小组');
  await page.locator('#group-members').click();
  await page.getByRole('option', { name: '测试普通成员（fixture.member）' }).click();
  await page.keyboard.press('Escape');
  await page.getByText('保存后成员：测试普通成员（fixture.member）', { exact: true }).waitFor();
  await page.getByRole('button', { name: '确认保存小组' }).click();
  await page.getByRole('alert').filter({ hasText: '保存结果尚未确认' }).waitFor();
  await page.getByRole('button', { name: '确认保存小组' }).click();
  await page.getByRole('button', { name: '编辑 浏览器验证小组', exact: true }).waitFor();
  assert.equal(creationRequests.length, 2);
  assert.equal(creationRequests[0], creationRequests[1], 'uncertain creation reuses the exact request');
  const stored = (await h.db.query('SELECT * FROM plaza_group_members')).rows;
  assert.equal(stored.length, 1); assert.equal(stored[0].user_id, member.user.id);
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.screenshot({ path: 'artifacts/identity-groups.png', fullPage: true });
  await page.getByRole('button', { name: '返回应用广场' }).click();
  const oldObserverCount = await page.evaluate(() => (window as any).__plazaResizeAudit.length);
  const oldReadIndex = await page.evaluate(() => (window as any).__plazaCatalogReads.length);
  const priorFailureRequests = observedFailureEvents;
  const priorFailures = Number((await h.db.query("SELECT count(*) AS n FROM analytics_events WHERE event_name='portal_operation_failed'")).rows[0].n);
  let releaseOldCatalog: (() => void) | undefined, catalogPrepared: (() => void) | undefined;
  const oldCatalogGate = new Promise<void>(resolve => { releaseOldCatalog = resolve; });
  const preparedCatalog = new Promise<void>(resolve => { catalogPrepared = resolve; });
  let heldCatalog = false;
  await page.route('**/api/apps?*', async route => {
    if (heldCatalog) return route.continue();
    heldCatalog = true;
    const response = await route.fetch(); catalogPrepared!();
    await oldCatalogGate; await route.fulfill({ response });
  });
  const oldCatalogRequest = page.waitForRequest('**/api/apps?*');
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  const heldRequest = await oldCatalogRequest; await preparedCatalog;
  await page.getByRole('button', { name: '退出广场' }).click();
  await page.getByText('访客浏览', { exact: true }).waitFor();
  await page.getByTestId('app-card').waitFor();
  const activeOldObservers = await page.evaluate(count => (window as any).__plazaResizeAudit.slice(0, count).filter((item: any) => item.directory && !item.disconnected).length, oldObserverCount);
  assert.equal(activeOldObservers, 0, 'all observers for the old directory disconnect on identity remount');
  const oldCatalogResponse = page.waitForResponse(response => response.url() === heldRequest.url());
  releaseOldCatalog!(); await (await oldCatalogResponse).finished();
  await page.waitForFunction((index: number) => (window as any).__plazaCatalogReads[index]?.finished, oldReadIndex);
  await page.unroute('**/api/apps?*');
  assert.equal(observedFailureEvents, priorFailureRequests, 'the unmounted component sends no stale failure event after consuming its response');
  assert.equal(Number((await h.db.query("SELECT count(*) AS n FROM analytics_events WHERE event_name='portal_operation_failed'")).rows[0].n), priorFailures, 'a response to an unmounted directory produces no failure telemetry');
  await page.reload();
  await page.getByRole('button', { name: '使用天宫身份登录' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '成员与小组' }).count(), 0, 'explicit logout survives reload');
  await page.getByRole('button', { name: '使用天宫身份登录' }).click();
  await openAdminEntries(page);
  await page.getByRole('button', { name: '成员与小组' }).waitFor();
  await page.evaluate(() => localStorage.setItem('fixture-sky-token', 'fixture-member'));
  await page.reload();
  await page.getByRole('button', { name: '确认切换为天宫当前账号' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '成员与小组' }).count(), 0);
  await page.getByRole('button', { name: '确认切换为天宫当前账号' }).click();
  await page.getByText('测试普通成员', { exact: false }).waitFor();
  await page.getByRole('button', { name: '我的收藏', exact: true }).click();
  await page.getByRole('heading', { name: '还没有收藏', exact: true }).waitFor();
  await page.getByRole('button', { name: '返回应用广场', exact: true }).click();
  const forbidden = await page.evaluate(async () => {
    const response = await fetch('/plaza/api/identity/groups', { headers: { 'X-Plaza-Portal-Token': 'fixture-member' } });
    return response.status;
  });
  assert.equal(forbidden, 403);
  await page.getByRole('button', { name: '退出广场' }).click();
  await page.getByText('访客浏览', { exact: true }).waitFor();
  const analyticsCountAfterLogout = analyticsPortalTokens.length;
  await page.reload();
  await page.getByRole('button', { name: '使用天宫身份登录' }).waitFor();
  for (let attempt = 0; attempt < 30 && analyticsPortalTokens.length === analyticsCountAfterLogout; attempt++) await page.waitForTimeout(100);
  assert.ok(analyticsPortalTokens.length > analyticsCountAfterLogout, 'the post-logout page still emits anonymous analytics');
  assert.ok(analyticsPortalTokens.slice(analyticsCountAfterLogout).every(token => token === undefined), 'explicit logout stops identity headers even while the portal token remains in storage');
  await page.evaluate(() => localStorage.setItem('fixture-sky-token', 'fixture-admin'));
  await page.getByRole('button', { name: '使用天宫身份登录' }).click();
  await openAdminEntries(page);
  await page.getByRole('button', { name: '成员与小组' }).click();
  await page.getByRole('button', { name: '编辑 浏览器验证小组' }).waitFor();
  await page.setViewportSize({ width: 568, height: 280 });
  const logoutInShort = await page.getByRole('button', { name: '退出广场', exact: true }).evaluate(button => {
    const box = button.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight && box.right <= innerWidth;
  });
  assert.equal(logoutInShort, true, 'a signed-in short landscape keeps the logout action inside the viewport');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '编辑 浏览器验证小组', exact: true }).click();
  await page.getByRole('dialog', { name: '编辑小组', exact: true }).waitFor();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  h.users['fixture-admin'].enabled = false;
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await page.getByText('访客浏览', { exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: '成员与小组' }).count(), 0, 'disabled identity clears private group view');
  await page.setViewportSize({ width: 568, height: 280 });
  const signInInShort = await page.getByRole('button', { name: '使用天宫身份登录', exact: true }).evaluate(button => {
    const box = button.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight && box.right <= innerWidth;
  });
  assert.equal(signInInShort, true, 'a guest short landscape keeps the sign-in action inside the viewport');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'artifacts/identity-mobile.png', fullPage: true });
  assert.deepEqual(errors, []);
  const usage = (await h.db.query("SELECT count(*) AS n FROM analytics_events WHERE event_name='app_entry_clicked'")).rows[0].n;
  assert.equal(usage, 1, 'only the deliberate Agent-entry click counts; favorite interactions add no usage');
  await writeFile('artifacts/identity-browser.json', JSON.stringify({ status: 'PASS', checks: ['administration rail group navigation and legacy transfer route', 'prefixed anonymous directory and analytics', 'Tiangong sign-in', 'guest favorite intent', 'persisted personal favorites', 'favorite detail return', 'account isolation', 'inline group impact and uncertain-result retry', 'logout suppression', 'explicit account switch', 'direct authorization denial', 'disabled identity removes private content', 'short landscape identity actions', 'mobile layout'], errors }, null, 2));
  console.log('PASS: Tiangong identity, personal favorites and local groups browser flow (synthetic portal).');
} catch (error) {
  await page.screenshot({ path: 'artifacts/identity-failure.png', fullPage: true });
  console.error({ url: page.url(), text: await page.locator('body').innerText(), errors });
  throw error;
} finally { await browser.close(); await h.close(); }
