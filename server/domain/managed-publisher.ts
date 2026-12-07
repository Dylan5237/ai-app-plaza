import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from 'node:util';
import { DomainError, operationCancelled, publicationEditInProgress } from "./errors.js";
import { gitlabConcurrency } from "./gitlab-concurrency.js";
import type { DomainDiagnostic } from "./errors.js";
import type { Database, Queryable } from "./database.js";
import type { AppView, PlazaService, PublicationView, SubmitInput, SubmitResult } from "./service.js";
import { compareProjectVersions, decodeUtf8, manifestJson, normalizeProjectVersion, validateRepoPath, type StoredAppManifest } from "./manifest.js";
import { validateTagReuse } from './tags.js';
import { parseTree, type ParseError } from "jsonc-parser";
import { hasConflictingInstallSource, isDependencyManifestPath, isInstallRelevantPath, validateDistributionBytes, validateDistributionPath } from './distribution.js';
import { appendBusinessFact } from './analytics-journal.js';
import { appAccessPredicate } from './app-access.js';
import type { Config } from '../config.js';

const MAX_FILES = 1_000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 20 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_DOCUMENT_BYTES = 512 * 1024;
const MAX_COMMIT_ACTIONS = 100;
const API_TIMEOUT_MS = 30_000;
const API_RESPONSE_BYTES = 8 * 1024 * 1024;
const EDITOR_CONTEXT_REASONS = {
  notManaged: "当前应用没有对应的托管 GitLab 绑定，无法在这里修改资料。",
  managedKeyMissing: "托管应用缺少可验证的服务端密钥，无法修改资料。",
  bindingMismatch: "托管绑定与当前应用目录记录不一致，无法修改资料。",
  deleted: "应用已删除，不能修改资料；请先由维护者恢复应用。",
  unsupportedManifest: "当前 Manifest 版本不支持管理编辑器修订。",
} as const;
type ManagedEditorReason = typeof EDITOR_CONTEXT_REASONS[keyof typeof EDITOR_CONTEXT_REASONS];

interface BindingRecord {
  id: string;
  app_key: string;
  publish_key_digest: string | null;
  project_id: string | null;
  public_app_id: string | null;
}

interface OperationRecord {
  id: string;
  binding_id: string;
  idempotency_digest: string;
  request_digest: string;
  manifest_path: string;
  expected_app_revision: number | null;
  base_commit_sha: string | null;
  project_id: string | null;
  branch: string;
  commit_sha: string | null;
  publication_id: string | null;
  cancelled_at: Date | string | null;
  tag: string;
  operation_kind: "full_source" | "metadata_patch";
  status: "prepared" | "project_ready" | "commit_ready" | "tag_ready" | "release_ready" | "submitted";
  created_at: Date | string;
}

function operationHasUploadedSource(operation: OperationRecord): boolean {
  return operation.status === "commit_ready" || operation.status === "tag_ready" ||
    operation.status === "release_ready" || operation.status === "submitted";
}

interface GitLabProject {
  id?: string | number;
  name?: string;
  path?: string;
  web_url?: string;
  created_at?: string;
  visibility?: string;
  namespace?: { id?: string | number; full_path?: string };
  builds_access_level?: string;
  shared_runners_enabled?: boolean;
  default_branch?: string | null;
  empty_repo?: boolean;
  permissions?: {
    project_access?: { access_level?: number } | null;
    group_access?: { access_level?: number } | null;
  };
}

interface TreeEntry {
  id?: string;
  name?: string;
  path?: string;
  type?: string;
  mode?: string;
}

interface GitLabCommit {
  id?: string;
  message?: string;
  parent_ids?: string[];
}

interface GitLabTag {
  name?: string;
  commit?: { id?: string };
}

interface GitLabRelease {
  tag_name?: string;
  commit?: { id?: string };
}

interface InputFile {
  path: string;
  content: string;
}

interface ValidatedBundle {
  appKey: string;
  manifestPath: string;
  files: Map<string, Uint8Array>;
  manifest: ReturnType<typeof manifestJson>;
  requestDigest: string;
}

interface ManagedPublisherConfig {
  db: Database;
  audience: string;
  gitlabUrl: string;
  gitlabToken: string;
  groupId: string;
  secret: string;
  service: PlazaService;
  analytics?: Config['analytics'];
}

export interface ManagedSubmitInput {
  appKey: string;
  manifestPath: string;
  files: InputFile[];
  managedAppId?: string;
  expectedAppRevision?: number;
}

export interface ManagedEditorContext {
  app: AppView;
  editable: boolean;
  reason?: ManagedEditorReason;
  suggestedVersion?: string;
}

export interface ManagedMetadataEditInput {
  expectedAppRevision: number;
  manifest: unknown;
  documents: Record<string, string>;
}

export interface ManagedPublicationEditorContext {
  app?: AppView;
  editable: boolean;
  reason?: string;
  expectedAppRevision?: number;
  suggestedVersion?: string;
}

export type ManagedPublicationEditResult =
  | { mode: 'private'; publication: PublicationView; ticket: string; operationId: string; managedAppId: string }
  | { mode: 'management'; managementPublication: PublicationView; operationId: string; managedAppId: string };

export interface ManagedPublisher {
  validate(input: ManagedSubmitInput): Promise<{ fileCount: number; totalBytes: number }>;
  submit(
    input: ManagedSubmitInput,
    publishKey: string,
    idempotencyKey: string,
  ): Promise<SubmitResult & { managedAppId: string; sourceUploaded: true }>;
  receipt(publishKey: string, idempotencyKey: string): Promise<
    | (SubmitResult & { managedAppId: string; sourceUploaded: true })
    | { status: "recovery_required"; nextAction: "retry_original"; managedAppId: string; recoveryRequired: true; sourceUploaded: boolean; operationStatus: OperationRecord["status"] }
  >;
  current(managedAppId: string, publishKey: string): Promise<{
    managedAppId: string;
    appKey: string;
    projectId?: string;
    appId?: string;
    revision: number;
    version?: string;
  }>;
  findByAppId(appId: string): Promise<{ managedAppId: string; projectId: string; appKey: string } | undefined>;
  isUploadActive(id: string): boolean;
  cancelUpload(id: string, options: { viewerId?: string; audience: string; identityMode?: boolean }): Promise<{ cancelled: true }>;
  editorContext(appId: string, viewerId?: string): Promise<ManagedEditorContext>;
  editMetadata(
    appId: string,
    input: ManagedMetadataEditInput,
    idempotencyKey: string,
    viewerId?: string,
  ): Promise<SubmitResult & { operationId: string; managedAppId: string; sourceUploaded: true }>;
  publicationEditorContext(
    publicationId: string,
    options: { management: boolean; ticket?: string; viewerId?: string; summaryOnly?: boolean },
  ): Promise<ManagedPublicationEditorContext>;
  editPublicationMetadata(
    publicationId: string,
    input: ManagedMetadataEditInput,
    idempotencyKey: string,
    options: { management: boolean; ticket?: string; viewerId?: string },
  ): Promise<ManagedPublicationEditResult>;
}

// These predicates also apply to the list of unfinished management uploads.
export const uploadRecentSql = "(COALESCE(operation.active_lease_until > now(), false) OR operation.updated_at > now() - interval '2 minutes')";
export const uploadHasPublicationSql = `operation.publication_id IS NOT NULL OR EXISTS (
  SELECT 1 FROM publications WHERE managed_operation_id=operation.id
)`;
export function uploadScopeSql(instance: string, audience: string): string {
  const appMatch = `a.instance_id=${instance}
    AND a.project_id=COALESCE(operation.project_id, binding.project_id) AND a.app_key=binding.app_key`;
  const sameKey = `(a2.id=binding.public_app_id OR (a2.project_id=COALESCE(operation.project_id, binding.project_id) AND a2.app_key=binding.app_key))`;
  return `((binding.source_instance=${instance} AND operation.audience=${audience})
    OR ((binding.source_instance IS NULL OR binding.source_instance=${instance})
      AND (operation.audience IS NULL OR operation.audience=${audience})
      AND EXISTS (SELECT 1 FROM catalog_apps a JOIN published_snapshots s ON s.id=a.current_snapshot_id
        WHERE ${appMatch} AND s.audience=${audience})
      AND NOT EXISTS (SELECT 1 FROM catalog_apps a2 LEFT JOIN published_snapshots s2 ON s2.id=a2.current_snapshot_id
        WHERE ${sameKey} AND (
          (binding.source_instance IS NULL AND a2.instance_id<>${instance})
          OR (operation.audience IS NULL AND a2.instance_id=${instance} AND s2.audience IS DISTINCT FROM ${audience})
        ))))`;
}
export function uploadVisibilitySql(instance: string, audience: string, actor?: string): string {
  const appMatch = `a.instance_id=${instance}
    AND a.project_id=COALESCE(operation.project_id, binding.project_id) AND a.app_key=binding.app_key`;
  const access = actor
    ? `EXISTS (SELECT 1 FROM catalog_apps a JOIN published_snapshots s ON s.id=a.current_snapshot_id
      WHERE ${appMatch} AND s.audience=${audience} AND ${appAccessPredicate(actor, true)})`
    : `NOT EXISTS (SELECT 1 FROM catalog_apps a LEFT JOIN published_snapshots s ON s.id=a.current_snapshot_id
      WHERE ${appMatch} AND (s.audience IS DISTINCT FROM ${audience}
        OR EXISTS (SELECT 1 FROM plaza_app_access ap WHERE ap.app_id=a.id)))`;
  return `${uploadScopeSql(instance, audience)} AND ${access}`;
}

class GitLabApiError extends Error {
  constructor(readonly status: number) {
    super("GitLab API request failed.");
  }
}

interface GitAction {
  action: "create" | "update" | "delete";
  file_path: string;
  encoding?: "base64";
  content?: string;
}

interface TreeValue {
  blobId: string;
  mode: string;
}

export function createManagedPublisher(config: ManagedPublisherConfig): ManagedPublisher {
  const secret = Buffer.from(config.secret, "utf8");
  if (secret.byteLength < 32) throw new Error("Managed publisher secret must be at least 32 bytes.");
  if (!/^[1-9]\d{0,19}$/.test(config.groupId) || !Number.isSafeInteger(Number(config.groupId))) {
    throw new Error("A numeric GitLab namespace id is required.");
  }
  if (typeof config.gitlabToken !== "string" || !config.gitlabToken || /[\r\n\u0000]/.test(config.gitlabToken)) {
    throw new Error("A server-side GitLab token is required.");
  }
  const groupId = config.groupId;
  const groupIdNumber = Number(groupId);
  const api = new GitLabWriter(config.gitlabUrl, config.gitlabToken);
  const instanceId = gitlabInstanceId(config.gitlabUrl);
  const locks = new Map<string, Promise<void>>();
  const activeOperationIds = new Map<string, object>();

  async function touchUploadLease(operationId: string, leaseUntil?: string): Promise<string> {
    const result = await config.db.query<{ lease: string }>(
      `UPDATE managed_publish_operations SET active_lease_until=clock_timestamp() + interval '3 minutes', updated_at=now()
       WHERE id=$1 AND cancelled_at IS NULL
         AND (CASE WHEN $2::timestamptz IS NULL THEN active_lease_until IS NULL OR active_lease_until <= clock_timestamp()
           ELSE active_lease_until=$2 AND active_lease_until > clock_timestamp() END)
       RETURNING active_lease_until::text AS lease`, [operationId, leaseUntil ?? null],
    );
    if (result.rows[0]) return result.rows[0].lease;
    if (!leaseUntil && (await config.db.query('SELECT id FROM managed_publish_operations WHERE id=$1 AND cancelled_at IS NULL', [operationId])).rows.length) {
      throw new DomainError(409, 'UPLOAD_IN_PROGRESS', '上传或源码准备仍在执行中，请等待当前操作完成后重试。');
    }
    throw operationCancelled();
  }

  async function withActiveOperation<T>(id: string, work: (advance: () => Promise<string>) => Promise<T>): Promise<T> {
    let lease = await touchUploadLease(id);
    const run = {};
    activeOperationIds.set(id, run);
    try {
      return await work(async () => {
        lease = await touchUploadLease(id, lease);
        return lease;
      });
    } finally {
      if (activeOperationIds.get(id) === run) activeOperationIds.delete(id);
      // A stalled request must not clear a successor's lease.
      await config.db.query('UPDATE managed_publish_operations SET active_lease_until=NULL WHERE id=$1 AND active_lease_until=$2::timestamptz',
        [id, lease]).catch(() => undefined);
    }
  }

  async function withKeyLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => gate);
    locks.set(key, queued);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (locks.get(key) === queued) locks.delete(key);
    }
  }

  function keyDigest(publishKey: string): string {
    return createHmac("sha256", secret).update("managed-publish-key-v1\0").update(publishKey).digest("hex");
  }

  function idempotencyDigest(bindingId: string, value: string): string {
    return createHmac("sha256", secret).update(`managed-idempotency-v1\0${bindingId}\0`).update(value).digest("hex");
  }

  function assertTagReuse(tags: string[], existingTags: string[], manifestPath: string): void {
    try {
      validateTagReuse(tags, existingTags);
    } catch (error) {
      if (!(error instanceof DomainError) || error.statusCode !== 400) throw error;
      throw bundleFailure(
        "TAG_NAME_MISMATCH",
        "tags",
        "能力标签名称与当前目录规范不一致，请复用已有标签名称。",
        "从当前目录标签列表中选择规范名称后重新校验。",
        { path: manifestPath, field: "tags" },
        config.gitlabToken,
      );
    }
  }

  async function validateInput(input: ManagedSubmitInput): Promise<ValidatedBundle> {
    const bundle = validateBundle(input, config.gitlabToken, 'full_source', config.gitlabUrl);
    assertTagReuse(bundle.manifest.tags, await config.service.tags(), bundle.manifestPath);
    return bundle;
  }

  async function loadOwnedBinding(input: ManagedSubmitInput, keyHash: string, tags: string[]): Promise<{ binding: BindingRecord; isNew: boolean }> {
    if (input.managedAppId !== undefined) {
      if (!isUuid(input.managedAppId)) throw ownerError();
      const result = await config.db.query<BindingRecord>(
        'SELECT * FROM managed_app_bindings WHERE id=$1 AND (source_instance IS NULL OR source_instance=$2)',
        [input.managedAppId, instanceId],
      );
      const binding = result.rows[0];
      if (!binding?.publish_key_digest || !constantEqual(binding.publish_key_digest, keyHash) || binding.app_key !== input.appKey) throw ownerError();
      return { binding, isNew: false };
    }

    const found = (await config.db.query<BindingRecord>(
      'SELECT * FROM managed_app_bindings WHERE publish_key_digest=$1 AND (source_instance IS NULL OR source_instance=$2)',
      [keyHash, instanceId],
    )).rows[0];
    if (found) {
      if (!found.publish_key_digest || found.app_key !== input.appKey) throw ownerError();
      return { binding: found, isNew: false };
    }

    // Reject a new request before creating a binding. Existing operations must
    // first be matched by owner, idempotency key and request digest.
    assertTagReuse(tags, await config.service.tags(), input.manifestPath);
    const id = randomUUID();
    const now = new Date();
    const inserted = await config.db.query<BindingRecord>(
      `INSERT INTO managed_app_bindings (id, app_key, publish_key_digest, created_at, updated_at, source_instance)
       VALUES ($1, $2, $3, $4, $4, $5) ON CONFLICT (publish_key_digest) DO NOTHING RETURNING *`,
      [id, input.appKey, keyHash, now, instanceId],
    );
    if (inserted.rows[0]) return { binding: inserted.rows[0], isNew: true };
    const raced = (await config.db.query<BindingRecord>(
      'SELECT * FROM managed_app_bindings WHERE publish_key_digest=$1 AND (source_instance IS NULL OR source_instance=$2)',
      [keyHash, instanceId],
    )).rows[0];
    if (!raced?.publish_key_digest || raced.app_key !== input.appKey) throw ownerError();
    return { binding: raced, isNew: false };
  }

  async function findOperation(bindingId: string, digest: string): Promise<OperationRecord | undefined> {
    const operation = (await config.db.query<OperationRecord>(
      'SELECT * FROM managed_publish_operations WHERE binding_id=$1 AND idempotency_digest=$2 AND (audience IS NULL OR audience=$3)',
      [bindingId, digest, config.audience],
    )).rows[0];
    if (operation?.cancelled_at) throw operationCancelled();
    return operation;
  }

  async function updateOperation(operation: OperationRecord, fields: Partial<Pick<OperationRecord, "project_id" | "base_commit_sha" | "commit_sha" | "publication_id" | "status">>): Promise<OperationRecord> {
    const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
    if (!entries.length) return operation;
    const assignments = entries.map(([column], index) => `${column} = $${index + 2}`).join(", ");
    const params = [operation.id, ...entries.map(([, value]) => value)];
    const sql = `UPDATE managed_publish_operations SET ${assignments}, updated_at=now()
      WHERE id=$1 AND cancelled_at IS NULL RETURNING *`;
    if (!config.analytics || !fields.status) {
      const result = await config.db.query<OperationRecord>(sql, params);
      if (!result.rows[0]) throw operationCancelled();
      return result.rows[0];
    }
    return config.db.transaction(async tx => {
      const previous = (await tx.query<OperationRecord>('SELECT * FROM managed_publish_operations WHERE id=$1 FOR UPDATE', [operation.id])).rows[0];
      const result = await tx.query<OperationRecord>(sql, params);
      const current = result.rows[0];
      if (!current) throw operationCancelled();
      if (previous && previous.status !== current.status) await appendBusinessFact(tx, 'managed_publish_operations', operation.id, config.analytics, 'managed_publish_stage_changed', {
        publishOperationId: operation.id, fromStage: previous.status, toStage: current.status,
      });
      return current;
    });
  }

  async function updateBindingProject(binding: BindingRecord, projectId: string): Promise<BindingRecord> {
    const result = await config.db.query<BindingRecord>(
      `UPDATE managed_app_bindings SET project_id=COALESCE(project_id, $2), updated_at=$3, source_instance=$4
       WHERE id=$1 AND (source_instance IS NULL OR source_instance=$4) RETURNING *`,
      [binding.id, projectId, new Date(), instanceId],
    );
    const updated = result.rows[0];
    if (!updated || updated.project_id !== projectId) throw stateConflict();
    return updated;
  }

  async function updateBindingApp(binding: BindingRecord, appId: string | undefined): Promise<BindingRecord> {
    // This column is only the first seen candidate id. Pending candidates can
    // have different ids; catalog_apps is the authority after confirmation.
    if (!appId || binding.public_app_id) return binding;
    const result = await config.db.query<BindingRecord>(
      `UPDATE managed_app_bindings SET public_app_id=COALESCE(public_app_id, $2), updated_at=$3, source_instance=$4
       WHERE id=$1 AND (source_instance IS NULL OR source_instance=$4) RETURNING *`,
      [binding.id, appId, new Date(), instanceId],
    );
    return result.rows[0] ?? binding;
  }

  async function ensureUpdateOwnership(
    binding: BindingRecord,
    input: ManagedSubmitInput,
    bundle: ValidatedBundle,
  ): Promise<string | null> {
    if (input.managedAppId === undefined) {
      if (input.expectedAppRevision !== undefined) throw ownerError();
      return null;
    }
    if (!binding.project_id) throw ownerError();
    if (!Number.isInteger(input.expectedAppRevision) || input.expectedAppRevision! < 0) {
      throw new DomainError(400, "VALIDATION_FAILED", "更新必须提供当前应用 revision；首次预览的后续修订使用 revision 0。");
    }
    const catalogAppId = await findCatalogAppId(binding);
    if (!catalogAppId) {
      if (input.expectedAppRevision === 0) return null;
      throw new DomainError(409, "REVISION_CONFLICT", "该应用尚未收录。请使用 revision 0 修订首次预览。");
    }
    if (input.expectedAppRevision === 0) {
      throw new DomainError(409, "REVISION_CONFLICT", "应用已收录，请读取当前 revision 后再提交更新。");
    }
    // The publish key was verified against this fixed source binding above. Read
    // only internal revision facts here; an anonymous catalog read must stay closed.
    const app = (await config.db.query(`SELECT a.project_id,a.app_key,a.revision,s.version,s.commit_sha,
      COALESCE(l.status,'published') AS lifecycle_status FROM catalog_apps a
      JOIN published_snapshots s ON s.id=a.current_snapshot_id
      LEFT JOIN catalog_app_lifecycle l ON l.app_id=a.id WHERE a.id=$1`, [catalogAppId])).rows[0];
    if (!app || app.project_id !== binding.project_id || app.app_key !== binding.app_key) {
      throw ownerError();
    }
    if (app.lifecycle_status === "deleted") {
      throw new DomainError(409, "APP_DELETED", "已删除的应用不能提交更新。请先由维护者恢复应用状态。");
    }
    if (app.revision !== input.expectedAppRevision) {
      throw new DomainError(409, "REVISION_CONFLICT", "广场应用已更新。请重新读取当前 revision 和版本，再生成新的上传请求。");
    }
    const difference = compareProjectVersions(bundle.manifest.projectVersion, app.version);
    if (difference === undefined || difference <= 0) {
      throw new DomainError(409, "VERSION_NOT_NEWER", "更新版本必须高于广场当前版本，请准备新的 projectVersion 后重新提交。");
    }
    return app.commit_sha;
  }

  async function findCatalogAppId(binding: BindingRecord): Promise<string | undefined> {
    if (!binding.project_id) return undefined;
    const result = await config.db.query<{ id: string }>(
      `SELECT app.id
         FROM catalog_apps AS app
        WHERE app.instance_id = $1 AND app.project_id = $2 AND app.app_key = $3`,
      [instanceId, binding.project_id, binding.app_key],
    );
    return result.rows[0]?.id;
  }

  async function loadEditorContext(appId: string, viewerId?: string): Promise<{
    context: ManagedEditorContext;
    binding?: BindingRecord;
  }> {
    if (!isUuid(appId)) throw new DomainError(400, "VALIDATION_FAILED", "应用 ID 格式无效。");
    const app = await config.service.app(appId, { includeHidden: true, viewerId, management: !!viewerId });
    const binding = (await config.db.query<BindingRecord>(
      `SELECT binding.*
         FROM managed_app_bindings AS binding
         JOIN catalog_apps AS catalog
           ON catalog.project_id = binding.project_id AND catalog.app_key = binding.app_key
        WHERE catalog.id = $1 AND catalog.instance_id = $2`,
      [app.id, instanceId],
    )).rows[0];
    if (!binding) return { context: { app, editable: false, reason: EDITOR_CONTEXT_REASONS.notManaged } };
    if (!binding.publish_key_digest) return { context: { app, editable: false, reason: EDITOR_CONTEXT_REASONS.managedKeyMissing } };
    if (!binding.project_id || binding.project_id !== app.source.projectId || binding.app_key !== app.manifest.appKey ||
        await findCatalogAppId(binding) !== app.id) {
      return { context: { app, editable: false, reason: EDITOR_CONTEXT_REASONS.bindingMismatch } };
    }
    if (app.lifecycle?.status === "deleted") return { context: { app, editable: false, reason: EDITOR_CONTEXT_REASONS.deleted }, binding };
    if (app.manifest.schemaVersion !== "2") return { context: { app, editable: false, reason: EDITOR_CONTEXT_REASONS.unsupportedManifest }, binding };
    const operations = await config.db.query<{ tag: string }>(
      "SELECT tag FROM managed_publish_operations WHERE binding_id = $1",
      [binding.id],
    );
    return {
      binding,
      context: {
        app,
        editable: true,
        suggestedVersion: suggestNextPatchVersion([
          app.version,
          ...operations.rows.map(({ tag }) => tag),
        ]),
      },
    };
  }

  async function createOperation(
    binding: BindingRecord,
    input: ManagedSubmitInput,
    bundle: ValidatedBundle,
    idemDigest: string,
    baseCommitSha: string | null,
    operationKind: OperationRecord["operation_kind"],
  ): Promise<{ operation: OperationRecord; isNew: boolean }> {
    const id = randomUUID();
    const tag = `v${normalizeProjectVersion(bundle.manifest.projectVersion)!}`;
    const branch = `plaza-upload-${id}`;
    const now = new Date();
    const insertOperation = async (tx: Queryable) => {
    const inserted = await tx.query<OperationRecord>(
      `INSERT INTO managed_publish_operations (
         id, binding_id, idempotency_digest, request_digest, manifest_path,
         expected_app_revision, base_commit_sha, branch, tag, operation_kind, status, created_at, updated_at, audience
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'prepared', $11, $11, $12)
       ON CONFLICT (binding_id, idempotency_digest) DO NOTHING RETURNING *`,
      [id, binding.id, idemDigest, bundle.requestDigest, bundle.manifestPath, input.expectedAppRevision ?? null,
        baseCommitSha, branch, tag, operationKind, now, config.audience],
    );
    if (inserted.rows[0]) {
      const registered = config.analytics && (binding.project_id || binding.public_app_id)
        ? (binding.project_id
          ? (await tx.query<{ id: string }>(
              'SELECT id FROM catalog_apps WHERE instance_id = $1 AND project_id = $2 AND app_key = $3',
              [instanceId, binding.project_id, binding.app_key],
            )).rows[0]
          : (await tx.query<{ id: string }>('SELECT id FROM catalog_apps WHERE id=$1', [binding.public_app_id])).rows[0])
        : undefined;
      await appendBusinessFact(tx, 'managed_publish_operations', id, config.analytics, 'publish_operation_received', {
        publishOperationId: id, attemptId: id, attemptStartedAt: now.toISOString(), publishMode: 'managed',
        publishKind: operationKind === 'metadata_patch' ? 'metadata_edit' : registered ? 'update' : 'new',
      });
      await appendBusinessFact(tx, 'managed_publish_operations', id, config.analytics, 'managed_publish_stage_changed', {
        publishOperationId: id, fromStage: 'none', toStage: 'prepared',
      });
      return inserted.rows[0];
    }
    return undefined;
    };
    const created = config.analytics ? await config.db.transaction(insertOperation) : await insertOperation(config.db);
    if (created) return { operation: created, isNew: true };
    const raced = await findOperation(binding.id, idemDigest);
    if (!raced) throw stateConflict();
    if (raced.request_digest !== bundle.requestDigest || raced.operation_kind !== operationKind) throw idempotencyConflict();
    return { operation: raced, isNew: false };
  }

  async function submitWithBinding(
    input: ManagedSubmitInput,
    bundle: ValidatedBundle,
    binding: BindingRecord,
    idempotencyKey: string,
    operationKind: OperationRecord["operation_kind"],
    isNewBinding = false,
    overrideBaseCommitSha?: string,
    replacement?: { replacesPublicationId: string; replaceActorUserId?: string; editClaimId?: string },
  ): Promise<{ result: SubmitResult & { managedAppId: string; sourceUploaded: true }; operationId: string }> {
    const idemDigest = idempotencyDigest(binding.id, idempotencyKey);
    let operation = await findOperation(binding.id, idemDigest);
    if (operation && (operation.request_digest !== bundle.requestDigest || operation.operation_kind !== operationKind ||
        (overrideBaseCommitSha !== undefined && operation.base_commit_sha !== overrideBaseCommitSha))) throw idempotencyConflict();
    if (operation && operation.expected_app_revision !== null && input.managedAppId !== binding.id) throw ownerError();

    if (!input.managedAppId && !isNewBinding && !operation && (binding.project_id || binding.public_app_id)) {
      throw ownerError();
    }

    let isNewOperation = false;
    if (!operation) {
      if (!isNewBinding) assertTagReuse(bundle.manifest.tags, await config.service.tags(), bundle.manifestPath);
      const ownershipBaseSha = await ensureUpdateOwnership(binding, input, bundle);
      if (isNewBinding && (input.managedAppId !== undefined || input.expectedAppRevision !== undefined)) throw ownerError();
      await ensureVersionIsNewForBinding(binding, bundle);
      const baseCommitSha = overrideBaseCommitSha ?? ownershipBaseSha;
      const created = await createOperation(binding, input, bundle, idemDigest, baseCommitSha, operationKind);
      operation = created.operation;
      isNewOperation = created.isNew;
    }
    return withActiveOperation(operation.id, async renewUploadLease => {
      const current = await findOperation(binding.id, idemDigest);
      if (!current) throw stateConflict();
      const advance = async () => {
        if (replacement?.editClaimId) {
          const claim = await config.db.query(
            `UPDATE plaza_publication_edit_claims SET expires_at=clock_timestamp() + interval '5 minutes'
             WHERE claim_id=$1 AND expires_at > clock_timestamp() RETURNING claim_id`, [replacement.editClaimId],
          );
          if (!claim.rows.length) throw publicationEditInProgress();
        }
        return renewUploadLease();
      };
      return runSubmitAttempt(binding, current, bundle, isNewOperation, advance, replacement);
    });
  }

  async function runSubmitAttempt(
    binding: BindingRecord,
    operation: OperationRecord,
    bundle: ValidatedBundle,
    isNewOperation: boolean,
    advance: () => Promise<string>,
    replacement?: { replacesPublicationId: string; replaceActorUserId?: string; editClaimId?: string },
  ): Promise<{ result: SubmitResult & { managedAppId: string; sourceUploaded: true }; operationId: string }> {
    if (!config.analytics || operation.status === 'submitted') {
      const result = await processOperation(binding, operation, bundle, advance, replacement);
      return { result, operationId: operation.id };
    }
    const attemptId = isNewOperation ? operation.id : randomUUID();
    const startedAt = isNewOperation ? new Date(operation.created_at).toISOString() : new Date().toISOString();
    if (!isNewOperation) {
      try { await config.db.transaction(tx => appendBusinessFact(tx, 'managed_publish_operations', operation.id, config.analytics, 'publication_retry_requested', {
        publishOperationId: operation.id, publicationId: operation.publication_id, attemptId, attemptStartedAt: startedAt, retryKind: 'recover',
      })); } catch { console.error('统计重试起点未记录，原业务操作继续'); }
    }
    const finish = async (result: 'success' | 'failure' | 'unknown', code?: string) => {
      try { await config.db.transaction(tx => appendBusinessFact(tx, 'managed_publish_operations', operation.id, config.analytics, 'publish_attempt_finished', {
        publishOperationId: operation.id, attemptId, attemptStartedAt: startedAt, attemptKind: isNewOperation ? 'submit' : 'recover',
        result, resultRevision: 1, durationMs: Math.max(0, Date.now() - new Date(startedAt).getTime()), safeErrorCode: code || null,
      })); } catch { console.error('统计结果暂未记录，原业务结果不受影响'); }
    };
    try {
      const result = await processOperation(binding, operation, bundle, advance, replacement);
      await finish(result.status === 'failed' ? 'failure' : 'success');
      return { result, operationId: operation.id };
    } catch (error) {
      await finish(error instanceof DomainError && error.statusCode < 500 ? 'failure' : 'unknown', error instanceof DomainError ? error.code : undefined);
      throw error;
    }
  }

  async function ensureVersionIsNewForBinding(binding: BindingRecord, bundle: ValidatedBundle): Promise<void> {
    const rows = await config.db.query<{ tag: string }>(
      "SELECT tag FROM managed_publish_operations WHERE binding_id = $1",
      [binding.id],
    );
    const candidate = normalizeProjectVersion(bundle.manifest.projectVersion)!;
    if (rows.rows.some(({ tag }) => {
      const previous = normalizeProjectVersion(tag);
      return previous !== undefined && compareProjectVersions(candidate, previous) !== 1;
    })) {
      throw new DomainError(409, "VERSION_NOT_NEWER", "同一托管应用的新预览必须使用高于此前候选的 projectVersion；GitLab tag 和 Release 不会移动或覆盖。");
    }
  }

  async function ensureProject(binding: BindingRecord, advance: () => Promise<string>): Promise<GitLabProject> {
    if (binding.project_id) {
      const project = await api.getProject(binding.project_id);
      assertManagedProject(project, groupId);
      return project;
    }
    const path = `${binding.app_key}-${binding.id.replaceAll("-", "").slice(0, 16)}`;
    let project = await api.findManagedProject(groupId, path);
    if (!project) {
      let createError: unknown;
      await advance();
      try {
        project = await api.createProject({
          name: `${path} · AI 应用广场`,
          path,
          namespace_id: groupIdNumber,
          visibility: "private",
          initialize_with_readme: false,
          builds_access_level: "disabled",
          shared_runners_enabled: false,
        });
      } catch (error) {
        createError = error;
        // A lost POST response is resolved by the deterministic namespace/path pair.
        // A failed readback is unknown state, even when the POST returned a 4xx.
        try {
          project = await api.findManagedProject(groupId, path);
        } catch {
          throw gitlabUnavailable();
        }
        if (!project) {
          if (createError instanceof GitLabApiError && isProjectCreateRejectionStatus(createError.status)) {
            throw managedProjectCreateRejected(createError.status);
          }
          throw gitlabUnavailable();
        }
      }
    }
    assertManagedProject(project, groupId);
    return project;
  }

  async function processOperation(
    bindingInput: BindingRecord,
    operationInput: OperationRecord,
    bundle: ValidatedBundle,
    advance: () => Promise<string>,
    replacement?: { replacesPublicationId: string; replaceActorUserId?: string; editClaimId?: string },
  ): Promise<SubmitResult & { managedAppId: string; sourceUploaded: true }> {
    let binding = bindingInput;
    let operation = operationInput;
    const inputFor = (sha: string) => ({ projectId: operation.project_id!, appKey: bundle.appKey,
      manifestPath: bundle.manifestPath, commitSha: sha, tag: operation.tag,
      ...(operation.expected_app_revision === null ? {} : { expectedAppRevision: operation.expected_app_revision }) });
    const existingPublicationId = operation.publication_id ?? (operation.commit_sha && operation.project_id
      ? (await config.db.query<{ id: string }>(
          'SELECT id FROM publications WHERE managed_operation_id = $1 ORDER BY created_at DESC LIMIT 1',
          [operation.id],
        )).rows[0]?.id
      : undefined);
    if (existingPublicationId && operation.commit_sha && operation.project_id) {
      await advance();
      let result = await config.service.managedReceipt(existingPublicationId, inputFor(operation.commit_sha));
      if (result.status === 'checking') {
        await advance();
        result = await config.service.resumeCheckingPublication(existingPublicationId, inputFor(operation.commit_sha), replacement?.editClaimId);
      }
      await advance();
      const appId = result.preview?.id ?? result.appId;
      binding = await updateBindingApp(binding, appId);
      const targetPubId = result.originalPublicationId ?? result.id;
      if (result.status !== 'checking' && (operation.status !== 'submitted' || operation.publication_id !== targetPubId)) {
        operation = await updateOperation(operation, { status: 'submitted', publication_id: targetPubId });
      }
      return { ...result, managedAppId: binding.id, sourceUploaded: true };
    }
    let project: GitLabProject;
    try { project = await ensureProject(binding, advance); }
    catch (error) { if (error instanceof DomainError) throw error; throw gitlabUnavailable(); }
    const projectId = requireProjectId(project.id);
    await advance();
    binding = await updateBindingProject(binding, projectId);
    if (operation.status === "prepared") operation = await updateOperation(operation, { project_id: projectId, status: "project_ready" });
    if (operation.project_id !== projectId) throw stateConflict();

    const sourcePending = operation.status === "project_ready";
    let commitSha: string;
    if (sourcePending) {
      commitSha = await ensureCommits(projectId, operation, bundle, project, advance);
      await advance();
      operation = await updateOperation(operation, { commit_sha: commitSha, status: "commit_ready" });
    } else {
      if (!operation.commit_sha) throw stateConflict();
      commitSha = operation.commit_sha;
      const [head, commit] = await Promise.all([api.getBranch(projectId, operation.branch), api.getCommit(projectId, commitSha)]);
      const marker = parseCommitMarker(commit.message ?? "");
      if (head !== commitSha || commit.id?.toLowerCase() !== commitSha || !marker || marker.operationId !== operation.id ||
          marker.requestDigest !== operation.request_digest || marker.batch !== marker.total) {
        throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "已完成源码的固定提交或操作分支已变化，已停止恢复。");
      }
    }
    if (operation.status === "commit_ready" || operation.status === "tag_ready") {
      const [tag, release] = await Promise.all([api.getTag(projectId, operation.tag), api.getRelease(projectId, operation.tag)]);
      await advance();
      await ensureTag(projectId, operation.tag, commitSha, tag);
      if (operation.status === "commit_ready") operation = await updateOperation(operation, { status: "tag_ready" });
      await advance();
      await ensureRelease(projectId, operation.tag, commitSha, operation.id, operation.request_digest, release);
      operation = await updateOperation(operation, { status: "release_ready" });
    }

    let result: SubmitResult;
    const uploadLeaseUntil = await advance();
    try {
      result = await config.service.submit({
        projectId,
        appKey: bundle.appKey,
        manifestPath: bundle.manifestPath,
        commitSha,
        tag: operation.tag,
        ...(operation.expected_app_revision === null ? {} : { expectedAppRevision: operation.expected_app_revision }),
      }, config.gitlabToken, `managed:${operation.id}`, {
        mode: 'managed',
        operationId: operation.id,
        uploadLeaseUntil,
        ...replacement,
      });
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError(503, "PUBLICATION_FAILED", "源码已上传至 GitLab，但广场预览暂时不可用。请使用相同幂等键重试。");
    }
    await advance();
    const appId = result.preview?.id ?? result.appId;
    binding = await updateBindingApp(binding, appId);
    operation = await updateOperation(operation, { status: "submitted", publication_id: result.originalPublicationId ?? result.id });
    return { ...result, managedAppId: binding.id, sourceUploaded: true };
  }

  async function ensureCommits(projectId: string, operation: OperationRecord, bundle: ValidatedBundle, project: GitLabProject,
    advance: () => Promise<string>): Promise<string> {
    const branchHead = await api.getBranch(projectId, operation.branch);
    if (!branchHead && operation.commit_sha) {
      throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "已记录的托管上传分支无法读取，已停止重复创建源码。");
    }
    // Revision 0 means no confirmed catalog entry, not an empty Git repository.
    // Repair old project_ready operations too, before any new commit is posted.
    // An existing branch must retain its original base for batch recovery.
    // GitLab can preconfigure a default branch name before any commit exists.
    // An empty repository needs no base unless we already recorded source.
    const previous = !branchHead && !operation.base_commit_sha
      ? (await config.db.query<OperationRecord>(
        `SELECT * FROM managed_publish_operations
          WHERE binding_id = $1 AND project_id = $2 AND id <> $3 AND commit_sha IS NOT NULL
          ORDER BY created_at DESC, id DESC`,
        [operation.binding_id, projectId, operation.id],
      )).rows
      : [];
    if (!branchHead && !operation.base_commit_sha &&
        (previous.length > 0 || (project.empty_repo !== true && (project.empty_repo === false || project.default_branch)))) {
      let baseSha: string | undefined;
      for (const candidate of previous) {
        let commit: GitLabCommit;
        try { commit = await api.getCommit(projectId, candidate.commit_sha!); }
        catch (error) {
          if (error instanceof GitLabApiError && error.status === 404) {
            throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "此前记录的托管提交无法读取，已停止创建修订分支。");
          }
          throw gitlabUnavailable();
        }
        const marker = parseCommitMarker(commit.message ?? "");
        if (commit.id?.toLowerCase() !== candidate.commit_sha || !marker ||
            marker.operationId !== candidate.id || marker.requestDigest !== candidate.request_digest ||
            marker.batch < 1 || marker.batch > marker.total) {
          throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "此前托管提交与应用记录不一致，已停止创建修订分支。");
        }
        if (marker.batch === marker.total) {
          baseSha = candidate.commit_sha!;
          break;
        }
      }
      if (!baseSha) {
        throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "已有 GitLab 仓库缺少可核验的完整托管提交，已停止创建修订分支。");
      }
      // Freeze the base before POST, including an interruption before the first
      // commit. Concurrent retries must use the same persisted SHA.
      const saved = await config.db.query<OperationRecord>(
        `UPDATE managed_publish_operations
            SET base_commit_sha = COALESCE(base_commit_sha, $2), updated_at = $3
          WHERE id = $1 AND commit_sha IS NULL AND cancelled_at IS NULL RETURNING *`,
        [operation.id, baseSha, new Date()],
      );
      if (!saved.rows[0]?.base_commit_sha) {
        const current = (await config.db.query<{ cancelled_at: Date | null }>(
          'SELECT cancelled_at FROM managed_publish_operations WHERE id=$1',
          [operation.id],
        )).rows[0];
        if (current?.cancelled_at) throw operationCancelled();
        throw stateConflict();
      }
      operation = saved.rows[0];
    }
    const baseEntries = operation.base_commit_sha
      ? await api.getTree(projectId, operation.base_commit_sha)
      : new Map<string, TreeValue>();
    const actions = operation.operation_kind === "metadata_patch"
      ? buildOverlayActions(baseEntries, bundle.files)
      : buildActions(baseEntries, bundle.files);
    if (actions.length === 0) {
      if (!operation.base_commit_sha) throw stateConflict();
      return operation.base_commit_sha;
    }
    const batches: GitAction[][] = [];
    for (let index = 0; index < actions.length; index += MAX_COMMIT_ACTIONS) {
      batches.push(actions.slice(index, index + MAX_COMMIT_ACTIONS));
    }
    let expected = new Map(baseEntries);

    let completed = 0;
    let verifiedHead = operation.base_commit_sha ?? undefined;
    if (branchHead) {
      const commit = await api.getCommit(projectId, branchHead);
      const marker = parseCommitMarker(commit.message ?? "");
      if (!marker || marker.operationId !== operation.id || marker.requestDigest !== operation.request_digest || marker.total !== batches.length) {
        throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "托管上传分支与本次请求不一致，已停止以保护已有 Git 历史。");
      }
      if (marker.batch < 1 || marker.batch > batches.length) throw stateConflict();
      for (let index = 0; index < marker.batch; index++) expected = applyActions(expected, batches[index]!);
      await api.assertTree(projectId, branchHead, expected);
      completed = marker.batch;
      verifiedHead = branchHead;
      await advance();
      await updateOperation(operation, { commit_sha: branchHead });
    }

    for (let index = completed; index < batches.length; index++) {
      const batch = index + 1;
      const batchActions = batches[index]!;
      const nextExpected = applyActions(expected, batchActions);
      const marker = `Operation-ID: ${operation.id}\nRequest-Digest: ${operation.request_digest}\nBatch: ${batch}/${batches.length}`;
      const commitMessage = `AI 应用广场托管上传\n\n${marker}`;
      const payload: Record<string, unknown> = {
        branch: operation.branch,
        commit_message: commitMessage,
        actions: batchActions,
      };
      if (batch === 1 && operation.base_commit_sha) payload.start_sha = operation.base_commit_sha;

      let postError: unknown;
      await advance();
      try {
        const created = await api.createCommit(projectId, payload);
        const createdMarker = parseCommitMarker(created.message ?? "");
        const parent = completed === 0 && index === 0 ? operation.base_commit_sha : verifiedHead;
        if (isSha(created.id) && createdMarker?.operationId === operation.id && createdMarker.requestDigest === operation.request_digest &&
            createdMarker.batch === batch && createdMarker.total === batches.length && Array.isArray(created.parent_ids) &&
            (parent ? created.parent_ids.length === 1 && created.parent_ids[0]?.toLowerCase() === parent : created.parent_ids.length === 0)) {
          verifiedHead = created.id!.toLowerCase();
          expected = nextExpected;
          await updateOperation(operation, { commit_sha: verifiedHead });
          continue;
        }
        // A missing/invalid response is an uncertain result, not permission to POST again.
      } catch (error) {
        if (error instanceof DomainError && error.code === 'OPERATION_CANCELLED') throw error;
        postError = error;
      }
      let recoveredHead: string | undefined;
      try { recoveredHead = await api.getBranch(projectId, operation.branch); }
      catch { throw gitlabUnavailable(); }
      if (!recoveredHead) {
        assertCommitNotRejected(postError);
        if (postError) throw gitlabUnavailable();
        throw new DomainError(503, "SOURCE_UNAVAILABLE", "GitLab 已接收源码但暂时无法核验提交。请使用相同幂等键重试。");
      }
      const recoveredCommit = await api.getCommit(projectId, recoveredHead);
      const recoveredMarker = parseCommitMarker(recoveredCommit.message ?? "");
      if (recoveredMarker?.operationId === operation.id && recoveredMarker.requestDigest === operation.request_digest && recoveredMarker.total === batches.length && recoveredMarker.batch === batch) {
        await api.assertTree(projectId, recoveredHead, nextExpected);
        expected = nextExpected;
        verifiedHead = recoveredHead;
        await advance();
        await updateOperation(operation, { commit_sha: recoveredHead });
        continue;
      }
      if (recoveredMarker?.operationId === operation.id && recoveredMarker.requestDigest === operation.request_digest && recoveredMarker.total === batches.length && recoveredMarker.batch === batch - 1) {
        await api.assertTree(projectId, recoveredHead, expected);
        assertCommitNotRejected(postError);
        // The request did not advance the branch. A same-key retry can safely post it again.
        throw new DomainError(503, "SOURCE_UNAVAILABLE", "GitLab 尚未确认本批源码提交。请使用相同幂等键重试。");
      }
      throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "GitLab 托管上传分支与本次提交不一致，已停止继续写入。");
    }
    const finalHead = await api.getBranch(projectId, operation.branch);
    if (!finalHead) throw gitlabUnavailable();
    if (finalHead !== verifiedHead) throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "操作分支已被其他提交改变，已停止发布。");
    await api.assertTree(projectId, finalHead, expected);
    return finalHead;
  }

  async function ensureTag(projectId: string, tag: string, commitSha: string, existing: GitLabTag | undefined): Promise<void> {
    if (existing) {
      if (existing.commit?.id?.toLowerCase() !== commitSha.toLowerCase()) throw tagConflict();
      return;
    }
    let postError: unknown;
    try {
      const created = await api.createTag(projectId, tag, commitSha);
      if (created?.name === tag && created.commit?.id?.toLowerCase() === commitSha) return;
    } catch (error) {
      postError = error;
    }
    const recovered = await api.getTag(projectId, tag).catch(() => undefined);
    if (recovered?.commit?.id?.toLowerCase() === commitSha.toLowerCase()) return;
    if (recovered) throw tagConflict();
    if (postError) throw gitlabUnavailable();
    throw new DomainError(503, "SOURCE_UNAVAILABLE", "GitLab 暂未确认版本 tag。请使用相同幂等键重试。");
  }

  async function ensureRelease(projectId: string, tag: string, commitSha: string, operationId: string, requestDigest: string, existing: GitLabRelease | undefined): Promise<void> {
    if (existing) {
      if (existing.tag_name !== tag || existing.commit?.id?.toLowerCase() !== commitSha.toLowerCase()) throw releaseConflict();
      return;
    }
    let postError: unknown;
    try {
      const created = await api.createRelease(projectId, {
        tag_name: tag,
        name: tag,
        description: `AI 应用广场托管上传\n\nOperation-ID: ${operationId}\nRequest-Digest: ${requestDigest}`,
      });
      if (created?.tag_name === tag && created.commit?.id?.toLowerCase() === commitSha) return;
    } catch (error) {
      postError = error;
    }
    const recovered = await api.getRelease(projectId, tag).catch(() => undefined);
    if (recovered?.tag_name === tag && recovered.commit?.id?.toLowerCase() === commitSha.toLowerCase()) return;
    if (recovered) throw releaseConflict();
    if (postError) throw gitlabUnavailable();
    throw new DomainError(503, "SOURCE_UNAVAILABLE", "GitLab 暂未确认版本 Release。请使用相同幂等键重试。");
  }

  function buildMetadataBundle(
    current: AppView,
    binding: BindingRecord,
    expectedAppRevision: number,
    input: ManagedMetadataEditInput,
  ) {
    const files: InputFile[] = [
      { path: current.source.manifestPath, content: Buffer.from(JSON.stringify(input.manifest), "utf8").toString("base64") },
      ...Object.entries(input.documents).sort(([left], [right]) => compareStrings(left, right))
        .map(([path, text]) => ({ path, content: Buffer.from(text, "utf8").toString("base64") })),
    ];
    const submitInput: ManagedSubmitInput = {
      appKey: binding.app_key,
      manifestPath: current.source.manifestPath,
      managedAppId: binding.id,
      expectedAppRevision,
      files,
    };
    const bundle = validateBundle(submitInput, config.gitlabToken, "metadata_patch", config.gitlabUrl);
    assertMetadataIdentity(current.manifest, bundle.manifest, input.documents);
    return { submitInput, bundle };
  }

  async function loadPublicationSourceRow(publicationId: string) {
    return (await config.db.query<OperationRecord & {
      publish_key_digest: string | null;
      binding_app_key: string;
      binding_project_id: string | null;
      pub_status: string;
      pub_confirmed_at: Date | string | null;
      pub_superseded_by: string | null;
    }>(
      `SELECT op.*, b.publish_key_digest, b.app_key AS binding_app_key, b.project_id AS binding_project_id,
              p.status AS pub_status, p.confirmed_at AS pub_confirmed_at, p.superseded_by_publication_id AS pub_superseded_by
         FROM publications AS p
         JOIN managed_publish_operations AS op
           ON (op.publication_id = p.id OR op.id = p.managed_operation_id)
         JOIN managed_app_bindings AS b ON b.id = op.binding_id
        WHERE p.id = $1 AND (b.source_instance IS NULL OR b.source_instance=$2)
          AND (op.audience IS NULL OR op.audience=$3)
        ORDER BY op.created_at DESC
        LIMIT 1`,
      [publicationId, instanceId, config.audience],
    )).rows[0];
  }

  async function loadPublicationEditorContext(
    publicationId: string,
    options: { management: boolean; ticket?: string; viewerId?: string; summaryOnly?: boolean },
  ): Promise<{
    context: ManagedPublicationEditorContext;
    binding?: BindingRecord;
    sourceOperation?: Awaited<ReturnType<typeof loadPublicationSourceRow>>;
    pubView?: PublicationView;
    catalogAppId?: string;
  }> {
    if (!isUuid(publicationId)) throw new DomainError(400, "VALIDATION_FAILED", "发布 ID 格式无效。");
    const pubView = options.management
      ? await config.service.managementPublication(publicationId, options.viewerId)
      : await config.service.publication(publicationId, options.ticket ?? '', options.viewerId);
    if (pubView.requiresIdentity) {
      throw new DomainError(401, 'LOGIN_REQUIRED', '请在天宫同源入口登录后编辑本次预览。');
    }
    const sourceRow = await loadPublicationSourceRow(publicationId);
    if (!sourceRow) {
      return {
        context: {
          ...(pubView.preview ? { app: pubView.preview } : {}),
          editable: false,
          reason: '当前预览不是统一托管发布，请修改来源仓库后重新生成预览。',
        },
        pubView,
      };
    }
    const binding: BindingRecord = {
      id: sourceRow.binding_id,
      app_key: sourceRow.binding_app_key,
      publish_key_digest: sourceRow.publish_key_digest,
      project_id: sourceRow.binding_project_id,
      public_app_id: null,
    };
    if (!binding.publish_key_digest) {
      return {
        context: { ...(pubView.preview ? { app: pubView.preview } : {}), editable: false, reason: EDITOR_CONTEXT_REASONS.managedKeyMissing },
        binding, sourceOperation: sourceRow, pubView,
      };
    }
    if (!binding.project_id || binding.project_id !== sourceRow.project_id || !sourceRow.commit_sha) {
      return {
        context: { ...(pubView.preview ? { app: pubView.preview } : {}), editable: false, reason: EDITOR_CONTEXT_REASONS.bindingMismatch },
        binding, sourceOperation: sourceRow, pubView,
      };
    }
    if (pubView.status !== 'preview_ready') {
      return {
        context: { ...(pubView.preview ? { app: pubView.preview } : {}), editable: false, reason: '当前预览状态不支持直接编辑，仅等待确认的预览可直接修订。' },
        binding, sourceOperation: sourceRow, pubView,
      };
    }
    if (new Date(pubView.expiresAt).getTime() <= Date.now()) {
      return {
        context: { ...(pubView.preview ? { app: pubView.preview } : {}), editable: false, reason: '此预览已过期，不能再编辑；请重新提交新预览。' },
        binding, sourceOperation: sourceRow, pubView,
      };
    }
    if (sourceRow.pub_confirmed_at || sourceRow.pub_superseded_by) {
      return {
        context: { ...(pubView.preview ? { app: pubView.preview } : {}), editable: false, reason: '该预览已开始确认收录或已被新修订替代，不能再编辑。' },
        binding, sourceOperation: sourceRow, pubView,
      };
    }
    if (!pubView.preview) {
      return { context: { editable: false, reason: '预览资料尚未就绪，暂不能编辑。' }, binding, sourceOperation: sourceRow, pubView };
    }
    if (pubView.preview.manifest.schemaVersion !== "2") {
      return { context: { app: pubView.preview, editable: false, reason: EDITOR_CONTEXT_REASONS.unsupportedManifest }, binding, sourceOperation: sourceRow, pubView };
    }
    const catalogAppId = await findCatalogAppId(binding);
    let currentCatalogRevision = 0;
    if (catalogAppId) {
      const appRow = (await config.db.query<{ revision: number; lifecycle_status: string }>(
        `SELECT a.revision, COALESCE(l.status, 'published') AS lifecycle_status
           FROM catalog_apps a
           LEFT JOIN catalog_app_lifecycle l ON l.app_id = a.id
          WHERE a.id = $1`,
        [catalogAppId],
      )).rows[0];
      if (!appRow) return { context: { app: pubView.preview, editable: false, reason: EDITOR_CONTEXT_REASONS.bindingMismatch }, binding, sourceOperation: sourceRow, pubView, catalogAppId };
      if (appRow.lifecycle_status === 'deleted') {
        return { context: { app: pubView.preview, editable: false, reason: EDITOR_CONTEXT_REASONS.deleted }, binding, sourceOperation: sourceRow, pubView, catalogAppId };
      }
      currentCatalogRevision = Number(appRow.revision);
    }
    const previewExpectedRevision = sourceRow.expected_app_revision ?? 0;
    if (previewExpectedRevision !== currentCatalogRevision) {
      return {
        context: {
          app: pubView.preview,
          editable: false,
          expectedAppRevision: currentCatalogRevision,
          reason: '应用已发生新版本变动，当前预览已过期，请基于最新应用状态重新提交。',
        },
        binding, sourceOperation: sourceRow, pubView, catalogAppId,
      };
    }
    const operations = options.summaryOnly ? undefined : await config.db.query<{ tag: string }>(
      "SELECT tag FROM managed_publish_operations WHERE binding_id = $1",
      [binding.id],
    );
    return {
      binding,
      sourceOperation: sourceRow,
      pubView,
      catalogAppId,
      context: {
        app: pubView.preview,
        editable: true,
        expectedAppRevision: currentCatalogRevision,
        ...(operations ? { suggestedVersion: suggestNextPatchVersion([
          pubView.preview.version,
          ...operations.rows.map(({ tag }) => tag),
        ]) } : {}),
      },
    };
  }

  return {
    async validate(input) {
      const bundle = await validateInput(input);
      let totalBytes = 0;
      for (const bytes of bundle.files.values()) totalBytes += bytes.byteLength;
      return { fileCount: bundle.files.size, totalBytes };
    },

    async submit(input, publishKey, idempotencyKey) {
      const bundle = validateBundle(input, config.gitlabToken, 'full_source', config.gitlabUrl);
      validatePublishKey(publishKey);
      validateIdempotencyKey(idempotencyKey);
      const keyHash = keyDigest(publishKey);
      return withKeyLock(keyHash, async () => {
        const loaded = await loadOwnedBinding(input, keyHash, bundle.manifest.tags);
        const submitted = await submitWithBinding(input, bundle, loaded.binding, idempotencyKey, "full_source", loaded.isNew);
        return submitted.result;
      });
    },

    async editorContext(appId, viewerId) {
      return (await loadEditorContext(appId, viewerId)).context;
    },

    async editMetadata(appId, input, idempotencyKey, viewerId) {
      validateIdempotencyKey(idempotencyKey);
      if (!input || typeof input !== "object" || !Number.isInteger(input.expectedAppRevision) || input.expectedAppRevision < 0 ||
          !input.documents || typeof input.documents !== "object" || Array.isArray(input.documents) ||
          Object.values(input.documents).some(value => typeof value !== "string")) {
        throw new DomainError(400, "VALIDATION_FAILED", "资料修订需要有效的 expectedAppRevision、Manifest 和共享文档。");
      }
      const initial = await loadEditorContext(appId, viewerId);
      if (!initial.binding || !initial.context.editable || !initial.binding.publish_key_digest) {
        throw editorUnavailable(initial.context.reason);
      }
      return withKeyLock(initial.binding.publish_key_digest, async () => {
        const current = await loadEditorContext(appId, viewerId);
        const binding = current.binding;
        if (!binding || !current.context.editable || !binding.publish_key_digest) throw editorUnavailable(current.context.reason);
        const app = current.context.app;
        const { submitInput, bundle } = buildMetadataBundle(app, binding, input.expectedAppRevision, input);
        if (input.expectedAppRevision === app.revision && !await findOperation(binding.id, idempotencyDigest(binding.id, idempotencyKey)) &&
            isDeepStrictEqual({ ...app.manifest, projectVersion: undefined }, { ...bundle.manifest, projectVersion: undefined }) &&
            isDeepStrictEqual(app.documents, input.documents)) {
          throw new DomainError(400, 'NO_METADATA_CHANGES', '应用资料没有变化，请修改内容后再保存；仅版本号变化不会创建预览。');
        }
        const submitted = await submitWithBinding(submitInput, bundle, binding, idempotencyKey, "metadata_patch");
        return { ...submitted.result, operationId: submitted.operationId };
      });
    },

    async publicationEditorContext(publicationId, options) {
      return (await loadPublicationEditorContext(publicationId, options)).context;
    },

    async editPublicationMetadata(publicationId, input, idempotencyKey, options) {
      validateIdempotencyKey(idempotencyKey);
      if (!input || typeof input !== "object" || !Number.isInteger(input.expectedAppRevision) || input.expectedAppRevision < 0 ||
          !input.documents || typeof input.documents !== "object" || Array.isArray(input.documents) ||
          Object.values(input.documents).some(value => typeof value !== "string")) {
        throw new DomainError(400, "VALIDATION_FAILED", "资料修订需要有效的 expectedAppRevision、Manifest 和共享文档。");
      }
      if (!isUuid(publicationId)) throw new DomainError(400, "VALIDATION_FAILED", "发布 ID 格式无效。");
      const initialView = options.management
        ? await config.service.managementPublication(publicationId, options.viewerId)
        : await config.service.publication(publicationId, options.ticket ?? '', options.viewerId);
      if (initialView.requiresIdentity) {
        throw new DomainError(401, 'LOGIN_REQUIRED', '请在天宫同源入口登录后编辑本次预览。');
      }
      const sourceRow = await loadPublicationSourceRow(publicationId);
      if (!sourceRow) throw editorUnavailable(EDITOR_CONTEXT_REASONS.notManaged);
      if (!sourceRow.publish_key_digest) throw editorUnavailable(EDITOR_CONTEXT_REASONS.managedKeyMissing);
      if (!sourceRow.binding_project_id || sourceRow.binding_project_id !== sourceRow.project_id || !sourceRow.commit_sha) {
        throw editorUnavailable(EDITOR_CONTEXT_REASONS.bindingMismatch);
      }
      const binding: BindingRecord = {
        id: sourceRow.binding_id,
        app_key: sourceRow.binding_app_key,
        publish_key_digest: sourceRow.publish_key_digest,
        project_id: sourceRow.binding_project_id,
        public_app_id: null,
      };
      const rejectConcurrentEdit = async (tx: Queryable) => {
        const claim = await tx.query(
          'SELECT 1 FROM plaza_publication_edit_claims WHERE publication_id=$1 AND expires_at > now() LIMIT 1', [publicationId],
        );
        if (claim.rows.length) throw publicationEditInProgress();
      };
      await rejectConcurrentEdit(config.db);
      return withKeyLock(sourceRow.publish_key_digest, async () => {
        const ensurePreWriteContext = async (expectedBaseSha?: string) => {
          const loaded = await loadPublicationEditorContext(publicationId, options);
          if (loaded.pubView?.status !== 'preview_ready' ||
              loaded.sourceOperation?.pub_confirmed_at ||
              loaded.sourceOperation?.pub_superseded_by ||
              new Date(loaded.pubView.expiresAt).getTime() <= Date.now()) {
            throw new DomainError(409, 'PUBLICATION_STATE_CONFLICT', '当前预览已失效或已被新预览替代，请刷新后编辑最新预览。');
          }
          if (loaded.context.expectedAppRevision !== undefined &&
              ((loaded.sourceOperation?.expected_app_revision ?? 0) !== loaded.context.expectedAppRevision ||
               input.expectedAppRevision !== loaded.context.expectedAppRevision)) {
            throw new DomainError(409, 'REVISION_CONFLICT', '应用状态或版本已变化，请刷新预览后重新编辑。');
          }
          if (!loaded.binding || !loaded.sourceOperation?.commit_sha || !loaded.context.editable ||
              !loaded.context.app || loaded.context.expectedAppRevision === undefined) {
            throw editorUnavailable(loaded.context.reason);
          }
          if (expectedBaseSha && loaded.sourceOperation.commit_sha !== expectedBaseSha) {
            throw idempotencyConflict();
          }
          return loaded;
        };

        const deliverEditResult = async (
          submitted: { result: SubmitResult & { managedAppId: string; sourceUploaded: true }; operationId: string },
          managedAppId: string,
        ) => {
          if (submitted.result.status === 'failed' && submitted.result.error) {
            const { code, message } = submitted.result.error;
            if (code === 'PUBLICATION_STATE_CONFLICT' || code === 'REVISION_CONFLICT') throw new DomainError(409, code, message);
            if (code === 'APP_NOT_FOUND' || code === 'PUBLICATION_NOT_FOUND') throw new DomainError(404, code, message);
            // GitLab source read errors set nextAction='retry' so the caller receives the retryable candidate + ticket.
            if (code === 'PERMISSION_DENIED' && submitted.result.nextAction !== 'retry') throw new DomainError(403, code, message);
            if (code === 'LOGIN_REQUIRED') throw new DomainError(401, code, message);
          }
          if (options.management) {
            const managementPublication = await config.service.managementPublication(submitted.result.id, options.viewerId);
            return { mode: 'management' as const, managementPublication, operationId: submitted.operationId, managedAppId };
          }
          const publication = await config.service.publication(submitted.result.id, submitted.result.ticket, options.viewerId);
          return { mode: 'private' as const, publication, ticket: submitted.result.ticket, operationId: submitted.operationId, managedAppId };
        };

        const withEditClaim = async <T>(save: (editClaimId: string) => Promise<T>): Promise<T> => {
          const editClaimId = randomUUID();
          await config.db.transaction(async tx => {
            const current = (await tx.query(
              'SELECT status, confirmed_at, superseded_by_publication_id, expires_at <= now() AS expired FROM publications WHERE id=$1 FOR UPDATE',
              [publicationId],
            )).rows[0];
            if (!current || current.status !== 'preview_ready' || current.expired ||
                current.confirmed_at || current.superseded_by_publication_id ||
                (await tx.query(
                  'SELECT 1 FROM plaza_publication_confirm_claims WHERE publication_id=$1 AND expires_at > now() LIMIT 1', [publicationId],
                )).rows.length) {
              throw new DomainError(409, 'PUBLICATION_STATE_CONFLICT', '当前预览已失效或已开始确认，请刷新后编辑最新预览。');
            }
            await rejectConcurrentEdit(tx);
            await tx.query('DELETE FROM plaza_publication_edit_claims WHERE publication_id=$1 AND expires_at <= now()', [publicationId]);
            await tx.query(
              "INSERT INTO plaza_publication_edit_claims (claim_id, publication_id, expires_at) VALUES ($1, $2, now() + interval '5 minutes')",
              [editClaimId, publicationId],
            );
          });
          try {
            return await save(editClaimId);
          } finally {
            await config.db.query('DELETE FROM plaza_publication_edit_claims WHERE claim_id=$1', [editClaimId]).catch(() => undefined);
          }
        };

        const replayOp = await findOperation(binding.id, idempotencyDigest(binding.id, idempotencyKey));
        if (replayOp) {
          if (!initialView.preview) throw stateConflict();
          const { submitInput, bundle } = buildMetadataBundle(initialView.preview, binding, input.expectedAppRevision, input);
          if (replayOp.request_digest !== bundle.requestDigest || replayOp.operation_kind !== "metadata_patch" ||
              replayOp.base_commit_sha !== sourceRow.commit_sha) {
            throw idempotencyConflict();
          }
          const existingOpPub = (await config.db.query<{ id: string; status: string }>(
            'SELECT id, status FROM publications WHERE id=$1 OR managed_operation_id=$2 ORDER BY created_at DESC LIMIT 1',
            [replayOp.publication_id, replayOp.id],
          )).rows[0];
          const save = (editClaimId?: string) => submitWithBinding(
            submitInput, bundle, binding, idempotencyKey, "metadata_patch", false, sourceRow.commit_sha!,
            { replacesPublicationId: publicationId, replaceActorUserId: options.viewerId, editClaimId },
          );
          const needsEditClaim = !existingOpPub ||
            (existingOpPub.status === 'checking' && sourceRow.pub_superseded_by !== existingOpPub.id);
          const submitted = needsEditClaim
            ? await withEditClaim(async claim => {
                await ensurePreWriteContext(replayOp.base_commit_sha ?? undefined);
                return save(claim);
              })
            : await save();
          return deliverEditResult(submitted, binding.id);
        }

        const loaded = await ensurePreWriteContext();
        const previewApp = loaded.context.app!;
        const { submitInput, bundle } = buildMetadataBundle(previewApp, loaded.binding!, input.expectedAppRevision, input);
        if (isDeepStrictEqual({ ...previewApp.manifest, projectVersion: undefined }, { ...bundle.manifest, projectVersion: undefined }) &&
            isDeepStrictEqual(previewApp.documents, input.documents)) {
          throw new DomainError(400, 'NO_METADATA_CHANGES', '应用资料没有变化，请修改内容后再保存；仅版本号变化不会创建预览。');
        }
        const submitted = await withEditClaim(editClaimId => submitWithBinding(
          submitInput, bundle, loaded.binding!, idempotencyKey, "metadata_patch", false, loaded.sourceOperation!.commit_sha!,
          { replacesPublicationId: publicationId, replaceActorUserId: options.viewerId, editClaimId },
        ));
        return deliverEditResult(submitted, loaded.binding!.id);
      });
    },

    async receipt(publishKey, idempotencyKey) {
      validatePublishKey(publishKey);
      if (!isUuid(idempotencyKey)) throw new DomainError(400, "VALIDATION_FAILED", "Idempotency-Key 必须是原发布请求使用的 UUID。");
      const keyHash = keyDigest(publishKey);
      const binding = (await config.db.query<BindingRecord>(
        'SELECT * FROM managed_app_bindings WHERE publish_key_digest=$1 AND (source_instance IS NULL OR source_instance=$2)',
        [keyHash, instanceId],
      )).rows[0];
      if (!binding) throw managedOperationNotFound();
      const digest = idempotencyDigest(binding.id, idempotencyKey);
      const operation = await findOperation(binding.id, digest);
      if (!operation) throw managedOperationNotFound();
      if (operation.cancelled_at) throw operationCancelled();
      const projectId = operation.project_id ?? binding.project_id;
      const publication = operation.commit_sha && projectId
        ? await config.service.lookupManagedReceipt({
            projectId,
            appKey: binding.app_key,
            manifestPath: operation.manifest_path,
            commitSha: operation.commit_sha,
            tag: operation.tag,
            ...(operation.expected_app_revision === null ? {} : { expectedAppRevision: operation.expected_app_revision }),
          }, config.gitlabToken, `managed:${operation.id}`)
        : undefined;
      if (publication) return { ...publication, managedAppId: binding.id, sourceUploaded: true as const };
      const latest = await findOperation(binding.id, digest);
      if (!latest) throw managedOperationNotFound();
      return {
        status: "recovery_required",
        nextAction: "retry_original",
        managedAppId: binding.id,
        recoveryRequired: true,
        sourceUploaded: operationHasUploadedSource(latest),
        operationStatus: latest.status,
      } as const;
    },

    isUploadActive(id) {
      return activeOperationIds.has(id);
    },

    async cancelUpload(id, options) {
      return config.db.transaction(async tx => {
        const operation = (await tx.query<{ project_id: string | null; app_key: string }>(
          `SELECT COALESCE(operation.project_id, binding.project_id) AS project_id, binding.app_key
             FROM managed_publish_operations operation JOIN managed_app_bindings binding ON binding.id=operation.binding_id
            WHERE operation.id=$1 AND ${uploadScopeSql('$2', '$3')} FOR UPDATE OF operation`,
          [id, instanceId, options.audience],
        )).rows[0];
        if (!operation) throw managedOperationNotFound();
        if (operation.project_id) {
          await tx.query('SELECT a.id FROM catalog_apps a WHERE a.instance_id=$1 AND a.project_id=$2 AND a.app_key=$3 FOR UPDATE OF a',
            [instanceId, operation.project_id, operation.app_key]);
        }
        // Re-read permissions and the reverse publication link after waiting for both locks.
        const row = (await tx.query<{ cancelled_at: Date | null; has_publication: boolean; recent: boolean }>(
          `SELECT operation.cancelled_at, (${uploadHasPublicationSql}) AS has_publication, ${uploadRecentSql} AS recent
           FROM managed_publish_operations operation JOIN managed_app_bindings binding ON binding.id=operation.binding_id
           WHERE operation.id=$1 AND ${uploadVisibilitySql('$2', '$3', options.identityMode ? '$4::uuid' : undefined)}`,
          options.identityMode ? [id, instanceId, options.audience, options.viewerId ?? null] : [id, instanceId, options.audience],
        )).rows[0];
        if (!row) throw managedOperationNotFound();
        if (row.cancelled_at) throw operationCancelled();
        if (row.has_publication) throw new DomainError(409, 'UPLOAD_ALREADY_SUBMITTED', '该上传已生成待收录预览，请到对应待收录记录中处理。');
        if (row.recent) {
          throw new DomainError(409, 'UPLOAD_IN_PROGRESS', '上传或源码准备仍在执行中，暂不能取消。');
        }
        await tx.query(`UPDATE managed_publish_operations SET cancelled_at=now(), updated_at=now()
          WHERE id=$1 AND publication_id IS NULL AND cancelled_at IS NULL`, [id]);
        return { cancelled: true };
      });
    },

    async current(managedAppId, publishKey) {
      validatePublishKey(publishKey);
      if (!isUuid(managedAppId)) throw ownerError();
      const binding = (await config.db.query<BindingRecord>(
        'SELECT * FROM managed_app_bindings WHERE id=$1 AND (source_instance IS NULL OR source_instance=$2)',
        [managedAppId, instanceId],
      )).rows[0];
      if (!binding?.publish_key_digest || !constantEqual(binding.publish_key_digest, keyDigest(publishKey))) throw ownerError();

      const base = {
        managedAppId: binding.id,
        appKey: binding.app_key,
        ...(binding.project_id ? { projectId: binding.project_id } : {}),
      };
      const catalogAppId = await findCatalogAppId(binding);
      if (!catalogAppId) return { ...base, revision: 0 };

      let app;
      try {
        app = await config.service.app(catalogAppId);
      } catch (error) {
        if (error instanceof DomainError) throw error;
        throw new DomainError(503, "SOURCE_UNAVAILABLE", "暂时无法读取广场应用状态，请稍后重试。");
      }
      if (app.id !== catalogAppId || app.source.projectId !== binding.project_id || app.manifest.appKey !== binding.app_key) {
        throw stateConflict();
      }
      return { ...base, appId: app.id, revision: app.revision, version: app.version };
    },

    async findByAppId(appId) {
      if (!isUuid(appId)) return undefined;
      const binding = (await config.db.query<BindingRecord>(
        `SELECT binding.*
           FROM managed_app_bindings AS binding
           JOIN catalog_apps AS app
             ON app.project_id = binding.project_id AND app.app_key = binding.app_key
           JOIN published_snapshots s ON s.id=app.current_snapshot_id
          WHERE app.id=$1 AND app.instance_id=$2 AND s.audience=$3
            AND (binding.source_instance IS NULL OR binding.source_instance=$2)`,
        [appId, instanceId, config.audience],
      )).rows[0];
      if (!binding?.project_id) return undefined;
      return { managedAppId: binding.id, projectId: binding.project_id, appKey: binding.app_key };
    },
  };
}

function validateBundle(
  input: ManagedSubmitInput,
  serverGitLabToken: string,
  operationKind: OperationRecord["operation_kind"] = "full_source",
  gitlabUrl?: string,
): ValidatedBundle {
  if (!input || typeof input !== "object" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.appKey) || input.appKey.length > 64) {
    throw bundleFailure("APP_KEY_INVALID", "app_key", "appKey 格式无效。", "使用小写字母、数字和单个连字符组成 appKey。", { field: "appKey" }, serverGitLabToken);
  }
  const manifestPath = bundleRepoPath(input.manifestPath, "Manifest 路径", "manifest_path", "manifestPath", serverGitLabToken);
  if (!Array.isArray(input.files) || input.files.length < 1 || input.files.length > MAX_FILES) {
    throw bundleFailure("FILE_COUNT_INVALID", "file_count", "源码文件数量必须在 1 到 1000 个之间。", "提交 1 到 1000 个仓库相对路径文件。", { field: "files" }, serverGitLabToken);
  }
  if (input.expectedAppRevision !== undefined && (!Number.isInteger(input.expectedAppRevision) || input.expectedAppRevision < 0)) {
    throw bundleFailure("REVISION_INVALID", "expected_app_revision", "expectedAppRevision 必须是非负整数。", "更新时提交当前非负 revision；首次发布省略该字段。", { field: "expectedAppRevision" }, serverGitLabToken);
  }
  const files = new Map<string, Uint8Array>();
  const canonicalPaths = new Map<string, string>();
  let total = 0;
  for (let index = 0; index < input.files.length; index++) {
    const entry = input.files[index];
    const entryField = `files[${index}]`;
    if (!entry || typeof entry !== "object") {
      throw bundleFailure("FILE_ENTRY_INVALID", "file_entry", "源码文件格式无效。", "每个源码文件都需要 path 和标准 Base64 content。", { field: entryField }, serverGitLabToken);
    }
    const filePath = bundleRepoPath(entry.path, "源码文件路径", "file_path", `${entryField}.path`, serverGitLabToken);
    if (typeof entry.content !== "string" || entry.content.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4 || !isCanonicalBase64(entry.content)) {
      throw bundleFailure("FILE_ENCODING_INVALID", "file_encoding", "源码文件必须是有效的标准 Base64 内容。", "将 UTF-8 文件内容编码为标准 Base64 后重试。", { path: filePath, field: `${entryField}.content` }, serverGitLabToken);
    }
    const bytes = Buffer.from(entry.content, "base64");
    if (bytes.byteLength > MAX_FILE_BYTES) {
      throw bundleFailure("FILE_SIZE_EXCEEDED", "file_size", "单个源码文件不能超过 5 MiB。", "精简该文件后重新校验。", { path: filePath }, serverGitLabToken);
    }
    total += bytes.byteLength;
    if (total > MAX_BUNDLE_BYTES) {
      throw bundleFailure("BUNDLE_SIZE_EXCEEDED", "bundle_size", "源码总大小不能超过 20 MiB。", "精简源码包后重新校验。", { path: filePath }, serverGitLabToken);
    }
    try {
      assertSafePath(filePath);
    } catch {
      throw bundleFailure("FORBIDDEN_PATH", "forbidden_path", "源码包包含禁止上传的凭据或本地配置路径。", "移除凭据文件和本地配置后重新校验。", { path: filePath }, serverGitLabToken);
    }
    const folded = filePath.normalize("NFKC").toLocaleLowerCase("en-US");
    if (canonicalPaths.has(folded)) {
      throw bundleFailure("PATH_COLLISION", "path_collision", "源码中存在重复或大小写冲突的路径。", "为每个源码文件使用唯一的规范路径。", { path: filePath }, serverGitLabToken);
    }
    canonicalPaths.set(folded, filePath);
    files.set(filePath, new Uint8Array(bytes));
    const secretOffset = findSecretMarker(bytes, serverGitLabToken);
    if (secretOffset !== undefined) {
      const text = Buffer.from(bytes).toString("utf8");
      throw bundleFailure(
        "SECRET_MARKER_FOUND",
        "secret_marker",
        "源码包含疑似访问凭据或私钥，请先移除后重新提交。",
        "删除凭据或私钥，改用安全的外部存储后重新校验。",
        { path: filePath, ...lineColumnAt(text, secretOffset) },
        serverGitLabToken,
      );
    }
  }
  for (const filePath of canonicalPaths.keys()) {
    const segments = filePath.split("/");
    for (let index = 1; index < segments.length; index++) {
      const prefix = segments.slice(0, index).join("/").normalize("NFKC").toLocaleLowerCase("en-US");
      if (canonicalPaths.has(prefix)) {
        throw bundleFailure("FILE_DIRECTORY_COLLISION", "file_directory_collision", "源码路径存在文件与目录冲突。", "调整冲突文件的路径，使文件和目录不重名。", { path: filePath }, serverGitLabToken);
      }
    }
  }
  const manifestBytes = files.get(manifestPath);
  if (!manifestBytes) {
    throw bundleFailure("MANIFEST_MISSING", "manifest_missing", "完整源码包必须包含指定的 Manifest 文件。", "在源码包中包含 manifestPath 指定的 ai-app.json。", { path: manifestPath, field: "manifestPath" }, serverGitLabToken);
  }
  if (manifestBytes.byteLength > MAX_MANIFEST_BYTES) {
    throw bundleFailure("MANIFEST_SIZE_EXCEEDED", "manifest_size", "Manifest 不能超过 64 KiB。", "精简 Manifest 后重新校验。", { path: manifestPath }, serverGitLabToken);
  }
  let manifestText: string;
  try {
    manifestText = decodeUtf8(manifestBytes, "Manifest");
  } catch {
    throw bundleFailure("MANIFEST_UTF8_INVALID", "manifest_utf8", "Manifest 必须是有效的 UTF-8 文本。", "将 Manifest 保存为有效 UTF-8 文本。", { path: manifestPath }, serverGitLabToken);
  }
  let manifest: ReturnType<typeof manifestJson>;
  try {
    manifest = manifestJson(manifestText, input.appKey);
  } catch (error) {
    throw manifestFailure(error, manifestPath, manifestText, serverGitLabToken);
  }
  for (const entry of manifest.entries) {
    if (entry.kind !== 'agent' || !entry.distribution) continue;
    const guide = files.get(entry.instructionsPath);
    if (guide && gitlabUrl && hasConflictingInstallSource(Buffer.from(guide).toString('utf8'), gitlabUrl)) {
      throw bundleFailure('INSTALL_SOURCE_CONFLICT', 'install_source', '安装说明仍包含仓库获取步骤或 GitLab 来源。',
        '将安装与升级步骤修订为广场分发包，重新校验。', { path: entry.instructionsPath, field: 'entries' }, serverGitLabToken);
    }
    for (const path of entry.distribution.files) {
      try { validateDistributionPath(path); }
      catch { throw bundleFailure('DISTRIBUTION_PATH_INVALID', 'distribution_path', '分发文件路径不允许分享。',
        '移除凭据或本地配置路径。', { path, field: 'entries' }, serverGitLabToken); }
      const bytes = files.get(path);
      if (!bytes && operationKind === 'full_source') throw bundleFailure('DISTRIBUTION_FILE_MISSING', 'distribution_file',
        '分发清单中的文件未包含在上传源码中。', '补齐清单中的必要文件后重新校验。', { path, field: 'entries' }, serverGitLabToken);
      if (!bytes) continue;
      try { validateDistributionBytes(path, bytes, serverGitLabToken); }
      catch { throw bundleFailure('DISTRIBUTION_FILE_INVALID', 'distribution_invalid', '分发文件不符合分享条件。',
        '检查文件大小、LFS 指针及疑似凭据后重新校验。', { path, field: 'entries' }, serverGitLabToken); }
      if (gitlabUrl && isInstallRelevantPath(path)
          && hasConflictingInstallSource(Buffer.from(bytes).toString('utf8'), gitlabUrl, isDependencyManifestPath(path))) {
        throw bundleFailure('INSTALL_SOURCE_CONFLICT', 'install_source', '分发文件的安装脚本或依赖仍引用 GitLab。',
          '补齐可用的安装依赖后重新校验。', { path, field: 'entries' }, serverGitLabToken);
      }
    }
  }
  const documents = new Set([manifest.docs.readme, manifest.docs.usage]);
  for (const entry of manifest.entries) if (entry.kind === "agent") documents.add(entry.instructionsPath);
  let documentBytes = 0;
  for (const docPath of documents) {
    bundleRepoPath(docPath, "共享说明路径", "document_path", "manifest", serverGitLabToken);
    const bytes = files.get(docPath);
    if (!bytes) {
      throw bundleFailure("DOCUMENT_MISSING", "document_missing", "源码包必须包含 Manifest 声明的 README、使用说明和 Agent 接入说明。", "补齐 Manifest 声明的共享说明文件后重新校验。", { path: docPath, field: "manifest.docs" }, serverGitLabToken);
    }
    if (bytes.byteLength > MAX_DOCUMENT_BYTES) {
      throw bundleFailure("DOCUMENT_SIZE_EXCEEDED", "document_size", "单份共享说明不能超过 512 KiB。", "精简该共享说明文件后重新校验。", { path: docPath }, serverGitLabToken);
    }
    documentBytes += bytes.byteLength;
    if (documentBytes > MAX_DOCUMENT_BYTES) {
      throw bundleFailure("DOCUMENT_TOTAL_SIZE_EXCEEDED", "document_total_size", "共享说明总大小不能超过 512 KiB。", "精简共享说明文件后重新校验。", { path: docPath }, serverGitLabToken);
    }
    let text: string;
    try {
      text = decodeUtf8(bytes, "共享说明");
    } catch {
      throw bundleFailure("DOCUMENT_UTF8_INVALID", "document_utf8", "共享说明必须是有效的 UTF-8 文本。", "将共享说明保存为有效 UTF-8 文本。", { path: docPath }, serverGitLabToken);
    }
    if (text.startsWith("version https://git-lfs.github.com/spec/v1\n")) {
      throw bundleFailure("LFS_POINTER_NOT_ALLOWED", "lfs_pointer", "共享说明不能是 Git LFS 指针文件。", "提交共享说明的实际文本文件，而不是 Git LFS 指针。", { path: docPath }, serverGitLabToken);
    }
  }
  const digest = createHash("sha256");
  digest.update(JSON.stringify({ appKey: input.appKey, manifestPath, expectedAppRevision: input.expectedAppRevision ?? null }));
  if (operationKind === "metadata_patch") digest.update("\0operation_kind=metadata_patch");
  for (const [filePath, bytes] of [...files.entries()].sort(([left], [right]) => compareStrings(left, right))) {
    digest.update("\0");
    digest.update(filePath, "utf8");
    digest.update("\0");
    digest.update(String(bytes.byteLength), "utf8");
    digest.update(":");
    digest.update(bytes);
  }
  return { appKey: input.appKey, manifestPath, files, manifest, requestDigest: digest.digest("hex") };
}

function bundleRepoPath(value: unknown, label: string, ruleId: string, field: string, serverGitLabToken: string): string {
  try {
    return validateRepoPath(value, label);
  } catch (error) {
    const message = error instanceof DomainError && error.message.includes("相对路径")
      ? `${label}必须是仓库根目录下的相对路径。`
      : `${label}包含不安全的路径或字符。`;
    throw bundleFailure("REPOSITORY_PATH_INVALID", ruleId, message, "使用仓库根目录下的安全相对路径。", { field }, serverGitLabToken);
  }
}

function bundleFailure(
  code: string,
  ruleId: string,
  message: string,
  suggestion: string,
  target: { path?: string; field?: string; line?: number; column?: number },
  serverGitLabToken: string,
): DomainError {
  const diagnostic: DomainDiagnostic = {
    code,
    ruleId: `managed.bundle.${ruleId}`,
    ...(safeDiagnosticPath(target.path, serverGitLabToken) ? { path: safeDiagnosticPath(target.path, serverGitLabToken) } : {}),
    ...(safeDiagnosticField(target.field) ? { field: safeDiagnosticField(target.field) } : {}),
    ...(Number.isInteger(target.line) && target.line! > 0 ? { line: target.line } : {}),
    ...(Number.isInteger(target.column) && target.column! > 0 ? { column: target.column } : {}),
    suggestion,
  };
  return new DomainError(400, "VALIDATION_FAILED", message, [diagnostic]);
}

function safeDiagnosticPath(value: unknown, serverGitLabToken: string): string | undefined {
  if (typeof value !== "string" || value.length < 1 || value.length > 512 || value.startsWith("/") || value.includes("\\") || value.includes(":")) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(value) || /(?:https?|ssh|file):\/\//i.test(value)) return undefined;
  if (serverGitLabToken.length >= 8 && value.includes(serverGitLabToken)) return undefined;
  if (/\bgl(?:pat|rt|dt|cbt|soat)-[A-Za-z0-9_-]{8,}\b/i.test(value) || /(?:password|token|secret|private[-_ ]?key)\s*[=:]/i.test(value)) return undefined;
  if (/[A-Za-z0-9_-]{32,}/.test(value)) return undefined;
  const segments = value.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === "..")) return undefined;
  return value;
}

function safeDiagnosticField(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 128 || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  if (!/^[A-Za-z][A-Za-z0-9_]*(?:(?:\.[A-Za-z][A-Za-z0-9_]*)|(?:\[\d{1,3}\]))*$/.test(value)) return undefined;
  if (/[A-Za-z0-9_-]{32,}/.test(value)) return undefined;
  return value;
}

function manifestSchemaField(pointer: string | undefined): string | undefined {
  if (!pointer?.startsWith('/')) return undefined;
  const allowed = new Set([
    'schemaVersion', 'appKey', 'name', 'summary', 'projectVersion', 'tags', 'maintainers', 'nameEn',
    'capabilities', 'scenarios', 'inputs', 'outputs', 'examples', 'request', 'expectedResult',
    'requirements', 'limitations', 'docs', 'readme', 'usage', 'entries', 'primaryEntry',
    'id', 'kind', 'label', 'url', 'instructionsPath', 'compatibility', 'artifacts', 'sha256',
    'distribution', 'type', 'files', 'delivery',
  ]);
  const parts = pointer.slice(1).split('/');
  if (parts.length > 8) return undefined;
  let field = '';
  for (const part of parts) {
    if (/^(?:0|[1-9]\d{0,2})$/.test(part) && field) field += `[${part}]`;
    else if (allowed.has(part)) field += `${field ? '.' : ''}${part}`;
    else return undefined;
  }
  return safeDiagnosticField(field);
}

function manifestFailure(error: unknown, manifestPath: string, text: string, serverGitLabToken: string): DomainError {
  if (!(error instanceof DomainError) || error.statusCode !== 400) throw error;
  const message = error.message;
  let code = "MANIFEST_INVALID";
  let ruleId = "manifest";
  let safeMessage = "Manifest 不符合发布规范。";
  let suggestion = "修正 ai-app.json 中的字段和值后重新校验。";
  let field = "manifest";
  if (message.includes("不是有效 JSON")) {
    code = "MANIFEST_JSON_INVALID"; ruleId = "manifest_json"; safeMessage = "Manifest 不是有效 JSON，或包含重复键。";
    suggestion = "修正 JSON 语法并移除重复键后重新校验。";
  } else if (message.startsWith("新发布资料需要使用 schemaVersion")) {
    code = "SCHEMA_VERSION_UNSUPPORTED"; ruleId = "schema_version"; field = "schemaVersion";
    safeMessage = "新发布资料需要使用 schemaVersion 2。"; suggestion = "将新发布资料升级到 schemaVersion 2。";
  } else if (message.startsWith("单个应用最多 3 个") || message.startsWith("能力标签须") || message.startsWith("标签规范化后")) {
    code = "CAPABILITY_TAGS_INVALID"; ruleId = "capability_tags"; field = "tags";
    safeMessage = message.startsWith("单个应用最多 3 个")
      ? "单个应用最多 3 个能力标签，请保留核心能力并优先复用已有标签。"
      : message.startsWith("能力标签须")
        ? "能力标签须为 1 至 32 个字符的非空文本。"
        : "标签规范化后不能重复。";
    suggestion = "每个应用最多使用 3 个非空且规范化后唯一的标签。";
  } else if (message.startsWith("projectVersion 必须")) {
    code = "PROJECT_VERSION_INVALID"; ruleId = "project_version"; field = "projectVersion";
    safeMessage = "projectVersion 格式无效。"; suggestion = "使用有效的 MAJOR.MINOR.PATCH 版本号。";
  } else if (message.startsWith("每位作者都必须")) {
    code = "MAINTAINER_NAME_REQUIRED"; ruleId = "maintainer_name"; field = "maintainers";
    safeMessage = "每位作者都必须填写中文姓名和英文全名或完整拼音。"; suggestion = "向作者确认并填写双语姓名，不要根据 GitLab 或 Git 配置推测。";
  } else if (message.startsWith("Manifest 不符合 ai-app.json 契约")) {
    code = "MANIFEST_SCHEMA_INVALID"; ruleId = "manifest_schema";
    const candidate = message.match(/（([^（）]{1,128})）/)?.[1];
    field = manifestSchemaField(candidate) ?? "manifest";
    safeMessage = "Manifest 不符合 ai-app.json 契约。";
  } else if (message.startsWith("请求中的 appKey")) {
    code = "APP_KEY_MISMATCH"; ruleId = "app_key_mismatch"; field = "appKey";
    safeMessage = "请求中的 appKey 与 Manifest 不一致。"; suggestion = "确保请求 appKey 与 Manifest 的 appKey 相同。";
  } else if (message.startsWith("Manifest 的文本字段")) {
    code = "MANIFEST_TEXT_EMPTY"; ruleId = "manifest_text";
    safeMessage = "Manifest 的文本字段不能为空白。";
  } else if (message.startsWith("Manifest 中的入口 ID")) {
    code = "ENTRY_ID_DUPLICATE"; ruleId = "entry_id_unique"; field = "entries";
    safeMessage = "Manifest 中的入口 ID 必须唯一。"; suggestion = "为每个入口指定唯一 ID。";
  } else if (message.startsWith("Agent 接入说明路径")) {
    code = "ENTRY_INSTRUCTIONS_PATH_INVALID"; ruleId = "entry_instructions_path"; field = "entries";
    safeMessage = "Agent 接入说明路径无效。"; suggestion = "为 Agent 入口指定仓库根目录下的相对路径。";
  } else if (message.startsWith("primaryEntry")) {
    code = "PRIMARY_ENTRY_INVALID"; ruleId = "primary_entry"; field = "primaryEntry";
    safeMessage = "primaryEntry 必须指向已声明的入口。";
  } else if (message.startsWith("docs.readme")) {
    code = "README_PATH_INVALID"; ruleId = "readme_path"; field = "docs.readme";
    safeMessage = "docs.readme 路径无效。";
  } else if (message.startsWith("docs.usage")) {
    code = "USAGE_PATH_INVALID"; ruleId = "usage_path"; field = "docs.usage";
    safeMessage = "docs.usage 路径无效。";
  } else if (message.startsWith("入口或产物 URL")) {
    code = "ENTRY_URL_INVALID"; ruleId = "entry_url"; field = "entries";
    safeMessage = "入口或产物 URL 格式无效或包含凭据。"; suggestion = "使用不含用户名或密码的 HTTP(S) 地址。";
  }
  let location: { line: number; column: number } | undefined;
  if (code === "MANIFEST_JSON_INVALID") location = firstJsonParseErrorLocation(text);
  return bundleFailure(code, ruleId, safeMessage, suggestion, {
    path: manifestPath,
    field,
    ...(location ?? {}),
  }, serverGitLabToken);
}

function firstJsonParseErrorLocation(text: string): { line: number; column: number } | undefined {
  const errors: ParseError[] = [];
  parseTree(text, errors, { disallowComments: true, allowTrailingComma: false });
  const offset = errors[0]?.offset;
  return offset === undefined ? undefined : lineColumnAt(text, offset);
}

function lineColumnAt(text: string, offset: number): { line: number; column: number } {
  const prefix = text.slice(0, Math.max(0, offset));
  const line = (prefix.match(/\n/g)?.length ?? 0) + 1;
  const lineStart = prefix.lastIndexOf("\n") + 1;
  return { line, column: [...prefix.slice(lineStart)].length + 1 };
}

function assertSafePath(filePath: string): void {
  const segments = filePath.normalize("NFKC").split("/").map((part) => part.toLocaleLowerCase("en-US"));
  const basename = segments.at(-1)!;
  const forbidden = segments.some((part) =>
    part === ".git" || part === ".worktrees" || part === "node_modules" || part === ".ssh" ||
    part === "credentials" || part === "credential" || part === "secrets" || part === "secret" ||
    part === ".aws" || part === ".azure" || part === ".kube" || part === ".mcp.json" ||
    part === ".npmrc" || part === ".pypirc" || part === ".envrc" ||
    part === ".env" || part.startsWith(".env."),
  ) || /\.(?:pem|p12|pfx|key)$/.test(basename) || /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/.test(basename) ||
    /(?:^|[._-])credentials?(?:[._-]|$)/.test(basename) ||
    ["secrets.json", "auth.json"].includes(basename);
  if (forbidden) throw new DomainError(400, "VALIDATION_FAILED", "源码包包含禁止上传的凭据或本地配置路径。");
}

function findSecretMarker(bytes: Uint8Array, serverGitLabToken: string): number | undefined {
  const text = Buffer.from(bytes).toString("utf8");
  let earliest: number | undefined;
  const patterns = [
    /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/gi,
    /\bgl(?:pat|rt|dt|cbt|soat)-[A-Za-z0-9_-]{12,}\b/gi,
    /(?:PRIVATE-TOKEN|X-GitLab-Token|GITLAB_(?:ACCESS_)?TOKEN)\s*[:=]\s*[^\s"']{8,}/gi,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match && (earliest === undefined || match.index < earliest)) earliest = match.index;
  }
  if (serverGitLabToken.length >= 8) {
    const tokenIndex = text.indexOf(serverGitLabToken);
    if (tokenIndex >= 0 && (earliest === undefined || tokenIndex < earliest)) earliest = tokenIndex;
  }
  return earliest;
}

function buildActions(previous: Map<string, TreeValue>, files: Map<string, Uint8Array>): GitAction[] {
  const actions: GitAction[] = [];
  for (const [filePath, oldValue] of previous) {
    if (!files.has(filePath)) actions.push({ action: "delete", file_path: filePath });
    else {
      const next = files.get(filePath)!;
      const blobId = gitBlobId(next);
      if (blobId !== oldValue.blobId || oldValue.mode !== "100644") {
        actions.push({ action: "update", file_path: filePath, encoding: "base64", content: Buffer.from(next).toString("base64") });
      }
    }
  }
  for (const [filePath, bytes] of files) {
    if (!previous.has(filePath)) actions.push({ action: "create", file_path: filePath, encoding: "base64", content: Buffer.from(bytes).toString("base64") });
  }
  return actions.sort((left, right) => compareStrings(left.file_path, right.file_path));
}

function buildOverlayActions(previous: Map<string, TreeValue>, files: Map<string, Uint8Array>): GitAction[] {
  const actions: GitAction[] = [];
  for (const [filePath, bytes] of files) {
    const oldValue = previous.get(filePath);
    if (!oldValue || oldValue.mode !== "100644") {
      throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "待编辑的 Manifest 或共享说明不在当前固定版本中，已停止创建或覆盖文件。");
    }
    if (gitBlobId(bytes) !== oldValue.blobId) {
      actions.push({ action: "update", file_path: filePath, encoding: "base64", content: Buffer.from(bytes).toString("base64") });
    }
  }
  return actions.sort((left, right) => compareStrings(left.file_path, right.file_path));
}

function declaredDocumentPaths(manifest: Pick<StoredAppManifest, "docs" | "entries">): string[] {
  const paths = new Set([manifest.docs.readme, manifest.docs.usage]);
  for (const entry of manifest.entries) if (entry.kind === "agent") paths.add(entry.instructionsPath);
  return [...paths].sort(compareStrings);
}

function assertMetadataIdentity(
  current: StoredAppManifest,
  candidateValue: unknown,
  documents: Record<string, string>,
): asserts candidateValue is StoredAppManifest {
  if (!candidateValue || typeof candidateValue !== "object" || Array.isArray(candidateValue)) {
    throw new DomainError(400, "VALIDATION_FAILED", "Manifest 必须是 JSON 对象。");
  }
  const candidate = candidateValue as Partial<StoredAppManifest>;
  const currentPaths = declaredDocumentPaths(current);
  const candidateDocs = candidate.docs as StoredAppManifest["docs"] | undefined;
  const candidateEntries = candidate.entries;
  const docsMatch = candidateDocs?.readme === current.docs.readme && candidateDocs?.usage === current.docs.usage;
  const entriesMatch = Array.isArray(candidateEntries) && candidateEntries.length === current.entries.length &&
    current.entries.every(previous => {
      const next = candidateEntries.find(entry => entry.id === previous.id);
      return next?.kind === previous.kind &&
        (previous.kind !== "agent" || (
          next?.kind === "agent" &&
          next.instructionsPath === previous.instructionsPath &&
          isDeepStrictEqual(next.distribution ?? null, previous.distribution ?? null)
        ));
    });
  const submittedPaths = Object.keys(documents).sort(compareStrings);
  const candidatePaths = candidateDocs && Array.isArray(candidateEntries)
    ? declaredDocumentPaths({ docs: candidateDocs, entries: candidateEntries } as StoredAppManifest)
    : [];
  if (candidate.schemaVersion !== current.schemaVersion || candidate.appKey !== current.appKey || !docsMatch || !entriesMatch ||
      !sameStrings(currentPaths, submittedPaths) || !sameStrings(currentPaths, candidatePaths)) {
    throw new DomainError(400, "EDITOR_IDENTITY_IMMUTABLE", "资料修订不能更改 appKey、Manifest/共享文档路径、入口 ID 与类型或 Agent 分发文件清单。");
  }
}

function sameStrings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function suggestNextPatchVersion(values: string[]): string {
  let newest: string | undefined;
  for (const value of values) {
    const normalized = normalizeProjectVersion(value);
    if (!normalized || (newest && compareProjectVersions(normalized, newest) !== 1)) continue;
    newest = normalized;
  }
  const match = newest?.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) throw stateConflict();
  return `${match[1]}.${match[2]}.${BigInt(match[3]!) + 1n}`;
}

function editorUnavailable(reason?: string): DomainError {
  if (reason === EDITOR_CONTEXT_REASONS.deleted) return new DomainError(409, "APP_DELETED", reason);
  if (reason === EDITOR_CONTEXT_REASONS.notManaged) return new DomainError(409, "MANAGED_EDITOR_UNAVAILABLE", reason);
  if (reason === EDITOR_CONTEXT_REASONS.managedKeyMissing) return new DomainError(409, "MANAGED_KEY_MISSING", reason);
  if (reason === EDITOR_CONTEXT_REASONS.unsupportedManifest) return new DomainError(409, "EDITOR_MANIFEST_UNSUPPORTED", reason);
  if (reason === EDITOR_CONTEXT_REASONS.bindingMismatch) return new DomainError(409, "MANAGED_BINDING_MISMATCH", reason);
  return new DomainError(409, "MANAGED_EDITOR_UNAVAILABLE", reason ?? EDITOR_CONTEXT_REASONS.bindingMismatch);
}

function applyActions(previous: Map<string, TreeValue>, actions: GitAction[]): Map<string, TreeValue> {
  const next = new Map(previous);
  for (const action of actions) {
    if (action.action === "delete") next.delete(action.file_path);
    else next.set(action.file_path, { blobId: gitBlobId(Buffer.from(action.content!, "base64")), mode: "100644" });
  }
  return next;
}

function gitBlobId(bytes: Uint8Array): string {
  const header = Buffer.from(`blob ${bytes.byteLength}\0`, "utf8");
  return createHash("sha1").update(header).update(bytes).digest("hex");
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function parseCommitMarker(message: string): { operationId: string; requestDigest: string; batch: number; total: number } | undefined {
  const operationId = message.match(/(?:^|\n)Operation-ID: ([0-9a-f-]{36})(?:\n|$)/i)?.[1];
  const requestDigest = message.match(/(?:^|\n)Request-Digest: ([a-f0-9]{64})(?:\n|$)/i)?.[1];
  const batch = message.match(/(?:^|\n)Batch: (\d+)\/(\d+)(?:\n|$)/)?.slice(1).map(Number);
  if (!operationId || !requestDigest || !batch || !Number.isInteger(batch[0]) || !Number.isInteger(batch[1])) return undefined;
  return { operationId, requestDigest, batch: batch[0]!, total: batch[1]! };
}

class GitLabWriter {
  private readonly baseUrl: URL;

  constructor(gitlabUrl: string, private readonly token: string) {
    let parsed: URL;
    try { parsed = new URL(gitlabUrl); } catch { throw new Error("A valid GitLab URL is required."); }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error("GitLab URL must use HTTP(S) and must not contain credentials or query data.");
    }
    parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/`;
    this.baseUrl = parsed;
  }

  async findManagedProject(groupId: string, path: string): Promise<GitLabProject | undefined> {
    const url = this.url(`api/v4/groups/${encodeURIComponent(groupId)}/projects`);
    url.searchParams.set("search", path);
    url.searchParams.set("include_subgroups", "false");
    url.searchParams.set("per_page", "100");
    const values = await this.request<GitLabProject[]>(url);
    const exact = values.find((project) => project.path === path && String(project.namespace?.id ?? "") === groupId);
    return exact;
  }

  async createProject(body: Record<string, unknown>): Promise<GitLabProject> {
    return this.request("api/v4/projects", { method: "POST", body });
  }

  async getProject(projectId: string): Promise<GitLabProject> {
    try { return await this.request(`api/v4/projects/${encodeURIComponent(projectId)}`); }
    catch (error) {
      if (error instanceof GitLabApiError && error.status === 404) throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "已绑定的 GitLab 项目不可读取，已停止创建替代项目。");
      throw error;
    }
  }

  async getBranch(projectId: string, branch: string): Promise<string | undefined> {
    try {
      const value = await this.request<{ commit?: { id?: string } }>(`api/v4/projects/${projectId}/repository/branches/${encodeURIComponent(branch)}`);
      if (!isSha(value.commit?.id)) throw gitlabUnavailable();
      return value.commit!.id!.toLowerCase();
    } catch (error) {
      if (error instanceof GitLabApiError && error.status === 404) return undefined;
      throw error;
    }
  }

  async getCommit(projectId: string, sha: string): Promise<GitLabCommit> {
    return this.request(`api/v4/projects/${projectId}/repository/commits/${encodeURIComponent(sha)}`);
  }

  async getTree(projectId: string, ref: string): Promise<Map<string, TreeValue>> {
    const result = new Map<string, TreeValue>();
    for (let page = 1; page <= 20; page++) {
      const url = this.url(`api/v4/projects/${projectId}/repository/tree`);
      url.searchParams.set("ref", ref);
      url.searchParams.set("recursive", "true");
      url.searchParams.set("per_page", "100");
      url.searchParams.set("page", String(page));
      const entries = await this.request<TreeEntry[]>(url);
      for (const entry of entries) {
        if (entry.type === "tree") continue;
        if (entry.type !== "blob" || !entry.path || !isSha(entry.id) || !["100644", "100755"].includes(entry.mode ?? "")) {
          throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "已发布 GitLab 树包含非普通文件，已停止覆盖。");
        }
        if (result.has(entry.path)) throw gitlabUnavailable();
        result.set(entry.path, { blobId: entry.id.toLowerCase(), mode: entry.mode! });
        if (result.size > MAX_FILES) throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "已绑定 GitLab 项目的文件数超出托管上限，已停止更新。");
      }
      if (entries.length < 100) return result;
    }
    throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "已绑定 GitLab 项目的目录树超出托管读取上限，已停止更新。");
  }

  async assertTree(projectId: string, sha: string, expected: Map<string, TreeValue>): Promise<void> {
    const actual = await this.getTree(projectId, sha);
    if (actual.size !== expected.size) throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "GitLab 提交内容与本次上传不一致，已停止继续写入。");
    for (const [filePath, wanted] of expected) {
      const found = actual.get(filePath);
      if (!found || found.blobId !== wanted.blobId || found.mode !== wanted.mode) {
        throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "GitLab 提交内容与本次上传不一致，已停止继续写入。");
      }
    }
  }

  async createCommit(projectId: string, body: Record<string, unknown>): Promise<GitLabCommit> {
    return this.request(`api/v4/projects/${projectId}/repository/commits`, { method: "POST", body });
  }

  async getTag(projectId: string, tag: string): Promise<GitLabTag | undefined> {
    try { return await this.request(`api/v4/projects/${projectId}/repository/tags/${encodeURIComponent(tag)}`); }
    catch (error) { if (error instanceof GitLabApiError && error.status === 404) return undefined; throw error; }
  }

  async createTag(projectId: string, tag: string, sha: string): Promise<GitLabTag> {
    return this.request(`api/v4/projects/${projectId}/repository/tags`, { method: "POST", body: { tag_name: tag, ref: sha } });
  }

  async getRelease(projectId: string, tag: string): Promise<GitLabRelease | undefined> {
    try { return await this.request(`api/v4/projects/${projectId}/releases/${encodeURIComponent(tag)}`); }
    catch (error) { if (error instanceof GitLabApiError && error.status === 404) return undefined; throw error; }
  }

  async createRelease(projectId: string, body: Record<string, unknown>): Promise<GitLabRelease> {
    return this.request(`api/v4/projects/${projectId}/releases`, { method: "POST", body });
  }

  private url(path: string): URL { return new URL(path, this.baseUrl); }

  private async request<T = Record<string, unknown>>(
    pathOrUrl: string | URL,
    options: { method?: "GET" | "POST"; body?: unknown } = {},
  ): Promise<T> {
    const signal = AbortSignal.timeout(API_TIMEOUT_MS);
    try { return await gitlabConcurrency(this.baseUrl).run(signal, () => this.performRequest<T>(pathOrUrl, options, signal)); }
    catch (error) {
      if (error instanceof DomainError) throw error;
      if (error instanceof GitLabApiError && error.status < 500) throw error;
      throw gitlabUnavailable();
    }
  }

  private async performRequest<T>(pathOrUrl: string | URL,
    options: { method?: "GET" | "POST"; body?: unknown }, signal: AbortSignal): Promise<T> {
    let response: Response;
    const url = typeof pathOrUrl === "string" ? this.url(pathOrUrl) : pathOrUrl;
    try {
      response = await fetch(url, {
        method: options.method ?? "GET",
        headers: {
          "PRIVATE-TOKEN": this.token,
          Accept: "application/json",
          ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        redirect: "error",
        signal,
      });
    } catch {
      throw new DomainError(503, "SOURCE_UNAVAILABLE", "暂时无法连接配置的 GitLab，请使用相同幂等键重试。");
    }
    if (!response.ok) {
      const status = response.status;
      await response.body?.cancel().catch(() => undefined);
      throw new GitLabApiError(status);
    }
    if (!response.body) throw gitlabUnavailable();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > API_RESPONSE_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw gitlabUnavailable();
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError(503, "SOURCE_UNAVAILABLE", "GitLab 响应读取中断，请使用相同幂等键重试。");
    } finally {
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), size);
    if (bytes.byteLength === 0) return undefined as T;
    try { return JSON.parse(bytes.toString("utf8")) as T; }
    catch { throw gitlabUnavailable(); }
  }
}

function assertManagedProject(project: GitLabProject, groupId: string): void {
  requireProjectId(project.id);
  if (String(project.namespace?.id ?? "") !== groupId || project.visibility !== "private" ||
      project.builds_access_level !== "disabled" || project.shared_runners_enabled !== false) {
    throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", "GitLab 项目不在固定私有命名空间，或 CI 未关闭，已停止写入。");
  }
}

function assertCommitNotRejected(error: unknown): void {
  if (error instanceof GitLabApiError && [400, 409, 422].includes(error.status)) {
    throw new DomainError(409, "MANAGED_SOURCE_CONFLICT", `GitLab 拒绝本批源码提交（HTTP ${error.status}），且回读未发现提交成功。请核对托管源码状态后重试。`);
  }
}

function requireProjectId(value: unknown): string {
  if ((typeof value !== "string" && typeof value !== "number") || !/^[1-9]\d{0,19}$/.test(String(value))) throw gitlabUnavailable();
  return String(value);
}

function validatePublishKey(value: string): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) throw ownerError();
  let bytes: Buffer;
  try { bytes = Buffer.from(value, "base64url"); } catch { throw ownerError(); }
  if (bytes.byteLength !== 32 || bytes.toString("base64url") !== value) throw ownerError();
}

function validateIdempotencyKey(value: string): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{16,128}$/.test(value)) {
    throw new DomainError(400, "VALIDATION_FAILED", "Idempotency-Key 格式无效；网络重试必须复用同一个值。");
  }
}

function isCanonicalBase64(value: string): boolean {
  if (value === "") return true;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return false;
  return Buffer.from(value, "base64").toString("base64") === value;
}

function isSha(value: unknown): value is string {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
}

function isUuid(value: string): boolean {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function gitlabInstanceId(value: string): string {
  const url = new URL(value);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return url.toString().replace(/\/$/, "");
}

function constantEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function ownerError(): DomainError {
  return new DomainError(403, "MANAGED_APP_OWNER_REQUIRED", "应用专属发布凭证无效或不匹配；更新必须使用首次发布返回的 managedAppId 和发布凭证。");
}

function managedOperationNotFound(): DomainError {
  return new DomainError(404, "MANAGED_OPERATION_NOT_FOUND", "未找到该发布凭据对应的原始操作。");
}

function idempotencyConflict(): DomainError {
  return new DomainError(409, "IDEMPOTENCY_CONFLICT", "相同幂等键已用于不同源码内容；请为新提交生成新的幂等键。");
}

function tagConflict(): DomainError {
  return new DomainError(409, "TAG_CONFLICT", "GitLab 中该版本 tag 已指向其他提交。为保护已有版本，托管上传不会移动 tag。");
}

function releaseConflict(): DomainError {
  return new DomainError(409, "RELEASE_CONFLICT", "GitLab 中该版本 Release 已关联其他提交。为保护已有版本，托管上传不会覆盖 Release。");
}

function stateConflict(): DomainError {
  return new DomainError(409, "MANAGED_SOURCE_CONFLICT", "托管发布状态与持久化检查点不一致，已停止写入以保护源码和版本记录。");
}

function gitlabUnavailable(): DomainError {
  return new DomainError(503, "SOURCE_UNAVAILABLE", "暂时无法确认 GitLab 项目或提交状态，请使用相同幂等键重试。");
}

function isProjectCreateRejectionStatus(status: number): status is 400 | 403 | 422 {
  return status === 400 || status === 403 || status === 422;
}

function managedProjectCreateRejected(status: 400 | 403 | 422): DomainError {
  const reason = status === 403
    ? "托管账号没有在固定 GitLab 命名空间创建项目的权限"
    : "GitLab 拒绝了固定托管项目的创建请求";
  return new DomainError(
    status,
    "MANAGED_PROJECT_CREATE_REJECTED",
    `${reason}（HTTP ${status}）。请核对托管命名空间配置；项目未创建，修正后可使用相同幂等键重试。`,
  );
}
