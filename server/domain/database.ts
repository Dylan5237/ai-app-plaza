import { IDENTITY_SCHEMA } from './identity-schema.js';
import { APP_ACCESS_SCHEMA } from './app-access-schema.js';
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { Pool, type PoolClient, type QueryResult as PgQueryResult, type QueryResultRow } from "pg";
import { PGlite, type Transaction } from "@electric-sql/pglite";

export interface QueryResult<Row extends QueryResultRow = QueryResultRow> {
  rows: Row[];
  rowCount: number;
}

export interface Queryable {
  query<Row extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<Row>>;
}

export interface Database extends Queryable {
  transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface OpenDatabaseOptions {
  url?: string;
  path?: string;
  migrate?: boolean;
}

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS catalog_apps (
    id uuid PRIMARY KEY,
    instance_id text NOT NULL,
    project_id text NOT NULL,
    app_key text NOT NULL,
    current_snapshot_id uuid,
    revision integer NOT NULL CHECK (revision >= 1),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (instance_id, project_id, app_key)
  )`,
  `CREATE TABLE IF NOT EXISTS published_snapshots (
    id uuid PRIMARY KEY,
    app_id uuid NOT NULL REFERENCES catalog_apps(id),
    commit_sha text NOT NULL,
    manifest_path text NOT NULL,
    tag text,
    digest text NOT NULL,
    audience text NOT NULL,
    version text NOT NULL,
    manifest jsonb NOT NULL,
    documents jsonb NOT NULL,
    search_text text NOT NULL,
    project_url text NOT NULL,
    source_created_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (app_id, commit_sha, digest, audience)
  )`,
  `CREATE TABLE IF NOT EXISTS distribution_assets (
    id uuid PRIMARY KEY,
    snapshot_id uuid NOT NULL REFERENCES published_snapshots(id),
    entry_id text NOT NULL,
    package_type text NOT NULL CHECK (package_type IN ('source', 'artifact')),
    sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    byte_size integer NOT NULL CHECK (byte_size > 0),
    files jsonb NOT NULL,
    delivery_mode text NOT NULL DEFAULT 'package' CHECK (delivery_mode IN ('package', 'remote')),
    guide_text text,
    transformed_paths jsonb NOT NULL DEFAULT '[]'::jsonb,
    excluded_paths jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at timestamptz NOT NULL,
    UNIQUE (snapshot_id, entry_id)
  )`,
  `ALTER TABLE distribution_assets ADD COLUMN IF NOT EXISTS delivery_mode text NOT NULL DEFAULT 'package' CHECK (delivery_mode IN ('package', 'remote'))`,
  `ALTER TABLE distribution_assets ADD COLUMN IF NOT EXISTS guide_text text`,
  `ALTER TABLE distribution_assets ADD COLUMN IF NOT EXISTS transformed_paths jsonb NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE distribution_assets ADD COLUMN IF NOT EXISTS excluded_paths jsonb NOT NULL DEFAULT '[]'::jsonb`,
  `CREATE TABLE IF NOT EXISTS publications (
    id uuid PRIMARY KEY,
    actor_id text NOT NULL,
    idempotency_digest text NOT NULL,
    request_hash text NOT NULL,
    submission jsonb NOT NULL,
    status text NOT NULL CHECK (status IN ('checking', 'preview_ready', 'registered', 'failed', 'cancelled')),
    revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
    digest text,
    candidate_app_id uuid NOT NULL,
    expected_app_revision integer,
    app_id uuid,
    preview_jsonb jsonb,
    token_ciphertext text,
    token_iv text,
    token_auth_tag text,
    confirmed_at timestamptz,
    error_code text,
    error_message text,
    next_action text NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (actor_id, idempotency_digest)
  )`,
  `CREATE TABLE IF NOT EXISTS catalog_tag_overrides (
    snapshot_id uuid PRIMARY KEY REFERENCES published_snapshots(id),
    tags jsonb NOT NULL CHECK (jsonb_typeof(tags) = 'array' AND jsonb_array_length(tags) <= 3),
    operation_id uuid NOT NULL,
    reason text NOT NULL,
    updated_at timestamptz NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS catalog_tag_cleanup_operations (
    operation_id uuid PRIMARY KEY,
    plan_hash text NOT NULL CHECK (plan_hash ~ '^[a-f0-9]{64}$'),
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS managed_app_bindings (
    id uuid PRIMARY KEY,
    app_key text NOT NULL,
    publish_key_digest text NOT NULL UNIQUE,
    project_id text UNIQUE,
    public_app_id uuid UNIQUE,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS managed_publish_operations (
    id uuid PRIMARY KEY,
    binding_id uuid NOT NULL REFERENCES managed_app_bindings(id),
    idempotency_digest text NOT NULL,
    request_digest text NOT NULL,
    manifest_path text NOT NULL,
    expected_app_revision integer,
    base_commit_sha text,
    project_id text,
    branch text NOT NULL,
    commit_sha text,
    tag text NOT NULL,
    status text NOT NULL CHECK (status IN ('prepared', 'project_ready', 'commit_ready', 'tag_ready', 'release_ready', 'submitted')),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (binding_id, idempotency_digest)
  )`,
  `ALTER TABLE managed_publish_operations ADD COLUMN IF NOT EXISTS publication_id uuid REFERENCES publications(id)`,
  `ALTER TABLE managed_publish_operations ADD COLUMN IF NOT EXISTS cancelled_at timestamptz`,
  `ALTER TABLE managed_publish_operations ADD COLUMN IF NOT EXISTS active_lease_until timestamptz`,
  `ALTER TABLE managed_publish_operations ADD COLUMN IF NOT EXISTS audience text`,
  `ALTER TABLE managed_app_bindings ADD COLUMN IF NOT EXISTS source_instance text`,
  `ALTER TABLE managed_publish_operations ADD COLUMN IF NOT EXISTS operation_kind text NOT NULL DEFAULT 'full_source' CHECK (operation_kind IN ('full_source', 'metadata_patch'))`,
  `CREATE TABLE IF NOT EXISTS catalog_app_lifecycle (
    app_id uuid PRIMARY KEY REFERENCES catalog_apps(id),
    status text NOT NULL CHECK (status IN ('published', 'offline', 'deleted')),
    revision integer NOT NULL CHECK (revision >= 1),
    updated_at timestamptz NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS published_snapshots_audience_idx ON published_snapshots (audience, app_id)`,
  `CREATE INDEX IF NOT EXISTS publications_expiry_idx ON publications (expires_at)`,
  `CREATE INDEX IF NOT EXISTS managed_publish_operations_binding_idx ON managed_publish_operations (binding_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS managed_publish_operations_publication_idx ON managed_publish_operations (publication_id, created_at DESC) WHERE publication_id IS NOT NULL`,
  `ALTER TABLE publications ADD COLUMN IF NOT EXISTS analytics_journal jsonb NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE publications ADD COLUMN IF NOT EXISTS replaces_publication_id uuid REFERENCES publications(id)`,
  `ALTER TABLE publications ADD COLUMN IF NOT EXISTS superseded_by_publication_id uuid REFERENCES publications(id)`,
  `ALTER TABLE publications ADD COLUMN IF NOT EXISTS replace_actor_user_id uuid`,
  `ALTER TABLE publications ADD COLUMN IF NOT EXISTS managed_operation_id uuid`,
  `ALTER TABLE publications ADD COLUMN IF NOT EXISTS source_instance text`,
  `ALTER TABLE publications ADD COLUMN IF NOT EXISTS audience text`,
  `CREATE INDEX IF NOT EXISTS publications_replaces_idx ON publications (replaces_publication_id) WHERE replaces_publication_id IS NOT NULL`,
  `ALTER TABLE managed_publish_operations ADD COLUMN IF NOT EXISTS analytics_journal jsonb NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE catalog_app_lifecycle ADD COLUMN IF NOT EXISTS analytics_journal jsonb NOT NULL DEFAULT '[]'::jsonb`,
  `CREATE TABLE IF NOT EXISTS analytics_events (
    event_id uuid PRIMARY KEY,
    event_name text NOT NULL,
    occurred_at timestamptz NOT NULL,
    received_at timestamptz NOT NULL,
    effective_at timestamptz NOT NULL,
    clock_adjusted boolean NOT NULL,
    environment text NOT NULL,
    site_instance_id text NOT NULL,
    identity_scope text NOT NULL,
    visitor_id uuid,
    session_id uuid NOT NULL,
    view_id uuid NOT NULL,
    interaction_id uuid,
    result_set_id uuid,
    flow_id uuid,
    publication_id uuid,
    app_id uuid,
    snapshot_id uuid,
    heat_counted boolean NOT NULL DEFAULT false,
    attributes jsonb NOT NULL DEFAULT '{}'::jsonb
  )`,
  `CREATE INDEX IF NOT EXISTS analytics_events_effective_idx ON analytics_events (effective_at, event_name)`,
  `CREATE TABLE IF NOT EXISTS analytics_rollup_periods (
    environment text NOT NULL, site_instance_id text NOT NULL, period text NOT NULL,
    period_start timestamptz NOT NULL, period_end timestamptz NOT NULL,
    PRIMARY KEY (environment,site_instance_id,period,period_start)
  )`,
  `CREATE TABLE IF NOT EXISTS analytics_rollups (
    environment text NOT NULL, site_instance_id text NOT NULL, period text NOT NULL,
    period_start timestamptz NOT NULL, event_name text NOT NULL, dimension jsonb NOT NULL,
    event_count bigint NOT NULL, visitor_count bigint NOT NULL, session_count bigint NOT NULL,
    heat_count bigint NOT NULL,
    PRIMARY KEY (environment,site_instance_id,period,period_start,event_name,dimension)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS analytics_card_exposure_once ON analytics_events (environment, site_instance_id, result_set_id, app_id) WHERE event_name = 'app_card_exposed'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS analytics_preview_once ON analytics_events (environment, site_instance_id, view_id, publication_id, (attributes->>'previewRevision')) WHERE event_name = 'publication_preview_viewed'`,
  `CREATE TABLE IF NOT EXISTS analytics_usage_windows (
    environment text NOT NULL,
    site_instance_id text NOT NULL,
    client_id uuid NOT NULL,
    app_id uuid NOT NULL,
    action text NOT NULL CHECK (action IN ('web','agent')),
    last_counted_at timestamptz NOT NULL,
    PRIMARY KEY (environment,site_instance_id,client_id,app_id,action)
  )`,
  `CREATE TABLE IF NOT EXISTS analytics_usage_counts (
    environment text NOT NULL,
    site_instance_id text NOT NULL,
    app_id uuid NOT NULL,
    action text NOT NULL CHECK (action IN ('web','agent')),
    total bigint NOT NULL CHECK (total >= 0),
    first_counted_at timestamptz NOT NULL,
    PRIMARY KEY (environment,site_instance_id,app_id,action)
  )`,
  `CREATE TABLE IF NOT EXISTS analytics_baselines (
    environment text NOT NULL,
    site_instance_id text NOT NULL,
    baseline_id uuid NOT NULL,
    effective_at timestamptz NOT NULL,
    PRIMARY KEY (environment,site_instance_id)
  )`,
  `CREATE TABLE IF NOT EXISTS analytics_baseline_items (
    baseline_id uuid NOT NULL,
    app_id uuid NOT NULL,
    snapshot_id uuid NOT NULL,
    status text NOT NULL,
    lifecycle_revision integer NOT NULL,
    app_type text NOT NULL,
    tag_names jsonb NOT NULL,
    PRIMARY KEY (baseline_id,app_id)
  )`,
  `CREATE TABLE IF NOT EXISTS analytics_publication_expirations (
    environment text NOT NULL,
    site_instance_id text NOT NULL,
    publication_id uuid NOT NULL,
    expires_at timestamptz NOT NULL,
    detected_at timestamptz NOT NULL,
    PRIMARY KEY(environment,site_instance_id,publication_id)
  )`,
  `CREATE TABLE IF NOT EXISTS plaza_smart_search_prompt (
    purpose text PRIMARY KEY,
    template text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by uuid
  )`,
  `CREATE TABLE IF NOT EXISTS plaza_text_templates (
    purpose text PRIMARY KEY,
    template text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by uuid
  )`,
  `CREATE TABLE IF NOT EXISTS plaza_publication_confirm_claims (
    claim_id uuid PRIMARY KEY,
    publication_id uuid NOT NULL REFERENCES publications(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS plaza_publication_confirm_claims_pub_idx
    ON plaza_publication_confirm_claims(publication_id, expires_at)`,
  `CREATE TABLE IF NOT EXISTS plaza_publication_edit_claims (
    claim_id uuid PRIMARY KEY,
    publication_id uuid NOT NULL REFERENCES publications(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS plaza_publication_edit_claims_pub_idx
    ON plaza_publication_edit_claims(publication_id, expires_at)`,
  `CREATE TABLE IF NOT EXISTS plaza_smart_search_requests (
    id uuid PRIMARY KEY,
    description text NOT NULL,
    submitted_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','done')),
    handled_by uuid,
    handled_at timestamptz
  )`,
  ...IDENTITY_SCHEMA,
  ...APP_ACCESS_SCHEMA,
];

function result<Row extends QueryResultRow>(value: PgQueryResult<Row>): QueryResult<Row> {
  return { rows: value.rows, rowCount: value.rowCount ?? value.rows.length };
}

function pgQueryable(client: PoolClient): Queryable {
  return {
    query: async <Row extends QueryResultRow = QueryResultRow>(sql: string, params: readonly unknown[] = []) => {
      const response = await client.query(sql, [...params]) as PgQueryResult<Row>;
      return result(response);
    },
  };
}

function pgliteQueryable(client: PGlite | Transaction): Queryable {
  return {
    query: async <Row extends QueryResultRow = QueryResultRow>(sql: string, params: readonly unknown[] = []) => {
      const response = await client.query<Row>(sql, [...params]);
      return { rows: response.rows, rowCount: response.affectedRows ?? response.rows.length };
    },
  };
}

/**
 * Opens PostgreSQL when `url` is set, or a persistent PGlite database when
 * `path` is set. Tests may explicitly pass `path: "memory://"`; there is no
 * implicit in-memory fallback.
 */
export async function openDatabase(options: OpenDatabaseOptions): Promise<Database> {
  if (Boolean(options.url) === Boolean(options.path)) {
    throw new Error("Exactly one of DATABASE_URL or PGlite path must be configured.");
  }

  if (options.url) {
    const pool = new Pool({ connectionString: options.url, max: 10 });
    const database: Database = {
      query: async <Row extends QueryResultRow = QueryResultRow>(sql: string, params: readonly unknown[] = []) => {
        const response = await pool.query(sql, [...params]) as PgQueryResult<Row>;
        return result(response);
      },
      transaction: async <T>(work: (tx: Queryable) => Promise<T>) => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const value = await work(pgQueryable(client));
          await client.query("COMMIT");
          return value;
        } catch (error) {
          try {
            await client.query("ROLLBACK");
          } catch {
            // Preserve the operation error; the connection is discarded by pg if broken.
          }
          throw error;
        } finally {
          client.release();
        }
      },
      close: async () => { await pool.end(); },
    };
    try {
      if (options.migrate !== false) await migrate(database);
    } catch (error) {
      await database.close();
      throw error;
    }
    return database;
  }

  const dataPath = options.path!;
  if (dataPath !== "memory://") await mkdir(path.resolve(dataPath), { recursive: true });
  const pglite = dataPath === "memory://" ? new PGlite() : new PGlite(path.resolve(dataPath));
  const database: Database = {
    ...pgliteQueryable(pglite),
    transaction: async <T>(work: (tx: Queryable) => Promise<T>) =>
      pglite.transaction((tx) => work(pgliteQueryable(tx))),
    close: async () => { await pglite.close(); },
  };
  try {
    if (options.migrate !== false) await migrate(database);
  } catch (error) {
    await database.close();
    throw error;
  }
  return database;
}

async function migrate(database: Queryable): Promise<void> {
  for (const statement of MIGRATIONS) await database.query(statement);
}
