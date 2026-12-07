import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { authorAppStats } from '../server/domain/author-stats.js';
import { startIdentityHarness } from './helpers/identity-fixture.js';
import { seedTagCatalog } from './helpers/tag-catalog.js';

const now = new Date('2026-11-11T16:00:00.000Z');
const start7d = '2026-11-04T16:00:00.000Z';

test('author stats aggregate only managed apps and deduplicate detail sessions per scope at Beijing day boundaries', async t => {
  const h = await startIdentityHarness('', { analytics: true, superAdminAccount: 'fixture.admin' });
  t.after(h.close);
  const owner = await h.login('fixture-admin');
  const member = await h.login('fixture-member');
  const settings = h.config.analytics!;

  const [owned, maintained, quiet, deleted, other, restricted] = await Promise.all(
    [1, 2, 3, 4, 5, 7].map(index => seedTagCatalog(h.db, h.config.audience, ['统计测试'], index)),
  );
  const foreign = await seedTagCatalog(h.db, '另一个广场目录', ['统计测试'], 6);
  await h.db.query(`INSERT INTO plaza_app_access(app_id,owner_id,scope,maintainer_ids) VALUES
    ($1,$7,'all','{}'), ($2,$8,'self',ARRAY[$7]::uuid[]), ($3,$7,'self','{}'),
    ($4,$7,'self','{}'), ($5,$8,'all','{}'), ($6,$8,'self',ARRAY[$7]::uuid[])`,
  [owned.appId, maintained.appId, quiet.appId, deleted.appId, other.appId, restricted.appId, owner.user.id, member.user.id]);
  await h.db.query("INSERT INTO plaza_app_access(app_id,owner_id,scope) VALUES ($1,$2,'all')", [foreign.appId, owner.user.id]);
  await h.db.query(`INSERT INTO catalog_app_lifecycle(app_id,status,revision,updated_at) VALUES
    ($1,'offline',1,now()), ($2,'deleted',1,now())`, [maintained.appId, deleted.appId]);

  const sharedSession = randomUUID();
  async function event(name: string, target = owned, values: {
    time?: string; session?: string; heat?: boolean; environment?: string; site?: string; attributes?: object;
  } = {}) {
    const at = values.time ?? '2026-11-10T16:00:00.000Z';
    await h.db.query(`INSERT INTO analytics_events(event_id,event_name,occurred_at,received_at,effective_at,clock_adjusted,
      environment,site_instance_id,identity_scope,session_id,view_id,app_id,snapshot_id,heat_counted,attributes)
      VALUES($1,$2,$3,$3,$3,false,$4,$5,'session_only',$6,$7,$8,$9,$10,$11::jsonb)`,
    [randomUUID(), name, at, values.environment ?? settings.environment, values.site ?? settings.siteInstanceId,
      values.session ?? randomUUID(), randomUUID(), target.appId, target.snapshotId, values.heat ?? false,
      JSON.stringify({ pageContext: 'catalog', ...values.attributes })]);
  }

  await event('app_card_exposed', owned, { time: start7d });
  await event('app_card_exposed', owned, { time: '2026-11-04T15:59:59.999Z' });
  await event('app_card_exposed', owned, { time: '2026-10-01T03:00:00.000Z' });
  await event('app_card_exposed', owned, { time: '2026-07-01T03:00:00.000Z' });
  await event('app_card_exposed', owned, { time: now.toISOString() });
  await event('app_card_exposed', owned, { time: '2026-11-11T16:00:00.001Z' });
  await event('app_card_exposed', owned, { environment: 'test' });
  await event('app_card_exposed', owned, { site: 'other' });
  await event('app_card_exposed', deleted);
  await event('app_card_exposed', other);
  await event('app_card_exposed', foreign);
  await event('app_detail_viewed', owned, { session: sharedSession });
  await event('app_detail_viewed', owned, { session: sharedSession });
  await event('app_detail_viewed', maintained, { session: sharedSession });
  await event('app_detail_viewed', maintained, { session: sharedSession, time: '2026-11-10T15:59:59.999Z' });
  await event('app_detail_viewed', maintained, { attributes: { entryContext: 'after_publication' } });
  await event('app_detail_viewed', other);
  await event('app_entry_clicked', owned, { heat: true, attributes: { entryKind: 'web' } });
  await event('app_entry_clicked', owned, { attributes: { entryKind: 'web' } });
  await event('app_entry_clicked', owned, { heat: true, attributes: { pageContext: 'management', entryKind: 'web' } });
  await event('prompt_copy_result', maintained, { heat: true, attributes: { promptPurpose: 'usage', result: 'success' } });
  await event('prompt_copy_result', maintained, { heat: true, attributes: { promptPurpose: 'usage', result: 'failure' } });
  await event('prompt_copy_result', maintained, { heat: true, attributes: { promptPurpose: 'search', result: 'success' } });
  await event('app_share_link_copied', maintained);
  await event('app_share_link_copied', owned, { attributes: { entryContext: 'management' } });

  const result = await authorAppStats(h.db, settings, owner.user.id, h.config.audience, '7d', now);
  assert.equal(result.status, 'available');
  assert.deepEqual({ period: result.period, rangeDays: result.rangeDays, start: result.start, end: result.end },
    { period: '7d', rangeDays: 7, start: start7d, end: now.toISOString() });
  assert.deepEqual(result.summary, {
    totalAppCount: 4, activeAppCount: 2, zeroExposureAppCount: 3,
    totalExposed: 1, distinctDetailSessions: 1, totalUsages: 2, totalShares: 1,
  });
  assert.deepEqual(result.items, [
    { id: owned.appId, name: owned.source.name, lifecycleStatus: 'published', publiclyBrowsable: true, exposed: 1, detailSessions: 1, usages: 1, shares: 0 },
    { id: maintained.appId, name: maintained.source.name, lifecycleStatus: 'offline', publiclyBrowsable: false, exposed: 0, detailSessions: 1, usages: 1, shares: 1 },
    { id: quiet.appId, name: quiet.source.name, lifecycleStatus: 'published', publiclyBrowsable: true, exposed: 0, detailSessions: 0, usages: 0, shares: 0 },
    { id: restricted.appId, name: restricted.source.name, lifecycleStatus: 'published', publiclyBrowsable: false, exposed: 0, detailSessions: 0, usages: 0, shares: 0 },
  ]);
  assert.deepEqual(result.days, [
    { day: '2026-11-05', exposed: 1, detailSessions: 0, usages: 0, shares: 0 },
    ...['06', '07', '08', '09'].map(date => ({ day: '2026-11-' + date, exposed: 0, detailSessions: 0, usages: 0, shares: 0 })),
    { day: '2026-11-10', exposed: 0, detailSessions: 1, usages: 0, shares: 0 },
    { day: '2026-11-11', exposed: 0, detailSessions: 1, usages: 2, shares: 1 },
  ]);

  for (const [period, exposure] of [['30d', 2], ['90d', 3]] as const) {
    const view = await authorAppStats(h.db, settings, owner.user.id, h.config.audience, period, now);
    assert.equal(view.status, 'available');
    assert.equal(view.summary.totalExposed, exposure);
  }
  const memberView = await authorAppStats(h.db, settings, member.user.id, h.config.audience, '7d', now);
  assert.equal(memberView.status, 'available');
  assert.deepEqual(new Set(memberView.items.map(item => item.id)), new Set([maintained.appId, other.appId, restricted.appId]));
  assert.equal(memberView.summary.distinctDetailSessions, 2);

  await h.db.query("UPDATE plaza_app_access SET maintainer_ids='{}' WHERE app_id IN ($1, $2)", [maintained.appId, restricted.appId]);
  const revoked = await authorAppStats(h.db, settings, owner.user.id, h.config.audience, '7d', now);
  assert.equal(revoked.status, 'available');
  assert.deepEqual(revoked.items.map(item => item.id), [owned.appId, quiet.appId]);
  assert.equal(revoked.summary.totalShares, 0);
  const empty = await authorAppStats(h.db, settings, randomUUID(), h.config.audience, '7d', now);
  assert.equal(empty.status, 'available');
  assert.deepEqual(empty.items, []);
  assert.deepEqual(empty.summary, {
    totalAppCount: 0, activeAppCount: 0, zeroExposureAppCount: 0,
    totalExposed: 0, distinctDetailSessions: 0, totalUsages: 0, totalShares: 0,
  });
  assert.equal(empty.days.length, 7);
  const foreignView = await authorAppStats(h.db, settings, owner.user.id, '另一个广场目录', '7d', now);
  assert.equal(foreignView.status, 'available');
  assert.deepEqual(foreignView.items.map(item => item.id), [foreign.appId]);
  assert.equal(foreignView.summary.totalExposed, 1);
});

test('author stats report the requested window when collection is unavailable', async t => {
  const h = await startIdentityHarness();
  t.after(h.close);
  const member = await h.login('fixture-member');
  const response = await h.app.inject({ method: 'GET', url: '/api/access/author-stats?period=7d',
    headers: h.headers({ cookie: member.cookie, 'x-plaza-portal-token': 'fixture-member' }) });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(Object.keys(response.json()).sort(), ['end', 'period', 'rangeDays', 'reason', 'start', 'status']);
  assert.equal(response.json().status, 'unavailable');
  assert.equal(Date.parse(response.json().end) - Date.parse(response.json().start), 7 * 86_400_000);
});
