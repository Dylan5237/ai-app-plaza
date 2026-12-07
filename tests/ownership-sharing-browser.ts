import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromium, type Page } from 'playwright';
import { startIdentityHarness } from './helpers/identity-fixture.js';
import { seedTagCatalog } from './helpers/tag-catalog.js';
import { DEFAULT_TAG, SHA, TOKEN } from './helpers/gitlab-fixture.js';

const h = await startIdentityHarness('/plaza', { analytics: true, superAdminAccount: 'fixture.admin' });
const admin = await h.login('fixture-admin'), member = await h.login('fixture-member');
const target = await seedTagCatalog(h.db, h.config.audience, ['受限标签']);
await seedTagCatalog(h.db, h.config.audience, ['公开标签'], 2);
const groupId = randomUUID();
await h.db.query('INSERT INTO plaza_groups(id,name) VALUES($1,$2)', [groupId, '浏览器分享小组']);
await h.db.query('INSERT INTO plaza_group_members(group_id,user_id) VALUES($1,$2)', [groupId, member.user.id]);
await mkdir('artifacts', { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL as any } : {}) });
const adminContext = await browser.newContext({ viewport: { width: 1440, height: 960 } });
const memberContext = await browser.newContext({ viewport: { width: 1366, height: 900 } });
const page = await adminContext.newPage(), receiver = await memberContext.newPage();
const errors: string[] = [];
for (const surface of [page, receiver]) surface.on('pageerror', error => errors.push(error.message));
const memberLabel = '测试普通成员（fixture.member）', adminLabel = '测试名册管理员（fixture.admin）';
async function select(surface: Page, name: string, option: string) {
  const combobox = surface.getByRole('combobox', { name, exact: true });
  await combobox.press('ArrowDown');
  const controlsId = await combobox.getAttribute('aria-controls');
  const scope = controlsId ? surface.locator(`[id="${controlsId}"]`) : surface;
  await scope.getByRole('option', { name: option, exact: true }).click();
  if (await combobox.getAttribute('aria-expanded') === 'true') {
    await surface.keyboard.press('Escape');
  }
}
async function login(surface: Page, button: string) {
  await surface.goto(`${h.origin}/plaza/fixture/portal`);  await surface.getByRole('button', { name: button, exact: true }).click();
  await surface.getByRole('link', { name: '我的应用', exact: true }).waitFor();
}
async function role(value: string) {
  const row = page.getByRole('row').filter({ hasText: memberLabel });
  await row.getByRole('button', { name: '调整角色', exact: true }).click();
  await select(page, '平台角色', value);
  await page.getByRole('button', { name: '确认更改角色', exact: true }).click();
  await page.getByRole('dialog', { name: '调整平台角色', exact: true }).waitFor({ state: 'hidden' });
  await row.getByRole('cell', { name: value, exact: true }).waitFor();
}
// Administration entries collapse behind one toggle by default; open it before using them.
async function openAdminEntries() {
  const toggle = page.getByTestId('rail-admin-toggle');
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
}
try {
  await login(page, '以测试名册管理员进入');
  await page.getByText('超级管理员 · 天宫身份', { exact: true }).waitFor();
  await openAdminEntries();
  await page.getByRole('link', { name: '应用负责人', exact: true }).click();
  await page.getByRole('heading', { name: '应用负责人', exact: true }).waitFor();
  const appRow = page.getByRole('row').filter({ hasText: target.source.name });
  await appRow.getByRole('button', { name: '指定负责人', exact: true }).click();
  await select(page, '应用负责人', adminLabel);
  const assignDialog = page.getByRole('dialog', { name: '指定应用负责人', exact: true });
  assert.equal(await assignDialog.getByRole('textbox').count(), 0, 'assigning an owner no longer asks for a written justification');
  assert.equal(await assignDialog.getByRole('checkbox').count(), 0, 'assigning an owner no longer asks for an authorization checkbox');
  let adoptionAttempts = 0;
  await page.route(`**/api/access/apps/${target.appId}/adopt`, route => {
    adoptionAttempts++;
    if (adoptionAttempts === 1) return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'ACCESS_REVISION_CONFLICT', message: '归属或权限已变化，请重新读取后核对。' } }) });
    return route.continue();
  });
  await page.getByRole('button', { name: '确认指定负责人', exact: true }).click();
  const governanceDialog = page.getByRole('dialog', { name: '指定应用负责人', exact: true });
  await governanceDialog.getByRole('alert').filter({ hasText: '填写内容已保留' }).waitFor();
  assert.ok((await governanceDialog.locator('.el-select__selection').innerText()).includes(adminLabel), 'the chosen owner survives the conflict');
  assert.equal(await governanceDialog.getByRole('button', { name: '确认指定负责人', exact: true }).isDisabled(), true, 'a stale form requires an explicit refresh');
  await governanceDialog.getByRole('button', { name: '刷新记录并保留填写', exact: true }).click();
  await governanceDialog.getByText('记录已刷新。填写内容已保留，请核对后重新确认。', { exact: true }).waitFor();
  assert.ok((await governanceDialog.locator('.el-select__selection').innerText()).includes(adminLabel), 'the chosen owner survives the refresh');
  await governanceDialog.getByRole('button', { name: '确认指定负责人', exact: true }).click();
  await appRow.getByText('已归属', { exact: true }).waitFor();
  await page.unroute(`**/api/access/apps/${target.appId}/adopt`);
  assert.equal(adoptionAttempts, 2);
  assert.equal((await h.service.list()).total, 2, 'adoption preserves original public visibility');
  await page.screenshot({ path: 'artifacts/ownership-governance.png', fullPage: true });
  await page.getByRole('link', { name: '我的应用', exact: true }).click();
  await page.getByRole('row').filter({ hasText: target.source.name }).waitFor();
  await page.setViewportSize({ width: 390, height: 667 });
  const compactManagement = await page.evaluate(() => {
    const body = document.querySelector('.el-table__body-wrapper')?.getBoundingClientRect();
    const footer = document.querySelector('[data-testid="management-pagination"]')?.getBoundingClientRect();
    return { bodyHeight: body?.height ?? 0, footerBottom: footer?.bottom ?? 0, viewport: innerHeight };
  });
  assert.ok(compactManagement.bodyHeight > 0, 'all-menu mobile layout keeps a usable management table body');
  assert.ok(compactManagement.footerBottom <= compactManagement.viewport + 1, 'all-menu mobile layout keeps pagination reachable');
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.getByRole('row').filter({ hasText: target.source.name }).getByRole('button', { name: '归属与权限', exact: true }).click();
  await page.getByRole('dialog', { name: '应用归属与权限', exact: true }).waitFor();
  await select(page, '分享范围', '指定小组');
  await select(page, '指定小组', '浏览器分享小组');
  const focusSharing = page.waitForResponse(response => response.url().endsWith(`/api/access/apps/${target.appId}`));
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await focusSharing;
  await page.locator('.application-access-dialog .el-loading-mask').waitFor({ state: 'hidden' });
  await page.locator('.application-access-dialog .el-form-item').filter({ hasText: '谁可以浏览' }).getByText('指定小组', { exact: true }).waitFor();
  const beforeConflict = Number((await h.db.query('SELECT revision FROM plaza_app_access WHERE app_id=$1', [target.appId])).rows[0].revision);
  await h.db.query('UPDATE plaza_app_access SET revision=revision+1 WHERE app_id=$1', [target.appId]);
  const staleSharing = page.waitForRequest('**/api/access/apps/*/sharing');
  await page.getByRole('button', { name: '确认更改分享范围', exact: true }).click();
  assert.equal((await staleSharing).postDataJSON().revision, beforeConflict);
  await page.getByRole('alert').filter({ hasText: '配置已变化，核对后再次确认' }).waitFor();
  await page.locator('.application-access-dialog .el-loading-mask').waitFor({ state: 'hidden' });
  await page.locator('.application-access-dialog .el-form-item').filter({ hasText: '谁可以浏览' }).getByText('指定小组', { exact: true }).waitFor();
  await page.locator('.application-access-dialog').getByText('浏览器分享小组', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '确认更改分享范围', exact: true }).isEnabled(), true, 'readback preserves the draft and requires another explicit confirmation');
  const sharingBodies: string[] = [];
  await page.route('**/api/access/apps/*/sharing', async route => {
    sharingBodies.push(route.request().postData()!);
    if (sharingBodies.length === 1) { await route.fetch(); await route.abort('failed'); }
    else await route.continue();
  });
  await page.getByRole('button', { name: '确认更改分享范围', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '保存结果尚未确认' }).waitFor();
  const uncertainDialog = page.getByRole('dialog', { name: '应用归属与权限', exact: true });
  assert.equal(await uncertainDialog.getByRole('button', { name: '关闭', exact: true }).isDisabled(), true, 'an unknown result keeps the original request available');
  await page.keyboard.press('Escape');
  assert.equal(await uncertainDialog.isVisible(), true, 'Escape cannot silently discard an unknown request');
  await page.getByRole('button', { name: '核对并重试原操作', exact: true }).click();
  await page.getByText('配置已保存，已回读当前结果。', { exact: true }).waitFor();
  assert.equal(sharingBodies.length, 2); assert.equal(sharingBodies[0], sharingBodies[1]);
  assert.equal(JSON.parse(sharingBodies[0]).revision, beforeConflict + 1, 'the second confirmation uses the fresh revision');
  assert.equal((await h.db.query("SELECT count(*) AS n FROM plaza_access_operations WHERE resource_id=$1 AND action='sharing_changed'", [target.appId])).rows[0].n, 1);
  await page.getByText('维护授权', { exact: true }).click();
  await select(page, '应用维护者', memberLabel);
  await page.getByRole('button', { name: '确认更改维护授权', exact: true }).click();
  await page.getByText('配置已保存，已回读当前结果。', { exact: true }).waitFor();
  await page.locator('.application-access-dialog .el-loading-mask').waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: 'artifacts/ownership-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 960 });

  await login(receiver, '以测试普通成员进入');
  assert.equal(await receiver.getByRole('link', { name: '运营看板', exact: true }).count(), 0);
  await receiver.goto(`${h.origin}/plaza/?app=${target.appId}`);
  await receiver.getByTestId('app-detail').waitFor();
  await h.db.query('DELETE FROM plaza_group_members WHERE group_id=$1', [groupId]);
  await receiver.evaluate(() => dispatchEvent(new Event('focus')));
  await receiver.getByTestId('app-detail').waitFor({ state: 'hidden' });
  await receiver.getByTestId('detail-restricted').filter({ hasText: '当前无法访问此应用' }).waitFor();
  assert.equal((await receiver.locator('body').innerText()).includes(target.source.name), false, 'revoked group access clears displayed private material');
  await receiver.getByRole('link', { name: '我的应用', exact: true }).click();
  await receiver.getByRole('row').filter({ hasText: target.source.name }).getByRole('button', { name: '归属与权限', exact: true }).click();
  await receiver.getByText('当前范围：指定小组。你可维护此应用，归属、分享及委派由负责人调整。', { exact: true }).waitFor();
  assert.equal(await receiver.getByRole('button', { name: '确认更改分享范围', exact: true }).count(), 0);
  await receiver.getByRole('dialog', { name: '应用归属与权限' }).getByRole('button', { name: '关闭', exact: true }).click();
  await receiver.goto(`${h.origin}/plaza/?space=operations`);
  await receiver.getByRole('heading', { name: '当前身份没有此页面权限', exact: true }).waitFor();

  await uncertainDialog.getByRole('button', { name: '关闭', exact: true }).click();
  const ownerTransfer = page.getByTestId(`management-transfer-${target.appId}`);
  const receiverTransfer = receiver.getByTestId(`management-transfer-${target.appId}`);
  const receiverDialog = receiver.getByRole('dialog', { name: '应用归属与权限' });
  const sendTransfer = async () => {
    await select(page, '交接接收人', memberLabel);
    await uncertainDialog.getByRole('button', { name: '确认发起交接', exact: true }).click();
    await uncertainDialog.getByText('交接请求已发送，等待接收人接受。', { exact: true }).waitFor();
    await uncertainDialog.getByText('待确认交接', { exact: true }).waitFor();
  };
  await ownerTransfer.click();
  const receiverCombo = uncertainDialog.getByRole('combobox', { name: '交接接收人' });
  await receiverCombo.focus();
  await page.keyboard.press('Escape');
  await uncertainDialog.waitFor({ state: 'hidden' });
  await ownerTransfer.click();
  await receiverCombo.press('ArrowDown');
  assert.equal(await receiverCombo.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Escape');
  assert.equal(await receiverCombo.getAttribute('aria-expanded'), 'false');
  assert.equal(await uncertainDialog.isVisible(), true);
  await page.keyboard.press('Escape');
  await uncertainDialog.waitFor({ state: 'hidden' });
  await ownerTransfer.click();
  await receiverCombo.press('ArrowDown');
  await page.getByRole('option', { name: memberLabel, exact: true }).click();
  assert.equal(await receiverCombo.getAttribute('aria-expanded'), 'false');
  await page.keyboard.press('Escape');
  await uncertainDialog.waitFor({ state: 'hidden' });
  await ownerTransfer.click();
  await sendTransfer();
  await uncertainDialog.getByRole('button', { name: '取消交接', exact: true }).click();
  const cancelConfirmation = page.getByRole('dialog', { name: '取消负责人交接', exact: true });
  await cancelConfirmation.waitFor();
  assert.match(await cancelConfirmation.innerText(), /取消后负责人.*保持不变.*重新发起/);
  await cancelConfirmation.getByRole('button', { name: '返回', exact: true }).click();
  await cancelConfirmation.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('.application-access-dialog'))), true, 'cancelling sub-confirm keeps focus inside transfer dialog');
  await uncertainDialog.getByRole('button', { name: '取消交接', exact: true }).click();
  await cancelConfirmation.getByRole('button', { name: '确认取消交接', exact: true }).click();
  await uncertainDialog.getByText('交接请求已取消。', { exact: true }).waitFor();
  await sendTransfer();
  await receiver.getByRole('link', { name: '我的应用', exact: true }).click();
  await receiver.getByText('待你接收', { exact: true }).waitFor();
  await receiverTransfer.click();
  await receiverDialog.getByRole('button', { name: '接受负责人职责', exact: true }).waitFor();
  assert.equal(await receiverDialog.getByRole('combobox', { name: '交接接收人' }).count(), 0, 'receivers cannot initiate an owner transfer');
  await receiverDialog.getByRole('button', { name: '拒绝', exact: true }).click();
  await receiverDialog.getByText('已拒绝本次交接。', { exact: true }).waitFor();
  await receiverDialog.getByRole('button', { name: '关闭', exact: true }).click();

  await uncertainDialog.getByText('维护授权', { exact: true }).click();
  await uncertainDialog.locator('.el-tag__close').click();
  await uncertainDialog.getByRole('button', { name: '确认更改维护授权', exact: true }).click();
  await uncertainDialog.getByText('配置已保存，已回读当前结果。', { exact: true }).waitFor();
  await uncertainDialog.getByText('负责人交接', { exact: true }).click();
  await sendTransfer();
  await uncertainDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByText('交接待确认', { exact: true }).waitFor();
  await receiver.goto(`${h.origin}/plaza/?space=transfers`);
  await receiver.getByRole('heading', { name: '应用交接', exact: true }).waitFor();
  await receiver.getByRole('row').filter({ hasText: target.source.name }).getByRole('button', { name: '接受负责人职责', exact: true }).waitFor();
  await receiver.getByRole('link', { name: '回到我的应用' }).click();
  await receiver.waitForURL('**/plaza/admin');
  await receiver.goto(`${h.origin}/plaza/admin#transfers`);
  await receiver.getByTestId('legacy-transfer-hint').waitFor();
  const incoming = receiver.getByTestId('incoming-transfers');
  await incoming.getByText(target.source.name, { exact: true }).waitFor();
  assert.equal(await receiverTransfer.count(), 0, 'a receiver without maintenance sees the request before seeing the application itself');
  await incoming.getByRole('button', { name: '接受负责人职责', exact: true }).click();
  const transferConfirmation = receiver.getByRole('dialog', { name: '接受负责人职责', exact: true });
  await transferConfirmation.waitFor();
  assert.match(await transferConfirmation.innerText(), new RegExp(target.source.name));
  assert.match(await transferConfirmation.innerText(), /测试名册管理员.*→.*测试普通成员/);
  assert.equal((await h.db.query('SELECT owner_id FROM plaza_app_access WHERE app_id=$1', [target.appId])).rows[0].owner_id, admin.user.id, 'opening confirmation does not accept');
  await transferConfirmation.getByRole('button', { name: '返回', exact: true }).click();
  await incoming.getByRole('button', { name: '接受负责人职责', exact: true }).click();
  await receiver.getByRole('button', { name: '确认接受职责', exact: true }).click();
  await receiver.getByText('已接受负责人职责。', { exact: true }).waitFor();
  await receiverTransfer.waitFor();
  await incoming.waitFor({ state: 'hidden' });
  const access = (await h.db.query('SELECT * FROM plaza_app_access WHERE app_id=$1', [target.appId])).rows[0];
  assert.equal(access.owner_id, member.user.id); assert.equal(access.scope, 'groups');
  assert.equal((await h.db.query('SELECT revision FROM catalog_apps WHERE id=$1', [target.appId])).rows[0].revision, 1);
  await page.goto(`${h.origin}/plaza/?app=${target.appId}`);
  await page.getByTestId('detail-restricted').filter({ hasText: '当前无法访问此应用' }).waitFor();
  assert.equal(await page.getByTestId('app-detail').count(), 0, 'super administrator is not a private-content bypass after handoff');

  await openAdminEntries();
  await page.getByRole('link', { name: '管理员配置', exact: true }).click();
  const memberRow = page.getByRole('row').filter({ hasText: memberLabel });
  await memberRow.getByRole('button', { name: '调整角色', exact: true }).click();
  await select(page, '平台角色', '管理员');
  await page.route('**/api/access/administrators', route => route.request().method() === 'PUT' ? route.abort('failed') : route.continue());
  await page.getByRole('button', { name: '确认更改角色', exact: true }).click();
  const roleDialog = page.getByRole('dialog', { name: '调整平台角色', exact: true });
  await roleDialog.getByRole('alert').filter({ hasText: '操作结果尚未确认' }).waitFor();
  await roleDialog.getByRole('button', { name: '取消', exact: true }).click();
  await memberRow.getByRole('button', { name: '调整角色', exact: true }).click();
  await page.getByRole('button', { name: '继续原操作', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: '核对并重试原操作', exact: true }).count(), 1, 'continuing retains the pending request');
  await memberRow.getByRole('button', { name: '调整角色', exact: true }).click();
  await page.getByRole('button', { name: '丢弃并编辑', exact: true }).click();
  await roleDialog.waitFor();
  assert.ok((await roleDialog.locator('.el-select__selection').innerText()).includes('普通成员'), 'explicit discard starts a fresh form');
  assert.equal(await page.getByRole('button', { name: '核对并重试原操作', exact: true }).count(), 0);
  await roleDialog.getByRole('button', { name: '取消', exact: true }).click();
  await page.unroute('**/api/access/administrators');
  await role('管理员');
  await receiver.goto(`${h.origin}/plaza/?space=operations`);
  await receiver.getByRole('heading', { name: '看见应用的发现与增长', exact: true }).waitFor();
  await receiver.getByRole('heading', { name: '应用发现表现', exact: true }).waitFor();
  assert.equal((await receiver.locator('body').innerText()).includes(target.source.name), false);
  await receiver.setViewportSize({ width: 1440, height: 700 });
  const opsScroll = await receiver.evaluate(() => {
    const main = document.querySelector('.ops-dashboard')!;
    main.scrollTop = main.scrollHeight;
    const footnote = document.querySelector('.ops-dashboard .footnote')!.getBoundingClientRect();
    const result = { scrollable: main.scrollHeight > main.clientHeight, reached: main.scrollTop > 0, footnoteBottom: footnote.bottom, viewport: innerHeight };
    main.scrollTop = 0;
    return result;
  });
  assert.equal(opsScroll.scrollable, true, 'operations dashboard scrolls its own content instead of clipping lower panels');
  assert.equal(opsScroll.reached, true);
  assert.ok(opsScroll.footnoteBottom <= opsScroll.viewport + 1, 'the dashboard footnote is reachable by scrolling');
  await receiver.setViewportSize({ width: 1366, height: 900 });
  await receiver.screenshot({ path: 'artifacts/operations-integrated.png', fullPage: true });
  await receiver.setViewportSize({ width: 390, height: 844 });
  assert.equal(await receiver.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await receiver.screenshot({ path: 'artifacts/operations-integrated-mobile.png', fullPage: true });
  await role('普通成员');
  await receiver.evaluate(() => dispatchEvent(new Event('focus')));
  await receiver.getByRole('heading', { name: '当前身份没有此页面权限', exact: true }).waitFor();
  assert.equal(await receiver.getByRole('heading', { name: '应用发现表现', exact: true }).count(), 0);
  assert.equal(await receiver.getByRole('link', { name: '运营看板', exact: true }).count(), 0);
  const forbidden = await receiver.evaluate(async () => (await fetch('/plaza/api/operations/dashboard', {
    headers: { 'X-Plaza-Portal-Token': 'fixture-member', 'X-Plaza-Role': 'super_administrator' },
  })).status);
  assert.equal(forbidden, 403);

  const source = JSON.parse(h.gitlab.state.files.get('ai-app.json')!);
  source.name = '受限包浏览器夹具';
  source.entries.find((entry: any) => entry.kind === 'agent').distribution = { type: 'source', files: ['docs/agent-1.md'] };
  h.gitlab.state.files.set('ai-app.json', JSON.stringify(source));
  const submitted = await h.service.submit({ projectId: 1, appKey: 'sample-1', manifestPath: 'ai-app.json', commitSha: SHA, tag: DEFAULT_TAG }, TOKEN, randomUUID());
  const registered = await h.service.confirm(submitted.id, submitted.ticket, { revision: submitted.revision, digest: submitted.digest! }, admin.user.id);
  const packageApp = await h.service.app(registered.appId!, { viewerId: admin.user.id });
  const pack = packageApp.distributions![0];
  assert.equal((await h.app.inject({ url: new URL(pack.url!).pathname, headers: h.headers() })).statusCode, 404);
  await page.goto(`${h.origin}/plaza/?app=${packageApp.id}`);
  await page.getByTestId('read-full-docs').click();
  let delivered = 0;
  page.on('download', () => delivered++);
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载安装包', exact: true }).click();
  const file = await downloaded;
  assert.equal(createHash('sha256').update(await readFile((await file.path())!)).digest('hex'), pack.sha256);

  let allowResponse!: () => void, requestEntered!: () => void;
  const responseGate = new Promise<void>(resolve => { allowResponse = resolve });
  const entered = new Promise<void>(resolve => { requestEntered = resolve });
  await page.route(pack.url!, async route => {
    const response = await route.fetch(); requestEntered(); await responseGate; await route.fulfill({ response });
  });
  await page.getByRole('button', { name: '下载安装包', exact: true }).click();
  await entered;
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '退出广场', exact: true }).click();
  await page.getByText('访客浏览', { exact: true }).waitFor();
  allowResponse();
  await page.getByText('身份状态已变化，已停止下载。', { exact: true }).waitFor();
  assert.equal(delivered, 1, 'a late package response cannot download after logout');

  const coldAdminContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const coldAdmin = await coldAdminContext.newPage();
  const coldAdminStatuses: Array<{ url: string; status: number }> = [];
  coldAdmin.on('pageerror', error => errors.push(error.message));
  coldAdmin.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (path.includes('/api/management/') || path.includes('/api/access/')) coldAdminStatuses.push({ url: path, status: response.status() });
  });
  try {
    await coldAdmin.goto(`${h.origin}/plaza/fixture/portal`);
    await coldAdmin.evaluate(() => localStorage.setItem('fixture-sky-token', 'fixture-admin'));
    await coldAdmin.goto(`${h.origin}/plaza/admin`);
    await coldAdmin.getByText('超级管理员 · 天宫身份', { exact: true }).waitFor();
    await coldAdmin.getByTestId('management-table').waitFor();
    assert.deepEqual(coldAdminStatuses.filter(item => item.status >= 400), [], 'cold /admin entry waits for identity before loading management lists');
    await coldAdmin.evaluate(() => localStorage.setItem('fixture-sky-token', 'fixture-member'));
    await coldAdmin.goto(`${h.origin}/plaza/admin`);
    await coldAdmin.getByRole('button', { name: '确认切换为天宫当前账号', exact: true }).click();
    await coldAdmin.getByText('测试普通成员').waitFor();
    await coldAdmin.getByTestId('management-table').waitFor();
    assert.deepEqual(coldAdminStatuses.filter(item => item.status >= 400), [], 'switching account on /admin produces zero 401/409 loops on management APIs');
  } finally {
    await coldAdminContext.close();
  }

  const ux007AppIds: string[] = [];
  for (let idx = 10; idx <= 18; idx++) {
    const appId = randomUUID();
    const snapshotId = randomUUID();
    const appManifest = {
      ...target.source,
      appKey: `ux007-app-${idx}`,
      name: `治理分页测试应用-${idx}`,
      projectVersion: `2.${idx}.0`,
    };
    const updatedAt = new Date(Date.UTC(2026, 0, idx)).toISOString();
    await h.db.query(
      `INSERT INTO catalog_apps (id, instance_id, project_id, app_key, revision, created_at, updated_at)
       VALUES ($1, 'fixture-instance', $2, $3, 1, $4, $4)`,
      [appId, String(idx), appManifest.appKey, updatedAt],
    );
    await h.db.query(
      `INSERT INTO published_snapshots (id, app_id, commit_sha, manifest_path, tag, digest, audience, version, manifest, documents, search_text, project_url, source_created_at, created_at)
       VALUES ($1, $2, $3, 'ai-app.json', $4, $5, $6, $7, $8::jsonb, '{}'::jsonb, 'ux007 fixture', 'https://example.invalid/source', $9, $9)`,
      [snapshotId, appId, SHA, `v${appManifest.projectVersion}`, 'e'.repeat(64), h.config.audience, appManifest.projectVersion, JSON.stringify(appManifest), updatedAt],
    );
    await h.db.query('UPDATE catalog_apps SET current_snapshot_id=$2 WHERE id=$1', [appId, snapshotId]);
    if (idx >= 14) {
      await h.db.query(`INSERT INTO catalog_app_lifecycle (app_id, status, revision, updated_at) VALUES ($1, $2, 1, $3)`, [appId, idx === 14 ? 'deleted' : 'published', updatedAt]);
      await h.db.query(`INSERT INTO plaza_app_access (app_id, owner_id, scope) VALUES ($1, $2, 'all')`, [appId, admin.user.id]);
    } else if (idx === 13) {
      await h.db.query(`INSERT INTO catalog_app_lifecycle (app_id, status, revision, updated_at) VALUES ($1, 'offline', 1, $2)`, [appId, updatedAt]);
    }
    ux007AppIds.push(appId);
  }
  for (let idx = 1; idx <= 10; idx++) {
    const uid = randomUUID();
    const padded = String(idx).padStart(2, '0');
    await h.db.query(
      `INSERT INTO plaza_identities (id, source, subject, name, account, verified_at)
       VALUES ($1, 'tiangong', $2, $3, $4, now())`,
      [uid, `92233720368547760${padded}`, `分页成员-${padded}`, `page.user${padded}`],
    );
    if (idx <= 2) {
      await h.db.query(`INSERT INTO plaza_platform_roles (user_id, role, revision) VALUES ($1, 'administrator', 1)`, [uid]);
    }
  }

  const ux007Context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const uxPage = await ux007Context.newPage();
  uxPage.on('pageerror', error => errors.push(error.message));
  try {
    await uxPage.addInitScript(() => localStorage.setItem('fixture-sky-token', 'fixture-admin'));
    await uxPage.goto(`${h.origin}/plaza/?space=governance`);
    await uxPage.getByRole('heading', { name: '应用负责人', exact: true }).waitFor();
    const govSummary = uxPage.getByTestId('governance-summary');
    assert.match(await govSummary.getByRole('button', { name: /全部纳管应用/ }).innerText(), /12/);
    assert.match(await govSummary.getByRole('button', { name: /待指定负责人/ }).innerText(), /5/);
    assert.match(await govSummary.getByRole('button', { name: /已指定负责人/ }).innerText(), /7/);
    const govPagination = uxPage.getByTestId('center-pagination');
    await govPagination.getByText('共 12 项', { exact: true }).waitFor();
    assert.equal(await uxPage.locator('.center-table tbody tr').count(), 10);
    await govPagination.locator('.el-pager li').filter({ hasText: /^\s*2\s*$/ }).click();
    assert.equal(await uxPage.locator('.center-table tbody tr').count(), 2);
    await govPagination.locator('.el-pager li').filter({ hasText: /^\s*1\s*$/ }).click();

    await govSummary.getByRole('button', { name: /待指定负责人/ }).click();
    assert.equal(await govSummary.getByRole('button', { name: /待指定负责人/ }).getAttribute('aria-pressed'), 'true');
    await govPagination.getByText('显示 5 / 共 12 项', { exact: true }).waitFor();
    await select(uxPage, '按上架状态筛选', '已下架');
    await govPagination.getByText('显示 1 / 共 12 项', { exact: true }).waitFor();
    const offlineGovRow = uxPage.getByRole('row').filter({ hasText: '治理分页测试应用-13' });
    await offlineGovRow.getByText('v2.13.0', { exact: true }).waitFor();
    await offlineGovRow.getByText('已下架', { exact: true }).waitFor();
    await offlineGovRow.getByText('未指定', { exact: true }).waitFor();
    await uxPage.getByTestId('center-reset-filters').click();
    await govPagination.getByText('共 12 项', { exact: true }).waitFor();
    await uxPage.getByTestId('center-search-input').fill('v2.14.0');
    await govPagination.getByText('显示 1 / 共 12 项', { exact: true }).waitFor();
    const deletedGovRow = uxPage.getByRole('row').filter({ hasText: '治理分页测试应用-14' });
    await deletedGovRow.getByText('已删除', { exact: true }).waitFor();
    await deletedGovRow.getByText('已归属', { exact: true }).waitFor();
    await uxPage.getByTestId('center-search-input').fill('');
    const assertTableScrollable = async (label: string) => {
      const result = await uxPage.evaluate(() => {
        const container = document.querySelector('.administration-center') as HTMLElement;
        const tableWrap = document.querySelector('.administration-center .center-table') as HTMLElement;
        const footer = document.querySelector('[data-testid="center-pagination"]') as HTMLElement;
        const lastRow = document.querySelector('.administration-center .center-table tbody tr:last-child') as HTMLElement;
        container.scrollTop = container.scrollHeight;
        const r = {
          tableHeight: tableWrap.getBoundingClientRect().height,
          lastRowBottom: lastRow.getBoundingClientRect().bottom,
          footerBottom: footer.getBoundingClientRect().bottom,
          viewportHeight: innerHeight,
          scrollOverflow: document.documentElement.scrollWidth > innerWidth,
        };
        container.scrollTop = 0;
        return r;
      });
      assert.ok(result.tableHeight >= 300, `${label}: table wrapper should not collapse (${result.tableHeight}px)`);
      assert.ok(result.lastRowBottom <= result.viewportHeight + 1, `${label}: last row reachable on scroll`);
      assert.ok(result.footerBottom <= result.viewportHeight + 1, `${label}: footer pagination reachable on scroll`);
      assert.equal(result.scrollOverflow, false, `${label}: no horizontal overflow`);
    };
    await assertTableScrollable('governance 1280x720');
    await uxPage.setViewportSize({ width: 390, height: 844 });
    await assertTableScrollable('governance 390x844');

    await uxPage.setViewportSize({ width: 1280, height: 720 });
    await uxPage.goto(`${h.origin}/plaza/?space=administrators`);
    await uxPage.getByRole('heading', { name: '管理员配置', exact: true }).waitFor();
    const admSummary = uxPage.getByTestId('administrators-summary');
    assert.match(await admSummary.getByRole('button', { name: /平台成员总数/ }).innerText(), /12/);
    assert.match(await admSummary.getByRole('button', { name: /超级管理员/ }).innerText(), /1/);
    assert.match(await admSummary.getByRole('button', { name: /^管理员/ }).innerText(), /2/);
    const admPagination = uxPage.getByTestId('center-pagination');
    await admPagination.getByText('共 12 项', { exact: true }).waitFor();
    assert.equal(await uxPage.locator('.center-table tbody tr').count(), 10);
    await assertTableScrollable('administrators 1280x720');
    await admPagination.locator('.el-pager li').filter({ hasText: /^\s*2\s*$/ }).click();
    assert.equal(await uxPage.locator('.center-table tbody tr').count(), 2);
    await admPagination.locator('.el-pager li').filter({ hasText: /^\s*1\s*$/ }).click();

    await admSummary.getByRole('button', { name: /超级管理员/ }).click();
    assert.equal(await admSummary.getByRole('button', { name: /超级管理员/ }).getAttribute('aria-pressed'), 'true');
    await admPagination.getByText('显示 1 / 共 12 项', { exact: true }).waitFor();
    await select(uxPage, '按平台角色筛选', '普通成员');
    await admPagination.getByText('显示 9 / 共 12 项', { exact: true }).waitFor();
    for (const btn of await admSummary.getByRole('button').all()) {
      assert.equal(await btn.getAttribute('aria-pressed'), 'false', 'member filter clears admin KPI highlight');
    }
    await uxPage.getByTestId('center-search-input').fill('page.user05');
    await admPagination.getByText('显示 1 / 共 12 项', { exact: true }).waitFor();
    await uxPage.getByRole('row').filter({ hasText: '分页成员-05（page.user05）' }).getByText('应用发现与个人应用维护', { exact: true }).waitFor();
    await uxPage.getByTestId('center-reset-filters').click();
    await admPagination.getByText('共 12 项', { exact: true }).waitFor();
    await uxPage.setViewportSize({ width: 390, height: 844 });
    await assertTableScrollable('administrators 390x844');

    // Verify 409 -> refresh (stale green notice) -> 503 preserves retry button & 503 post-save reload keeps existing rows.
    await uxPage.setViewportSize({ width: 1280, height: 720 });
    await uxPage.getByTestId('center-search-input').fill('分页成员');
    await admPagination.getByText('显示 10 / 共 12 项', { exact: true }).waitFor();
    let adminPutAttempts = 0;
    await uxPage.route('**/api/access/administrators', route => {
      if (route.request().method() !== 'PUT') return route.continue();
      adminPutAttempts++;
      if (adminPutAttempts === 1) return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'REVISION_CONFLICT', message: '管理员配置已变化，请刷新核对。' } }) });
      if (adminPutAttempts === 2) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: '保存暂不可用' } }) });
      return route.continue();
    });
    const pagedRow1 = uxPage.getByRole('row').filter({ hasText: '分页成员-01（page.user01）' });
    const pagedRow2 = uxPage.getByRole('row').filter({ hasText: '分页成员-02（page.user02）' });
    await pagedRow1.getByRole('button', { name: '调整角色', exact: true }).click();
    await select(uxPage, '平台角色', '超级管理员');
    const centerRoleDialog = uxPage.getByRole('dialog', { name: '调整平台角色', exact: true });
    await centerRoleDialog.getByRole('button', { name: '确认更改角色', exact: true }).click();
    await centerRoleDialog.getByRole('alert').filter({ hasText: '填写内容已保留' }).waitFor();
    await centerRoleDialog.getByRole('button', { name: '刷新记录并保留填写', exact: true }).click();
    await centerRoleDialog.getByText('记录已刷新。填写内容已保留，请核对后重新确认。', { exact: true }).waitFor();
    await centerRoleDialog.getByRole('button', { name: '确认更改角色', exact: true }).click();
    await centerRoleDialog.getByRole('alert').filter({ hasText: '操作结果尚未确认' }).waitFor();
    await centerRoleDialog.getByRole('button', { name: '取消', exact: true }).click();
    await centerRoleDialog.waitFor({ state: 'hidden' });
    const warnRetry = uxPage.locator('.administration-center > .state.warn').getByRole('button', { name: '核对并重试原操作', exact: true });
    await warnRetry.waitFor();
    assert.equal(await uxPage.locator('.administration-center > .state.ok').count(), 0, 'uncertain state clears stale green refresh notice');
    await pagedRow2.getByRole('button', { name: '调整角色', exact: true }).click();
    await uxPage.getByRole('button', { name: '继续原操作', exact: true }).click();
    assert.equal(await warnRetry.count(), 1, 'continuing pending request keeps retry recovery bar visible');
    await warnRetry.click();
    await uxPage.locator('.administration-center > .state.ok').filter({ hasText: '管理员配置已保存并回读。' }).waitFor();
    await pagedRow1.getByRole('cell', { name: '超级管理员', exact: true }).waitFor();
    await uxPage.unroute('**/api/access/administrators');

    let failNextAdminGet = true;
    await uxPage.route('**/api/access/administrators', route => {
      if (route.request().method() === 'GET' && failNextAdminGet) {
        failNextAdminGet = false;
        return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: '列表刷新暂不可用' } }) });
      }
      return route.continue();
    });
    await pagedRow2.getByRole('button', { name: '调整角色', exact: true }).click();
    await select(uxPage, '平台角色', '普通成员');
    await centerRoleDialog.getByRole('button', { name: '确认更改角色', exact: true }).click();
    await centerRoleDialog.waitFor({ state: 'hidden' });
    await uxPage.locator('.administration-center > .state.ok').filter({ hasText: '管理员配置已保存并回读。' }).waitFor();
    const reloadError = uxPage.locator('.administration-center > .state.error');
    await reloadError.filter({ hasText: '列表刷新暂不可用' }).waitFor();
    await admPagination.getByText('显示 10 / 共 12 项', { exact: true }).waitFor();
    assert.equal(await uxPage.locator('.center-table tbody tr').count(), 10, '5xx reload keeps previously rendered rows');
    await reloadError.getByRole('button', { name: '重试', exact: true }).click();
    await reloadError.waitFor({ state: 'hidden' });
    await pagedRow2.getByRole('cell', { name: '普通成员', exact: true }).waitFor();
    await uxPage.unroute('**/api/access/administrators');
  } finally {
    await ux007Context.close();
  }

  assert.deepEqual(errors, []);
  await writeFile('artifacts/ownership-sharing-browser.json', JSON.stringify({ status: 'PASS', environment: 'synthetic Tiangong and local PostgreSQL engine', checks: ['explicit legacy assignment preserves public audience', 'same-request recovery for uncertain sharing', 'current group membership', 'maintenance cannot delegate', 'receiver-confirmed ownership handoff', 'super administrator cannot read private body implicitly', 'administrator-only real dashboard', 'revocation clears displayed data and navigation', 'authenticated private package download and logout race', 'UX-007 unified governance and administrators views (KPI, search, filters, pagination, 390px)', '390px layout'], errors }, null, 2));
  console.log('PASS: ownership, sharing, maintenance, role administration and real dashboard integration (synthetic Tiangong).');
} catch (error) {
  await page.screenshot({ path: 'artifacts/ownership-failure.png', fullPage: true });
  await receiver.screenshot({ path: 'artifacts/ownership-member-failure.png', fullPage: true });
  console.error({ adminUrl: page.url(), adminText: await page.locator('body').innerText(), memberUrl: receiver.url(), memberText: await receiver.locator('body').innerText(), errors });
  throw error;
} finally { await browser.close(); await h.close(); }
