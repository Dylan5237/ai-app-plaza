import { appAccessPredicate, publicationScopeSql } from './app-access.js';
import type { Database } from './database.js';
import { DomainError } from './errors.js';
import { uploadHasPublicationSql, uploadVisibilitySql, uploadRecentSql, type ManagedPublisher } from './managed-publisher.js';
import type { AppView, PublicationChange, PublicationStatus } from './service.js';

export type AdminPreviewStatus = 'all' | 'preview_ready' | 'expired' | 'checking' | 'failed';
export interface AdminPreviewSummary {
  id: string; name: string; appKey: string; version: string;
  maintainers: Array<string | { name: string; nameEn?: string }>;
  status: PublicationStatus; expired: boolean;
  createdAt: string; updatedAt: string; expiresAt: string;
  nextAction: string; error?: { code: string; message: string };
}
interface RecordRow {
  id: string; app_key: string; version: string; manifest: any;
  status: PublicationStatus; created_at: string | Date; updated_at: string | Date;
  expires_at: string | Date; next_action: string; error_code: string | null;
  error_message: string | null; preview_jsonb?: any;
}
const PUBLICATION_STATUSES = "status IN ('checking', 'preview_ready', 'failed')";
const BASE = `${PUBLICATION_STATUSES} AND confirmed_at IS NULL`;
const FIELDS = `id, submission->>'appKey' AS app_key,
  COALESCE(preview_jsonb->>'version', preview_jsonb->'manifest'->>'projectVersion', '') AS version,
  preview_jsonb->'manifest' AS manifest, status, created_at, updated_at, expires_at,
  next_action, error_code, error_message`;
const iso = (value: string | Date) => new Date(value).toISOString();
const json = (value: any) => typeof value === 'string' ? JSON.parse(value) : value;

const pendingStages = {
  preview_ready: '等待确认', checking: '来源核验中', failed: '发布未完成', expired: '预览已过期',
  prepared: '上传已占位', project_ready: '项目已准备', commit_ready: '源码已上传',
  tag_ready: '版本已创建', release_ready: '正在生成预览', submitted: '预览已生成',
} as const;
type PendingKind = 'publication' | 'upload';
type PendingStatus = AdminPreviewStatus | 'uploading';
type PendingStage = keyof typeof pendingStages;
interface PendingRow extends Omit<RecordRow, 'status' | 'expires_at' | 'next_action'> {
  record_kind: PendingKind;
  status: PendingStage;
  filter_status: Exclude<PendingStatus, 'all'>;
  expires_at: string | Date | null;
  next_action: string | null;
  confirmed: boolean;
  confirm_locked: boolean;
  edit_locked: boolean;
  managed_source: boolean;
  recent: boolean;
}

const pendingOrder = {
  updated_desc: 'updated_at DESC, created_at DESC, record_kind, id',
  updated_asc: 'updated_at ASC, created_at ASC, record_kind, id',
  created_desc: 'created_at DESC, record_kind, id',
} as const;

function manifestMatches(manifest: string, pattern: string) {
  return `COALESCE(${manifest}->>'name', '') ILIKE ${pattern}
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(${manifest}->'maintainers') = 'array'
        THEN ${manifest}->'maintainers' ELSE '[]'::jsonb END
    ) AS maintainer(value) WHERE
      (CASE WHEN jsonb_typeof(value) = 'string' THEN value #>> '{}' ELSE '' END) ILIKE ${pattern}
      OR COALESCE(value->>'name', '') ILIKE ${pattern} OR COALESCE(value->>'nameEn', '') ILIKE ${pattern})`;
}

function applicationSummary(row: Pick<RecordRow, 'manifest' | 'app_key' | 'version'>) {
  const manifest = json(row.manifest) || {};
  const maintainers = Array.isArray(manifest.maintainers) ? manifest.maintainers.flatMap((m: any) => {
    if (typeof m === 'string') return [m];
    if (m && typeof m.name === 'string') return [{ name: m.name, ...(typeof m.nameEn === 'string' ? { nameEn: m.nameEn } : {}) }];
    return [];
  }) : [];
  return {
    name: typeof manifest.name === 'string' ? manifest.name : row.app_key || '待核验应用',
    appKey: row.app_key || '', version: row.version, maintainers,
  };
}

function summary(row: RecordRow): AdminPreviewSummary {
  return {
    id: row.id, ...applicationSummary(row),
    status: row.status, expired: new Date(row.expires_at).getTime() <= Date.now(),
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), expiresAt: iso(row.expires_at),
    nextAction: row.next_action,
    ...(row.error_code && row.error_message ? { error: { code: row.error_code, message: row.error_message } } : {}),
  };
}

// This reader deliberately does not use publication(id, ticket): reading an expired
// publication there clears credentials. Administration must only SELECT safe fields.
export function createPreviewAdministration(db: Database, options: {
  includeConfirmed?: boolean; identityMode?: boolean; sourceInstance?: string; audience?: string;
} = {}) {
  const listBase = options.includeConfirmed ? PUBLICATION_STATUSES : BASE;
  const identityMode = options.identityMode;
  const sourceInstance = options.sourceInstance;
  const configAudience = options.audience;
  const appMatch = (instanceParameter?: string) => `a.project_id=publications.submission->>'projectId'
    AND a.app_key=publications.submission->>'appKey'${instanceParameter ? ` AND a.instance_id=${instanceParameter}` : ''}`;
  function addParam(params: unknown[], value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    params.push(value);
    return `$${params.length}`;
  }
  function visibleTo(instanceParameter?: string, audienceParameter?: string, actor?: string): string {
    const matchingApp = appMatch(instanceParameter);
    const scope = publicationScopeSql(instanceParameter, audienceParameter);
    if (!actor) return `${scope} AND identity_required=false
      AND NOT EXISTS(SELECT 1 FROM plaza_publication_actors pa WHERE pa.publication_id=publications.id)
      AND NOT EXISTS(SELECT 1 FROM catalog_apps a JOIN plaza_app_access ap ON ap.app_id=a.id WHERE ${matchingApp})`;
    return `${scope} AND (EXISTS(SELECT 1 FROM plaza_publication_actors pa WHERE pa.publication_id=publications.id AND pa.user_id=${actor}
        AND NOT EXISTS(SELECT 1 FROM catalog_apps a WHERE ${matchingApp}))
      OR EXISTS(SELECT 1 FROM catalog_apps a WHERE ${matchingApp}
        AND ${appAccessPredicate(actor, true)}))`;
  }
  return {
    async list(options: { query: string; status: AdminPreviewStatus; page: number; pageSize?: number; viewerId?: string }) {
      if (identityMode && !options.viewerId) throw new DomainError(401, 'LOGIN_REQUIRED', '请登录后查看本人的发布候选。');
      const params: unknown[] = [];
      const instance = addParam(params, sourceInstance);
      const audience = addParam(params, configAudience);
      const viewer = addParam(params, options.viewerId);
      let where = `${listBase} AND ${visibleTo(instance, audience, viewer && `${viewer}::uuid`)}`;
      if (options.query.trim()) {
        params.push(`%${options.query.trim().replace(/[\\%_]/g, '\\$&')}%`);
        const pattern = `$${params.length}`;
        where += ` AND (COALESCE(submission->>'appKey', '') ILIKE ${pattern}
          OR ${manifestMatches("preview_jsonb->'manifest'", pattern)})`;
      }
      const stats = (await db.query<any>(`SELECT count(*) AS all,
        count(*) FILTER (WHERE expires_at > now() AND status = 'preview_ready') AS preview_ready,
        count(*) FILTER (WHERE expires_at <= now()) AS expired,
        count(*) FILTER (WHERE expires_at > now() AND status = 'checking') AS checking,
        count(*) FILTER (WHERE expires_at > now() AND status = 'failed') AS failed
        FROM publications WHERE ${where}`, params)).rows[0];
      const counts = Object.fromEntries(Object.entries(stats).map(([key, value]) => [key, Number(value)])) as Record<AdminPreviewStatus, number>;
      if (options.status === 'expired') where += ' AND expires_at <= now()';
      else if (options.status !== 'all') {
        params.push(options.status);
        where += ` AND expires_at > now() AND status = $${params.length}`;
      }
      const pageSize = options.pageSize ?? 20;
      params.push(pageSize, (options.page - 1) * pageSize);
      const rows = await db.query<RecordRow>(`SELECT ${FIELDS} FROM publications WHERE ${where}
        ORDER BY created_at DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
      return { items: rows.rows.map(summary), total: counts[options.status], page: options.page, pageSize, counts };
    },

    async pending(filters: {
      query: string; kind: 'all' | PendingKind; status: PendingStatus; sort: keyof typeof pendingOrder;
      page: number; pageSize: number; viewerId?: string; audience: string;
    }, managed?: ManagedPublisher) {
      if (identityMode && !filters.viewerId) throw new DomainError(401, 'LOGIN_REQUIRED', '请登录后查看本人的发布候选。');
      const params: unknown[] = [];
      const instance = addParam(params, sourceInstance);
      const audience = addParam(params, configAudience ?? filters.audience)!;
      const viewer = addParam(params, filters.viewerId);
      const actor = viewer && `${viewer}::uuid`;
      const visibility = visibleTo(instance, audience, actor);
      const uploadAccess = uploadVisibilitySql(instance ?? "''", audience, identityMode ? actor : undefined);
      let matchingQuery = '';
      if (filters.query.trim()) {
        params.push(`%${filters.query.trim().replace(/[\\%_]/g, '\\$&')}%`);
        const pattern = `$${params.length}`;
        matchingQuery = `WHERE app_key ILIKE ${pattern} OR version ILIKE ${pattern} OR (version <> '' AND ('v' || ltrim(version, 'vV')) ILIKE ${pattern}) OR ${manifestMatches('manifest', pattern)}`;
      }
      const candidates = `WITH pending AS (
        SELECT ${FIELDS}, 'publication' AS record_kind,
          CASE WHEN expires_at <= now() THEN 'expired' ELSE status END AS filter_status,
          confirmed_at IS NOT NULL OR superseded_by_publication_id IS NOT NULL AS confirmed,
          EXISTS (SELECT 1 FROM plaza_publication_confirm_claims claim
            WHERE claim.publication_id=publications.id AND claim.expires_at > now()) AS confirm_locked,
          EXISTS (SELECT 1 FROM plaza_publication_edit_claims claim
            WHERE claim.publication_id=publications.id AND claim.expires_at > now()) AS edit_locked,
          EXISTS (SELECT 1 FROM managed_publish_operations op
            WHERE op.publication_id=publications.id OR op.id=publications.managed_operation_id) AS managed_source,
          false AS recent
        FROM publications WHERE ${listBase} AND ${visibility}
        UNION ALL
        SELECT operation.id, binding.app_key, operation.tag, s.manifest,
          operation.status, operation.created_at, operation.updated_at, NULL::timestamptz, NULL::text, NULL::text, NULL::text,
          'upload', 'uploading', false, false, false, false, ${uploadRecentSql}
        FROM managed_publish_operations operation JOIN managed_app_bindings binding ON binding.id=operation.binding_id
        LEFT JOIN catalog_apps a ON a.instance_id=${instance ?? "''"}
          AND a.project_id=COALESCE(operation.project_id, binding.project_id) AND a.app_key=binding.app_key
        LEFT JOIN published_snapshots s ON s.id=a.current_snapshot_id AND s.audience=${audience}
        WHERE NOT (${uploadHasPublicationSql}) AND operation.cancelled_at IS NULL AND ${uploadAccess}
      ), matching AS (SELECT * FROM pending ${matchingQuery})`;
      const { page, pageSize } = filters;
      const [groups, rows] = await db.transaction(async tx => {
        await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        const groups = (await tx.query<{ record_kind: PendingKind; filter_status: Exclude<PendingStatus, 'all'>; total: string | number }>(
          `${candidates} SELECT record_kind, filter_status, count(*) AS total FROM matching GROUP BY record_kind, filter_status`, params,
        )).rows;
        const offset = params.length;
        const rows = (await tx.query<PendingRow>(
          `${candidates} SELECT * FROM matching
           WHERE $${offset + 1} IN ('all', record_kind) AND $${offset + 2} IN ('all', filter_status)
           ORDER BY ${pendingOrder[filters.sort]} LIMIT $${offset + 3} OFFSET $${offset + 4}`,
          [...params, filters.kind, filters.status, pageSize, (page - 1) * pageSize],
        )).rows;
        return [groups, rows] as const;
      });
      const counts = { all: 0, publication: 0, upload: 0, preview_ready: 0, checking: 0, failed: 0, expired: 0, uploading: 0 };
      let total = 0;
      for (const group of groups) {
        const count = Number(group.total);
        counts.all += count;
        counts[group.record_kind] += count;
        counts[group.filter_status] += count;
        if ((filters.kind === 'all' || filters.kind === group.record_kind) &&
            (filters.status === 'all' || filters.status === group.filter_status)) total += count;
      }
      const items = await Promise.all(rows.map(async row => {
        const upload = row.record_kind === 'upload';
        const expired = row.filter_status === 'expired';
        const inProgress = upload && row.recent;
        const canConfirm = !upload && row.status === 'preview_ready' && !expired && !row.edit_locked;
        const canRetry = !upload && row.status === 'failed' && !expired && row.next_action === 'retry';
        let editDisabledReason: string | undefined;
        if (!upload) {
          if (row.edit_locked) editDisabledReason = '该预览正在保存资料修订。';
          else if (row.confirmed) editDisabledReason = '该预览已开始确认或已被替代。';
          else if (expired) editDisabledReason = '预览已过期，请重新发布。';
          else if (!canConfirm) editDisabledReason = '只有等待确认的预览可编辑。';
          else if (!managed) editDisabledReason = '当前服务未启用统一托管发布。';
          else if (!row.managed_source) editDisabledReason = '请在原来源仓库修改资料后重新发布。';
          else {
            try {
              const editor = await managed.publicationEditorContext(row.id, {
                management: true, viewerId: filters.viewerId, summaryOnly: true,
              });
              if (!editor.editable) editDisabledReason = editor.reason || '当前预览不可编辑。';
            } catch (error) {
              if (!(error instanceof DomainError) || ![401, 403, 404].includes(error.statusCode)) throw error;
              editDisabledReason = '当前预览不可访问，请刷新列表。';
            }
          }
        }
        let cancelDisabledReason: string | undefined;
        if (upload) {
          if (inProgress) cancelDisabledReason = '上传或源码准备仍在执行中。';
          else if (!managed) cancelDisabledReason = '当前服务未启用统一托管发布。';
        } else if (row.edit_locked) cancelDisabledReason = '该预览正在保存资料修订。';
        else if (row.confirmed || row.confirm_locked) cancelDisabledReason = '该预览已开始确认收录。';
        else if (row.status === 'checking' && !expired) cancelDisabledReason = '来源核验仍在执行中。';
        return {
          id: row.id, ...applicationSummary(row), recordKind: row.record_kind, status: row.status, expired,
          createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), inProgress,
          ...(row.expires_at ? { expiresAt: iso(row.expires_at) } : {}),
          ...(row.next_action ? { nextAction: row.next_action } : {}),
          ...(row.error_code && row.error_message ? { error: { code: row.error_code, message: row.error_message } } : {}),
          stageLabel: pendingStages[expired ? 'expired' : row.status],
          capabilities: {
            canView: true, canConfirm, canEdit: !upload && !editDisabledReason, canRetry, canCancel: !cancelDisabledReason,
            ...(editDisabledReason ? { editDisabledReason } : {}),
            ...(cancelDisabledReason ? { cancelDisabledReason } : {}),
          },
        };
      }));
      return { items, total, page, pageSize, counts };
    },

    async detail(id: string) {
      const params: unknown[] = [id];
      const instance = addParam(params, sourceInstance);
      const audience = addParam(params, configAudience);
      const row = (await db.query<RecordRow>(
        `SELECT ${FIELDS}, preview_jsonb FROM publications WHERE id=$1 AND ${BASE} AND ${visibleTo(instance, audience)}`, params,
      )).rows[0];
      if (!row) throw new DomainError(404, 'NOT_FOUND', '未找到未确认的发布记录');
      const stored = json(row.preview_jsonb);
      let preview: AppView | undefined;
      let change: PublicationChange | undefined;
      if (stored) {
        // Explicit projection: never forward stored envelope fields such as ticket,
        // digest, submission, encrypted GitLab credentials, or actor identifiers.
        preview = {
          id: stored.id, revision: stored.revision, manifest: stored.manifest,
          tags: stored.tags, version: stored.version, createdAt: stored.createdAt,
          updatedAt: stored.updatedAt, source: stored.source, documents: stored.documents,
        };
        if (stored.change) change = {
          kind: stored.change.kind,
          ...(stored.change.previousVersion ? { previousVersion: stored.change.previousVersion } : {}),
          changedFields: stored.change.changedFields,
        };
      }
      return { ...summary(row), ...(preview ? { preview } : {}), ...(change ? { change } : {}) };
    },
  };
}
