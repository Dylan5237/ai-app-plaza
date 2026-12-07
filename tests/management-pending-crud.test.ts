import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { QueryResultRow } from 'pg';
import { createApp } from '../server/app.js';
import { initializePrivateApplication } from '../server/domain/app-access.js';
import { openDatabase, type Database } from '../server/domain/database.js';
import { createPreviewAdministration } from '../server/domain/preview-administration.js';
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
  assert.deepEqual((await pending('?query=v1.0.0')).items.map((item: any) => item.id), [id]);
  assert.deepEqual((await pending('?query=V1.0.0')).items.map((item: any) => item.id), [id]);
  assert.deepEqual((await pending('?query=v0.1.0')).items.map((item: any) => item.id), [upload]);
  assert.deepEqual((await pending('?query=0.1.0')).items.map((item: any) => item.id), [upload]);
  assert.equal((await pending('?kind=upload&status=preview_ready')).total, 0);
  assert.equal((await pending('?kind=upload&status=uploading')).items[0].id, upload);
  await h.db.query('UPDATE managed_publish_operations SET publication_id=NULL WHERE publication_id=$1', [id]);
  const reverseLinked = await pending('?query=fixture-first-upload');
  assert.equal(reverseLinked.total, 1);
  assert.equal(reverseLinked.counts.upload, 0);
  assert.deepEqual(reverseLinked.items.map((item: any) => item.id), [id]);
  assert.equal((await request('/api/management/uploads?query=fixture-first-upload')).json().total, 0);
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

  // Blank versions must not be falsely matched when querying a standalone 'v'.
  const blankBinding = randomUUID(), blankOp = randomUUID();
  const sourceInstance = h.gitlab.url.replace(/\/+$/, '');
  await h.db.query('INSERT INTO managed_app_bindings(id,app_key,source_instance,publish_key_digest,created_at,updated_at) VALUES($1,$2,$3,$4,now(),now())',
    [blankBinding, 'blank-tag-key', sourceInstance, randomUUID()]);
  await h.db.query(`INSERT INTO managed_publish_operations(id,binding_id,idempotency_digest,request_digest,manifest_path,branch,tag,status,created_at,updated_at,audience)
    VALUES($1,$2,$3,'fixture','ai-app.json','main','','prepared',now()-interval '3 minutes',now()-interval '3 minutes',$4)`,
  [blankOp, blankBinding, randomUUID(), '仅限本地管理试用']);
  assert.equal((await pending('?query=v')).items.some((item: any) => item.id === blankOp), false);
});

test('upload cancellation rejects live and linked operations and prevents both recovery paths from reviving an old request', async t => {
  const h = await startManagementFixture(); t.after(h.close);
  const peer = await createApp(h.config, h.db);
  t.after(() => peer.app.close());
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
  assert.equal(peer.managed!.isUploadActive(op.id), false);
  await assert.rejects(peer.managed!.cancelUpload(op.id, { audience: h.config.audience }), { code: 'UPLOAD_IN_PROGRESS' });
  assert.equal((await call('/api/management/pending?kind=upload&query=cancel-upload-fixture')).json().items[0].inProgress, true);
  assert.ok(await submit instanceof Error);
  h.gitlab.state.delayMs = 0;
  assert.equal(h.managed.isUploadActive(op.id), false);
  assert.equal((await h.db.query('SELECT active_lease_until FROM managed_publish_operations WHERE id=$1', [op.id])).rows[0].active_lease_until, null);
  await setOld();
  const beforeReceipt = (await h.db.query('SELECT updated_at, active_lease_until FROM managed_publish_operations WHERE id=$1', [op.id])).rows[0];
  assert.equal((await h.managed.receipt(publishKey, idempotencyKey)).status, 'recovery_required');
  const afterReceipt = (await h.db.query('SELECT updated_at, active_lease_until FROM managed_publish_operations WHERE id=$1', [op.id])).rows[0];
  assert.deepEqual(afterReceipt, beforeReceipt, 'receipt check must remain read-only and preserve idle cancel eligibility');

  const linked = (await h.db.query('SELECT id FROM managed_publish_operations WHERE publication_id=$1', [h.seeds.firstUpload.publicationId])).rows[0].id;
  assert.equal((await call(`/api/management/uploads/${linked}/cancel`, 'POST')).json().error.code, 'UPLOAD_ALREADY_SUBMITTED');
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

  h.gitlab.state.delayMs = 400;
  const retry = h.managed.submit(bundle, randomBytes(32).toString('base64url'), randomUUID());
  const rejected = assert.rejects(retry, { code: 'OPERATION_CANCELLED' });
  void rejected.catch(() => undefined);
  let stalled: string | undefined;
  for (let remaining = 50; remaining > 0 && !stalled; remaining--) {
    stalled = (await h.db.query<{ id: string }>(
      `SELECT operation.id FROM managed_publish_operations operation JOIN managed_app_bindings binding ON binding.id=operation.binding_id
       WHERE binding.app_key=$1 AND operation.id<>$2 AND operation.active_lease_until > now()`, [source.appKey, op.id],
    )).rows[0]?.id;
    if (!stalled) await delay(10);
  }
  assert.ok(stalled);
  await h.db.query(`UPDATE managed_publish_operations SET active_lease_until=now()-interval '1 minute',
    updated_at=now()-interval '4 minutes' WHERE id=$1`, [stalled]);
  await peer.managed!.cancelUpload(stalled, { audience: h.config.audience });
  await rejected;
  const stopped = (await h.db.query('SELECT status, publication_id, cancelled_at FROM managed_publish_operations WHERE id=$1', [stalled])).rows[0];
  assert.equal(stopped.status, 'prepared');
  assert.equal(stopped.publication_id, null);
  assert.ok(stopped.cancelled_at);
  assert.equal(h.gitlab.state.writes.length, writes);

  const v1Bundle = {
    ...bundle,
    files: bundle.files.map(file => file.path === 'ai-app.json'
      ? { ...file, content: Buffer.from(JSON.stringify({ ...source, projectVersion: '1.0.1' })).toString('base64') }
      : file),
  };
  const v2Bundle = {
    ...bundle,
    files: bundle.files.map(file => file.path === 'ai-app.json'
      ? { ...file, content: Buffer.from(JSON.stringify({ ...source, projectVersion: '1.0.2' })).toString('base64') }
      : file),
  };
  const updateKey = randomBytes(32).toString('base64url');
  h.gitlab.state.delayMs = 0;
  const v1 = await h.managed.submit(v1Bundle, updateKey, randomUUID());
  const requestStart = h.gitlab.state.requests.length;
  h.gitlab.state.delayMs = 350;
  const freezeRace = h.managed.submit({ ...v2Bundle, managedAppId: v1.managedAppId, expectedAppRevision: 0 }, updateKey, randomUUID());
  const freezeRejected = assert.rejects(freezeRace, { code: 'OPERATION_CANCELLED' });
  void freezeRejected.catch(() => undefined);
  let freezingId: string | undefined;
  let commitReadSeen = false;
  for (let remaining = 100; remaining > 0 && !(freezingId && commitReadSeen); remaining--) {
    freezingId ??= (await h.db.query<{ id: string }>(
      `SELECT operation.id FROM managed_publish_operations operation JOIN managed_app_bindings binding ON binding.id=operation.binding_id
       WHERE binding.id=$1 AND operation.tag='v1.0.2' AND operation.active_lease_until > now()`,
      [v1.managedAppId],
    )).rows[0]?.id;
    commitReadSeen = h.gitlab.state.requests.slice(requestStart)
      .some(entry => entry.method === 'GET' && entry.path.includes('/repository/commits/'));
    if (!(freezingId && commitReadSeen)) await delay(20);
  }
  assert.ok(freezingId && commitReadSeen, 'expected update upload to pause while verifying historical commit');
  await h.db.query(`UPDATE managed_publish_operations SET active_lease_until=now()-interval '1 minute',
    updated_at=now()-interval '4 minutes' WHERE id=$1`, [freezingId]);
  await peer.managed!.cancelUpload(freezingId, { audience: h.config.audience });
  h.gitlab.state.delayMs = 0;
  await freezeRejected;
  const afterFreezeCancel = (await h.db.query<{ base_commit_sha: string | null; cancelled_at: Date; updated_at: Date }>(
    'SELECT base_commit_sha, cancelled_at, updated_at FROM managed_publish_operations WHERE id=$1',
    [freezingId],
  )).rows[0];
  assert.equal(afterFreezeCancel.base_commit_sha, null);
  assert.equal(afterFreezeCancel.updated_at.getTime(), afterFreezeCancel.cancelled_at.getTime());
});

test('management scope covers publications, protected uploads and unbound operations in a shared database', async t => {
  const h = await startManagementFixture(); t.after(h.close);
  const instance = h.config.gitlabUrl.replace(/\/+$/, '');
  const elsewhere = 'https://another-gitlab.invalid';
  const otherAudience = '另一个广场目录';
  const privateApp = await seedTagCatalog(h.db, h.config.audience, [], 71);
  const otherApp = await seedTagCatalog(h.db, otherAudience, [], 72);
  const owner = randomUUID();
  await h.db.query("INSERT INTO plaza_identities(id,source,subject,name,verified_at) VALUES($1,'tiangong','scope-test','测试作者',now())", [owner]);
  await h.db.transaction(tx => initializePrivateApplication(tx, privateApp.appId, owner));
  await h.db.query('UPDATE catalog_apps SET instance_id=$1 WHERE id=ANY($2::uuid[])', [instance, [privateApp.appId, otherApp.appId]]);
  const candidates: string[] = [];
  for (const [source, audience, projectId, appKey] of [
    [elsewhere, h.config.audience, null, 'scope-other-source'],
    [instance, otherAudience, null, 'scope-other-audience'],
    [null, null, '71', privateApp.source.appKey],
    [null, null, '72', otherApp.source.appKey],
  ] as const) {
    const binding = randomUUID(), operation = randomUUID();
    await h.db.query('INSERT INTO managed_app_bindings(id,app_key,source_instance,publish_key_digest,created_at,updated_at) VALUES($1,$2,$3,$4,now(),now())',
      [binding, appKey, source, randomUUID()]);
    await h.db.query(`INSERT INTO managed_publish_operations(id,binding_id,idempotency_digest,request_digest,manifest_path,
      project_id,branch,tag,status,created_at,updated_at,audience)
      VALUES($1,$2,$3,'fixture','ai-app.json',$4,'main','v2.0.0','prepared',now(),now()-interval '4 minutes',$5)`,
    [operation, binding, randomUUID(), projectId, audience]);
    candidates.push(operation);
  }
  const different = await createApp({ ...h.config, audience: otherAudience }, h.db);
  t.after(() => different.app.close());
  const request = (path: string, app = h.app, method: 'GET' | 'POST' = 'GET') =>
    app.inject({ method, url: `/api/management/${path}`, headers: { host: new URL(h.origin).host } });
  assert.deepEqual((await request('uploads')).json().items.map((item: any) => item.id), [h.seeds.preparedUpload.operationId]);
  assert.deepEqual((await request('pending?kind=upload')).json().items.map((item: any) => item.id), [h.seeds.preparedUpload.operationId]);
  for (const id of candidates) assert.equal((await request(`uploads/${id}/cancel`, h.app, 'POST')).statusCode, 404);
  const otherUploads = (await request('uploads', different.app)).json().items.map((item: any) => item.id);
  assert.ok(otherUploads.includes(candidates[1]) && otherUploads.includes(candidates[3]));
  assert.equal((await request(`uploads/${candidates[1]}/cancel`, different.app, 'POST')).statusCode, 200);

  const original = h.seeds.firstUpload.publicationId;
  const storedScope = (await h.db.query('SELECT source_instance, audience FROM publications WHERE id=$1', [original])).rows[0];
  assert.deepEqual(storedScope, { source_instance: instance, audience: h.config.audience });
  const bindingScope = (await h.db.query('SELECT source_instance FROM managed_app_bindings WHERE id=$1', [h.seeds.firstUpload.managedAppId])).rows[0];
  assert.equal(bindingScope.source_instance, instance);
  assert.equal((await request(`publications/${original}`, different.app)).statusCode, 404);
  assert.equal((await request(`publications/${original}/cancel`, different.app, 'POST')).statusCode, 404);
  const remote = await createApp({ ...h.config, gitlabUrl: elsewhere }, h.db);
  t.after(() => remote.app.close());
  assert.equal((await request('publications', remote.app)).json().total, 0);
  assert.equal((await request(`publications/${original}`, remote.app)).statusCode, 404);
  // An unmarked historical row follows the current snapshot's audience.
  await h.db.query('UPDATE publications SET source_instance=NULL,audience=NULL,submission=$2::jsonb WHERE id=$1',
    [original, JSON.stringify({ projectId: 72, appKey: otherApp.source.appKey })]);
  assert.equal((await request(`publications/${original}`)).statusCode, 404);
  assert.equal((await request('pending?query=sample-72')).json().total, 0);
  assert.equal((await request(`publications/${original}`, different.app)).statusCode, 200);
  // Unattributed historical rows without a catalog match fail closed across all shared instances.
  const unmarkedPub = randomUUID();
  await h.db.query(`INSERT INTO publications (id, actor_id, idempotency_digest, request_hash, submission, status,
    candidate_app_id, preview_jsonb, next_action, expires_at, created_at, updated_at, source_instance, audience)
    VALUES ($1, 'legacy-unmarked-actor', $2, 'legacy-hash', $3::jsonb, 'preview_ready', $4, $5::jsonb, 'confirm',
    now()+interval '1 hour', now(), now(), NULL, NULL)`,
  [unmarkedPub, randomUUID(), JSON.stringify({ projectId: 999, appKey: 'legacy-unmarked-app' }), randomUUID(),
    JSON.stringify({ version: '1.0.0', manifest: { name: '无归属历史预览', appKey: 'legacy-unmarked-app', maintainers: [] } })]);
  const unmarkedBinding = randomUUID(), unmarkedOp = randomUUID();
  await h.db.query('INSERT INTO managed_app_bindings(id,app_key,source_instance,publish_key_digest,created_at,updated_at) VALUES($1,$2,NULL,$3,now(),now())',
    [unmarkedBinding, 'legacy-unmarked-upload', randomUUID()]);
  await h.db.query(`INSERT INTO managed_publish_operations(id,binding_id,idempotency_digest,request_digest,manifest_path,
    project_id,branch,tag,status,created_at,updated_at,audience)
    VALUES($1,$2,$3,'fixture','ai-app.json',NULL,'main','v1.0.0','prepared',now()-interval '4 minutes',now()-interval '4 minutes',NULL)`,
  [unmarkedOp, unmarkedBinding, randomUUID()]);
  for (const instanceApp of [h.app, different.app, remote.app]) {
    assert.equal((await request(`publications/${unmarkedPub}`, instanceApp)).statusCode, 404);
    assert.equal((await request(`publications/${unmarkedPub}/cancel`, instanceApp, 'POST')).statusCode, 404);
    assert.equal((await request(`uploads/${unmarkedOp}/cancel`, instanceApp, 'POST')).statusCode, 404);
    assert.equal((await request('pending?query=legacy-unmarked', instanceApp)).json().total, 0);
  }

  // Cross-instance identical (project_id, app_key) collisions also fail closed for unmarked historical rows.
  const collidingAppId = randomUUID(), collidingSnapshotId = randomUUID();
  await h.db.transaction(async tx => {
    await tx.query(`INSERT INTO catalog_apps (id, instance_id, project_id, app_key, revision, created_at, updated_at)
      VALUES ($1, $2, '72', $3, 1, now(), now())`, [collidingAppId, elsewhere, otherApp.source.appKey]);
    await tx.query(`INSERT INTO published_snapshots (id, app_id, commit_sha, manifest_path, tag, digest, audience, version,
      manifest, documents, search_text, project_url, source_created_at, created_at)
      VALUES ($1, $2, $3, 'ai-app.json', 'v1.0.0', $4, $5, '1.0.0', $6::jsonb, '{}'::jsonb, 'collision fixture', $7, now(), now())`,
    [collidingSnapshotId, collidingAppId, SHA, 'e'.repeat(64), otherAudience, JSON.stringify(otherApp.source), `${elsewhere}/group/app`]);
    await tx.query('UPDATE catalog_apps SET current_snapshot_id=$2 WHERE id=$1', [collidingAppId, collidingSnapshotId]);
  });
  const remoteOther = await createApp({ ...h.config, gitlabUrl: elsewhere, audience: otherAudience }, h.db);
  t.after(() => remoteOther.app.close());
  for (const collidingInstance of [different.app, remoteOther.app]) {
    assert.equal((await request(`publications/${original}`, collidingInstance)).statusCode, 404);
    assert.equal((await request(`publications/${original}/cancel`, collidingInstance, 'POST')).statusCode, 404);
    assert.equal((await request(`uploads/${candidates[3]}/cancel`, collidingInstance, 'POST')).statusCode, 404);
    assert.equal((await request('uploads', collidingInstance)).json().items.some((item: any) => item.id === candidates[3]), false);
    const pendingIds = (await request('pending', collidingInstance)).json().items.map((item: any) => item.id);
    assert.equal(pendingIds.includes(original), false);
    assert.equal(pendingIds.includes(candidates[3]), false);
  }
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
  assert.equal(owned.json().items.find((item: any) => item.id === boundOp)?.name, seed.source.name);
  assert.deepEqual((await request(`pending?kind=upload&query=${encodeURIComponent(seed.source.name)}`, 'owner')).json().items.map((row: any) => row.id), [boundOp]);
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

test('publication and upload cancellation recheck permissions after maintainer removal and owner handoff', async t => {
  const postgres = process.env.PLAZA_PENDING_RACE_TEST_DATABASE;
  const h = await startIdentityHarness('', {
    db: postgres ? await openDatabase({ url: postgres }) : undefined,
    superAdminAccount: 'fixture.admin',
  });
  t.after(h.close);
  const owner = await h.login('fixture-member'), maintainer = await h.login('fixture-admin');
  const peer = await createApp({ ...h.config, managedPublishing: { groupId: '63', groupPath: 'fixture', token: TOKEN } }, h.db);
  t.after(() => peer.app.close());
  const publication = await h.service.submit({ projectId: 1, appKey: 'sample-1', manifestPath: 'ai-app.json', commitSha: SHA, tag: DEFAULT_TAG }, TOKEN, randomUUID());
  assert.equal(publication.status, 'preview_ready', JSON.stringify(publication.error));
  const { appId } = await seedTagCatalog(h.db, h.config.audience, [], 1);
  await h.db.query('UPDATE catalog_apps SET instance_id=$1 WHERE id=$2', [h.config.gitlabUrl.replace(/\/+$/, ''), appId]);
  await h.db.query("INSERT INTO plaza_app_access(app_id,owner_id,scope,maintainer_ids) VALUES ($1,$2,'self',ARRAY[$3]::uuid[])",
    [appId, owner.user.id, maintainer.user.id]);
  const binding = randomUUID(), operation = randomUUID();
  await h.db.query("INSERT INTO managed_app_bindings(id,app_key,project_id,publish_key_digest,created_at,updated_at) VALUES ($1,'sample-1','1',$2,now(),now())",
    [binding, randomUUID()]);
  await h.db.query(`INSERT INTO managed_publish_operations(id,binding_id,idempotency_digest,request_digest,manifest_path,branch,tag,status,created_at,updated_at)
    VALUES ($1,$2,$3,'fixture','ai-app.json','main','v2.0.0','prepared',now(),now()-interval '4 minutes')`, [operation, binding, randomUUID()]);

  async function changeAccess(cancel: () => Promise<unknown>, newOwner: string) {
    const permission = "UPDATE plaza_app_access SET owner_id=$2,maintainer_ids='{}' WHERE app_id=$1";
    if (!postgres) {
      await h.db.query(permission, [appId, newOwner]);
      await assert.rejects(cancel, { statusCode: 404 });
      return;
    }
    let signalLocked!: (pid: number) => void, signalError!: (error: unknown) => void;
    let release!: () => void;
    const locked = new Promise<number>((resolve, reject) => { signalLocked = resolve; signalError = reject; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const change = h.db.transaction(async tx => {
      const row = (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM catalog_apps WHERE id=$1 FOR UPDATE', [appId])).rows[0];
      await tx.query(permission, [appId, newOwner]);
      signalLocked(row.pid);
      await released;
    });
    void change.catch(signalError);
    const blocker = await locked;
    const cancelled = assert.rejects(cancel, { statusCode: 404 }).then(() => null, error => error as Error);
    try {
      let observed = false;
      for (let attempt = 0; attempt < 50 && !observed; attempt++) {
        observed = !!(await h.db.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) LIMIT 1', [blocker])).rows.length;
        if (!observed) await delay(10);
      }
      assert.ok(observed, 'cancellation must wait for the catalog row lock');
    } finally {
      release();
      await change;
    }
    const error = await cancelled;
    if (error) throw error;
  }

  await changeAccess(() => peer.service.managementCancelPublication(publication.id, maintainer.user.id), owner.user.id);
  await changeAccess(() => peer.managed!.cancelUpload(operation, { viewerId: owner.user.id, audience: h.config.audience, identityMode: true }),
    maintainer.user.id);
  assert.equal((await h.db.query('SELECT status FROM publications WHERE id=$1', [publication.id])).rows[0].status, 'preview_ready');
  assert.equal((await h.db.query('SELECT cancelled_at FROM managed_publish_operations WHERE id=$1', [operation])).rows[0].cancelled_at, null);

  if (postgres) {
    const concurrentUpdate: Database['transaction'] = work => h.db.transaction(tx => work({
      async query<Row extends QueryResultRow>(sql: string, params?: readonly unknown[]) {
        const result = await tx.query<Row>(sql, params);
        if (sql.endsWith('GROUP BY record_kind, filter_status')) {
          await h.db.query("UPDATE publications SET status='failed' WHERE id=$1", [publication.id]);
        }
        return result;
      },
    }));
    const sourceInstance = h.config.gitlabUrl.replace(/\/+$/, '');
    const readerOptions = { sourceInstance, identityMode: true, audience: h.config.audience };
    const filters = { query: '', kind: 'publication', status: 'preview_ready', sort: 'updated_desc',
      page: 1, pageSize: 1, viewerId: maintainer.user.id, audience: h.config.audience } as const;
    const snapshot = await createPreviewAdministration({ ...h.db, transaction: concurrentUpdate }, readerOptions).pending(filters);
    assert.equal(snapshot.total, 1);
    assert.deepEqual(snapshot.items.map(item => item.id), [publication.id]);
    const refreshed = await createPreviewAdministration(h.db, readerOptions).pending(filters);
    assert.equal(refreshed.total, 0);
    assert.deepEqual(refreshed.items, []);
  }
});
