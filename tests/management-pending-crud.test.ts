import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server/app.js';
import { initializePrivateApplication } from '../server/domain/app-access.js';
import { DEFAULT_TAG, manifest, SHA, TOKEN } from './helpers/gitlab-fixture.js';
import { startIdentityHarness } from './helpers/identity-fixture.js';
import { startManagementFixture } from './helpers/management-fixture.js';
import { seedTagCatalog } from './helpers/tag-catalog.js';

test('pending list capabilities and publication cancellation share the state and confirmation guards', async t => {
  const h = await startManagementFixture(); t.after(h.close);
  const request = (url: string, method: 'GET' | 'POST' = 'GET', extra = {}) =>
    h.app.inject({ method, url, headers: { host: new URL(h.origin).host, ...extra } });
  const pending = async (query = '') => {
    const response = await request(`/api/management/pending${query}`);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const id = h.seeds.firstUpload.publicationId, update = h.seeds.update.publicationId;
  const upload = h.seeds.preparedUpload.operationId;
  const cancel = (publicationId: string, headers = {}) => request(`/api/management/publications/${publicationId}/cancel`, 'POST', headers);
  const find = async (id: string) => (await pending()).items.find((item: any) => item.id === id);
  const initial = await pending('?pageSize=1');
  assert.equal(initial.total, 3);
  assert.deepEqual(initial.counts, { all: 3, publication: 2, upload: 1, preview_ready: 2, checking: 0, failed: 0, expired: 0, uploading: 1 });
  assert.deepEqual((await find(id)).capabilities, { canView: true, canConfirm: true, canEdit: true, canRetry: false, canCancel: true });
  assert.equal((await find(upload)).inProgress, true);
  const ascending = await pending('?sort=updated_asc');
  assert.deepEqual(ascending.items.map((item: any) => item.id),
    (await Promise.all([1, 2, 3].map(page => pending(`?sort=updated_asc&pageSize=1&page=${page}`)))).map(page => page.items[0].id));
  assert.equal((await pending('?query=Local%20Fixture%20Author%20B&kind=publication')).total, 1);
  assert.equal((await pending('?kind=upload&status=preview_ready')).total, 0);
  assert.equal((await pending('?kind=upload&status=uploading')).items[0].id, upload);
  assert.equal((await request('/api/management/pending?sort=name_asc')).statusCode, 400);
  assert.equal((await request('/api/management/pending?kind=unknown')).statusCode, 400);
  assert.equal((await request('/api/management/pending?pageSize=101')).statusCode, 400);

  await h.db.query("UPDATE publications SET status='failed', next_action='retry', confirmed_at=now() WHERE id=$1", [update]);
  const failed = (await pending('?status=failed')).items[0];
  assert.equal(failed.id, update);
  assert.equal(failed.capabilities.canRetry, true);
  assert.equal(failed.capabilities.canCancel, false);
  assert.equal((await cancel(update)).json().error.code, 'PUBLICATION_CONFIRMATION_STARTED');
  assert.equal((await cancel(h.seeds.initialPublicationId)).json().error.code, 'PUBLICATION_CONFIRMATION_STARTED');
  assert.equal((await cancel(id, { 'sec-fetch-site': 'cross-site' })).statusCode, 403);

  const claim = randomUUID();
  await h.db.query("INSERT INTO plaza_publication_confirm_claims(claim_id,publication_id,expires_at) VALUES ($1,$2,now()+interval '1 minute')", [claim, id]);
  assert.equal((await find(id)).capabilities.canCancel, false);
  assert.equal((await cancel(id)).json().error.code, 'PUBLICATION_CONFIRMATION_STARTED');
  await h.db.query("UPDATE plaza_publication_confirm_claims SET expires_at=now()-interval '1 minute' WHERE claim_id=$1", [claim]);
  await h.db.query("UPDATE publications SET status='checking' WHERE id=$1", [id]);
  assert.equal((await pending('?status=checking')).items[0].capabilities.canCancel, false);
  assert.equal((await cancel(id)).json().error.code, 'PUBLICATION_CHECKING_ACTIVE');
  await h.db.query("UPDATE publications SET expires_at=now()-interval '1 minute' WHERE id=$1", [id]);
  assert.equal((await pending('?status=expired')).items[0].capabilities.canCancel, true);
  const writes = h.gitlab.state.writes.length;
  assert.deepEqual((await cancel(id)).json(), { cancelled: true, status: 'cancelled' });
  assert.equal((await cancel(id)).json().error.code, 'PUBLICATION_CANCELLED');
  const cancelled = (await h.db.query('SELECT status,next_action,token_ciphertext,token_iv,token_auth_tag FROM publications WHERE id=$1', [id])).rows[0];
  assert.deepEqual(cancelled, { status: 'cancelled', next_action: 'complete', token_ciphertext: null, token_iv: null, token_auth_tag: null });
  assert.equal((await h.db.query('SELECT id FROM publications WHERE id=$1', [id])).rows.length, 1);
  assert.equal((await h.db.query('SELECT claim_id FROM plaza_publication_confirm_claims WHERE claim_id=$1', [claim])).rows.length, 0);
  assert.equal(await find(id), undefined);
  assert.equal((await h.service.app(h.seeds.update.appId)).version, '1.0.0');
  assert.equal(h.gitlab.state.writes.length, writes);
});

test('upload cancellation rejects live and linked operations and prevents both recovery paths from reviving an old request', async t => {
  const h = await startManagementFixture(); t.after(h.close);
  const call = (url: string, method: 'GET' | 'POST' = 'GET') =>
    h.app.inject({ method, url, headers: { host: new URL(h.origin).host } });
  const source = { ...manifest(), appKey: 'cancel-upload-fixture' };
  const bundle = {
    appKey: source.appKey, manifestPath: 'ai-app.json',
    files: Object.entries({
      'ai-app.json': JSON.stringify(source), 'docs/agent-1.md': '# Agent 接入说明', 'docs/usage-1.md': '# 使用说明',
    }).map(([path, text]) => ({ path, content: Buffer.from(text).toString('base64') })),
  };
  const publishKey = randomBytes(32).toString('base64url'), idempotencyKey = randomUUID();
  h.gitlab.state.delayMs = 500;
  h.gitlab.state.rejectNextProjectStatus = 403;
  const submit = h.managed.submit(bundle, publishKey, idempotencyKey).then(
    () => assert.fail('the fixture must interrupt the upload'),
    error => error,
  );
  let op: { id: string; binding_id: string } | undefined;
  for (let remaining = 50; remaining > 0; remaining--) {
    op = (await h.db.query<{ id: string; binding_id: string }>(`SELECT operation.id, operation.binding_id
      FROM managed_publish_operations operation JOIN managed_app_bindings binding ON binding.id=operation.binding_id
      WHERE binding.app_key=$1`, [source.appKey])).rows[0];
    if (op && h.managed.isUploadActive(op.id)) break;
    await delay(20);
  }
  assert.ok(op && h.managed.isUploadActive(op.id));
  const cancellation = `/api/management/uploads/${op.id}/cancel`;
  const setOld = () => h.db.query("UPDATE managed_publish_operations SET updated_at=now()-interval '3 minutes' WHERE id=$1", [op!.id]);
  await setOld();
  const active = await call(cancellation, 'POST');
  assert.equal(active.json().error.code, 'UPLOAD_IN_PROGRESS');
  assert.equal((await call('/api/management/pending?kind=upload&query=cancel-upload-fixture')).json().items[0].inProgress, true);
  assert.ok(await submit instanceof Error);
  h.gitlab.state.delayMs = 0;
  assert.equal(h.managed.isUploadActive(op.id), false);
  assert.equal((await h.managed.receipt(publishKey, idempotencyKey)).status, 'recovery_required');

  const linked = (await h.db.query('SELECT id FROM managed_publish_operations WHERE publication_id=$1', [h.seeds.firstUpload.publicationId])).rows[0].id;
  assert.equal((await call(`/api/management/uploads/${linked}/cancel`, 'POST')).json().error.code, 'UPLOAD_ALREADY_SUBMITTED');
  await setOld();
  const writes = h.gitlab.state.writes.length;
  assert.deepEqual((await call(cancellation, 'POST')).json(), { cancelled: true });
  assert.equal((await call(cancellation, 'POST')).json().error.code, 'OPERATION_CANCELLED');
  assert.equal((await call('/api/management/uploads?query=cancel-upload-fixture')).json().total, 0);
  assert.equal((await call('/api/management/pending?query=cancel-upload-fixture')).json().total, 0);
  await assert.rejects(h.managed.receipt(publishKey, idempotencyKey), { code: 'OPERATION_CANCELLED' });
  await assert.rejects(h.managed.submit(bundle, publishKey, idempotencyKey), { code: 'OPERATION_CANCELLED' });
  assert.ok((await h.db.query('SELECT cancelled_at FROM managed_publish_operations WHERE id=$1', [op.id])).rows[0].cancelled_at);
  assert.equal((await h.db.query('SELECT id FROM managed_app_bindings WHERE id=$1', [op.binding_id])).rows.length, 1);
  assert.equal(h.gitlab.state.writes.length, writes);
});

test('identity pending reads and cancellation use publication claims and current application maintenance', async t => {
  const h = await startIdentityHarness('/plaza', { superAdminAccount: 'fixture.admin', analytics: true }); t.after(h.close);
  const owner = await h.login('fixture-member'), admin = await h.login('fixture-admin');
  const integrated = await createApp({ ...h.config, managedPublishing: { groupId: '63', groupPath: 'fixture', token: TOKEN } }, h.db);
  t.after(() => integrated.app.close());
  const seed = await seedTagCatalog(h.db, h.config.audience, [], 2);
  await h.db.query('UPDATE catalog_apps SET instance_id=$2 WHERE id=$1', [seed.appId, h.gitlab.url.replace(/\/+$/, '')]);
  await h.db.transaction(tx => initializePrivateApplication(tx, seed.appId, owner.user.id));
  const publication = await h.service.submit({ projectId: 1, appKey: 'sample-1', manifestPath: 'ai-app.json', commitSha: SHA, tag: DEFAULT_TAG }, TOKEN, randomUUID());
  await h.db.query('INSERT INTO plaza_publication_actors(publication_id,user_id) VALUES($1,$2)', [publication.id, owner.user.id]);
  const boundOp = randomUUID(), firstOp = randomUUID();
  for (const [id, key, project] of [[boundOp, seed.source.appKey, '2'], [firstOp, 'no-catalog-app-yet', null]]) {
    const binding = randomUUID();
    await h.db.query("INSERT INTO managed_app_bindings(id,app_key,project_id,publish_key_digest,created_at,updated_at) VALUES($1,$2,$3,$4,now(),now())",
      [binding, key, project, randomUUID()]);
    await h.db.query(`INSERT INTO managed_publish_operations(id,binding_id,idempotency_digest,request_digest,manifest_path,branch,tag,status,created_at,updated_at)
      VALUES($1,$2,$3,'fixture','ai-app.json','main','v2.0.0','prepared',now()-interval '3 minutes',now()-interval '3 minutes')`, [id, binding, randomUUID()]);
  }
  const actorHeaders = (who: 'owner' | 'admin') => h.headers(who === 'owner'
    ? { cookie: owner.cookie, 'x-plaza-portal-token': 'fixture-member' }
    : { cookie: admin.cookie, 'x-plaza-portal-token': 'fixture-admin' });
  const request = (path: string, who: 'owner' | 'admin', method: 'GET' | 'POST' = 'GET', extra = {}) =>
    integrated.app.inject({ method, url: `/plaza/api/management/${path}`, headers: { ...actorHeaders(who), ...extra } });
  assert.equal((await integrated.app.inject({ url: '/plaza/api/management/pending', headers: h.headers() })).statusCode, 401);
  const owned = await request('pending', 'owner');
  assert.equal(owned.statusCode, 200, owned.body);
  assert.deepEqual(new Set(owned.json().items.map((item: any) => item.id)), new Set([publication.id, boundOp]));
  assert.equal((await request('pending', 'admin')).json().total, 0);
  assert.deepEqual((await request('uploads', 'owner')).json().items.map((row: any) => row.id), [boundOp]);
  assert.equal((await request(`uploads/${firstOp}/cancel`, 'owner', 'POST')).statusCode, 404);
  assert.equal((await request(`uploads/${boundOp}/cancel`, 'admin', 'POST')).statusCode, 404);
  assert.equal((await request(`publications/${publication.id}/cancel`, 'admin', 'POST')).statusCode, 404);
  assert.equal((await request(`publications/${publication.id}/cancel`, 'owner', 'POST', { origin: 'https://other.invalid' })).statusCode, 403);
  assert.equal((await request(`uploads/${boundOp}/cancel`, 'owner', 'POST')).statusCode, 200);
  assert.equal((await request(`publications/${publication.id}/cancel`, 'owner', 'POST')).statusCode, 200);
  assert.equal((await request('pending', 'owner')).json().total, 0);
  const cancelled = (await h.db.query('SELECT analytics_journal FROM publications WHERE id=$1', [publication.id])).rows[0];
  assert.ok(cancelled.analytics_journal.some((event: any) => event.eventName === 'publication_state_changed' && event.toState === 'cancelled'));
});
