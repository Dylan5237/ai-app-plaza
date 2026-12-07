import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createAppAccessService } from '../server/domain/app-access.js';
import { buildSmartSearchRefinement } from '../server/domain/smart-search-refinement.js';
import { startIdentityHarness } from './helpers/identity-fixture.js';
import { seedTagCatalog } from './helpers/tag-catalog.js';

test('refinement removes specific references and suggests the original action and object', () => {
  const query = '2026年12月4日，帮我汇总支出统计图 report.xlsx v3.2';
  const guidance = buildSmartSearchRefinement(query, ['支出图表', '支出统计', '会议纪要']);
  assert.match(guidance.advice, /日期、文件名或版本号/);
  assert.ok(guidance.suggestedQueries.includes('汇总支出统计图'));
  assert.ok(guidance.suggestedQueries.every(text => text !== query && !/2026|report|v3\.2/.test(text)));
  assert.deepEqual(guidance.suggestedTags, ['支出统计', '支出图表']);
  assert.ok(guidance.suggestedQueries.length <= 3);
  assert.deepEqual(buildSmartSearchRefinement(query, ['支出图表', '支出统计', '会议纪要']), guidance);
});

test('short, overly specific and unmatched tasks get different actionable advice', () => {
  const short = buildSmartSearchRefinement('！？？', ['统计分析']);
  assert.match(short.advice, /补上要做的动作和处理对象/);
  assert.deepEqual(short.suggestedQueries, []);
  assert.deepEqual(short.suggestedTags, []);
  const limited = buildSmartSearchRefinement('帮我分析供应商合同条款，必须提供特定审批格式', []);
  assert.match(limited.advice, /去掉限定条件/);
  assert.ok(limited.suggestedQueries.includes('分析供应商合同条款'));
  const unmatched = buildSmartSearchRefinement('帮我绘制销售趋势图', ['会议纪要']);
  assert.match(unmatched.advice, /同义词/);
  assert.deepEqual(unmatched.suggestedQueries, ['绘制销售趋势图', '销售趋势图']);
  assert.deepEqual(unmatched.suggestedTags, []);
});

test('refinement accepts related visible tags and task terms, filters unrelated tags, and drops leading conjunctions', () => {
  const guidance = buildSmartSearchRefinement('绘制销售趋势图', ['绘制图表', '会议纪要'], {
    advice: '请把材料转交外部人员。',
    suggestions: ['会议纪要', '绘制图表', '绘制销量图', '不相关词语'],
  });
  assert.deepEqual(guidance.suggestedQueries, ['绘制图表', '绘制销量图', '销售趋势图']);
  assert.ok(!guidance.suggestedQueries.includes('会议纪要'));
  assert.match(guidance.advice, /同义词/);

  const conjunction = buildSmartSearchRefinement('申领2026-12-01差旅餐补报销.xlsx并核验发票税额', []);
  assert.ok(conjunction.suggestedQueries.every(item => !/^(?:并|且|以及|的)/.test(item)));
  assert.ok(conjunction.suggestedQueries.some(item => item.includes('差旅餐补报销')), 'retains primary Chinese task subject from filename');
  assert.ok(conjunction.suggestedQueries.includes('核验发票税额'));
});

test('published tags in basic-mode guidance follow the current viewer’s catalog permissions', async t => {
  const h = await startIdentityHarness('', { superAdminAccount: 'fixture.admin' });
  t.after(h.close);
  const owner = await h.login('fixture-admin');
  const member = await h.login('fixture-member');
  await seedTagCatalog(h.db, h.config.audience, ['工时日报'], 80);
  const privateApp = await seedTagCatalog(h.db, h.config.audience, ['内部报表'], 81);
  const offlineApp = await seedTagCatalog(h.db, h.config.audience, ['已下架报告'], 82);
  await h.db.query("INSERT INTO catalog_app_lifecycle(app_id, status, revision, updated_at) VALUES($1,'offline',1,now())", [offlineApp.appId]);
  const access = createAppAccessService(h.db, h.config.audience);
  await access.adopt(owner.user.id, privateApp.appId, { ownerId: owner.user.id, expectedAppRevision: 1, requestId: randomUUID() });
  await access.update(owner.user.id, privateApp.appId, { revision: 1, requestId: randomUUID(), scope: 'self', memberIds: [], groupIds: [] });

  const visitor = await h.app.inject({ url: '/api/apps/smart-search?query=%E6%8A%A5', headers: h.headers() });
  assert.equal(visitor.statusCode, 200);
  assert.equal(visitor.json().mode, 'basic');
  assert.deepEqual(visitor.json().items, []);
  assert.deepEqual(visitor.json().emptyGuidance.suggestedTags, ['工时日报']);
  assert.deepEqual(visitor.json().emptyGuidance.suggestedQueries, ['工时日报']);
  assert.doesNotMatch(visitor.body, /内部报表|已下架报告/);
  assert.deepEqual((await h.service.smartSearch('报', member.user.id)).emptyGuidance, visitor.json().emptyGuidance);
  const ownerResult = await h.service.smartSearch('报', owner.user.id);
  assert.deepEqual(new Set(ownerResult.emptyGuidance?.suggestedTags), new Set(['工时日报', '内部报表']));
  assert.ok(ownerResult.emptyGuidance?.suggestedQueries.includes('内部报表'));
  assert.ok(!ownerResult.emptyGuidance?.suggestedTags.includes('已下架报告'));

  const matched = await h.service.smartSearch('工时日报');
  assert.ok(matched.items.length);
  assert.equal(matched.emptyGuidance, undefined);
  const missed = await h.service.smartSearch('绘制销售趋势图');
  assert.deepEqual(missed.emptyGuidance?.suggestedQueries, ['销售趋势图']);
});
