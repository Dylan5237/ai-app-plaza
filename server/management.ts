import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { managementEnabled, type Config } from './config.js';
import type { Database } from './domain/database.js';
import { DomainError } from './domain/errors.js';
import { uploadHasPublicationSql, uploadVisibilitySql, type ManagedPublisher } from './domain/managed-publisher.js';
import { createPreviewAdministration } from './domain/preview-administration.js';
import type { PlazaService } from './domain/service.js';
import { registerManagementEditor } from './management-editor.js';
import { registerManagementLifecycle } from './management-lifecycle.js';

interface UploadRow {
  id: string;
  app_key: string;
  tag: string;
  status: string;
  created_at: string | Date;
  updated_at: string | Date;
}

const iso = (value: string | Date) => new Date(value).toISOString();

function searchParam(query: string, params: unknown[]): string {
  params.push(`%${query.trim().replace(/[\\%_]/g, '\\$&')}%`);
  return `$${params.length}`;
}

export function registerManagement(app: FastifyInstance, config: Config, db: Database, service: PlazaService, managed?: ManagedPublisher) {
  if (!managementEnabled(config)) return;
  registerManagementLifecycle(app, config, db, service, managed);
  registerManagementEditor(app, config, db, service, managed);
  const sourceInstance = new URL(config.gitlabUrl).toString().replace(/\/+$/, '');
  const publications = createPreviewAdministration(db, { includeConfirmed: true, identityMode: !!config.tiangong, sourceInstance, audience: config.audience });
  const paging = z.object({
    query: z.string().max(200).default(''),
    page: z.coerce.number().int().min(1).max(100000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  }).strict();

  app.get('/api/management/pending', async request => {
    const filters = paging.extend({
      kind: z.enum(['all', 'publication', 'upload']).default('all'),
      status: z.enum(['all', 'preview_ready', 'checking', 'failed', 'expired', 'uploading']).default('all'),
      sort: z.enum(['updated_desc', 'updated_asc', 'created_desc']).default('updated_desc'),
    }).parse(request.query);
    return publications.pending({ ...filters, viewerId: request.plazaUserId, audience: config.audience }, managed);
  });

  app.get('/api/management/publications', async request => {
    const options = paging.extend({
      status: z.enum(['all', 'preview_ready', 'checking', 'failed', 'expired']).default('all'),
    }).parse(request.query);
    return publications.list({ ...options, viewerId: request.plazaUserId });
  });

  app.get('/api/management/publications/:id', async request => {
    const id = z.object({ id: z.string().uuid() }).strict().parse(request.params).id;
    const result = await service.managementPublication(id, request.plazaUserId);
    return config.analytics ? { ...result, analyticsEnabled: true } : result;
  });

  const confirmation = z.object({
    revision: z.number().int().positive(),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict();
  const emptyBody = z.object({}).strict();
  app.post('/api/management/publications/:id/confirm', async request => {
    const id = z.object({ id: z.string().uuid() }).strict().parse(request.params).id;
    return service.managementConfirm(id, confirmation.parse(request.body), request.plazaUserId);
  });
  app.post('/api/management/publications/:id/retry', async request => {
    const id = z.object({ id: z.string().uuid() }).strict().parse(request.params).id;
    emptyBody.parse(request.body ?? {});
    return service.managementRetry(id, request.plazaUserId);
  });
  app.post('/api/management/publications/:id/cancel', async request => {
    const id = z.object({ id: z.string().uuid() }).strict().parse(request.params).id;
    emptyBody.parse(request.body ?? {});
    return service.managementCancelPublication(id, request.plazaUserId);
  });
  app.post('/api/management/uploads/:id/cancel', async request => {
    const id = z.object({ id: z.string().uuid() }).strict().parse(request.params).id;
    emptyBody.parse(request.body ?? {});
    if (!managed) throw new DomainError(503, 'MANAGED_PUBLISH_DISABLED', '当前服务未启用统一托管发布。');
    return managed.cancelUpload(id, { viewerId: request.plazaUserId, audience: config.audience, identityMode: !!config.tiangong });
  });

  app.get('/api/management/uploads', async request => {
    const options = paging.parse(request.query);
    const params: unknown[] = [sourceInstance, config.audience];
    if (config.tiangong) params.push(request.plazaUserId ?? null);
    let where = `NOT (${uploadHasPublicationSql}) AND operation.cancelled_at IS NULL
      AND ${uploadVisibilitySql('$1', '$2', config.tiangong ? '$3::uuid' : undefined)}`;
    if (options.query.trim()) {
      const pattern = searchParam(options.query, params);
      where += ` AND (binding.app_key ILIKE ${pattern} OR operation.tag ILIKE ${pattern})`;
    }
    const total = Number((await db.query<{ total: number | string }>(
      `SELECT count(*) AS total FROM managed_publish_operations AS operation
       JOIN managed_app_bindings AS binding ON binding.id = operation.binding_id WHERE ${where}`,
      params,
    )).rows[0]?.total ?? 0);
    params.push(options.pageSize, (options.page - 1) * options.pageSize);
    const rows = await db.query<UploadRow>(`SELECT operation.id, binding.app_key, operation.tag,
        operation.status, operation.created_at, operation.updated_at
      FROM managed_publish_operations AS operation
      JOIN managed_app_bindings AS binding ON binding.id = operation.binding_id
      WHERE ${where} ORDER BY operation.created_at DESC, operation.id DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return {
      items: rows.rows.map(row => ({
        id: row.id, appKey: row.app_key, version: row.tag,
        status: row.status, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
      })),
      total, page: options.page, pageSize: options.pageSize,
    };
  });
}
