import { appAccessPredicate } from './app-access.js';
import type { Database } from './database.js';
import type { Config } from '../config.js';

type AuthorStatsPeriod = '7d' | '30d' | '90d';
type Activity = { exposed: number; detailSessions: number; usages: number; shares: number };
type Day = Activity & { day: string };
type App = Activity & { id: string; name: string; lifecycleStatus: 'published' | 'offline'; publiclyBrowsable: boolean };

const dayMs = 86_400_000;
const beijingDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Aggregate all managed apps from one snapshot of the access and analytics tables. */
export async function authorAppStats(db: Database, settings: Config['analytics'], viewerId: string, audience: string,
  period: AuthorStatsPeriod = '30d', now = new Date()) {
  const rangeDays = Number.parseInt(period, 10);
  const start = new Date(now.getTime() - rangeDays * dayMs).toISOString();
  const end = now.toISOString();
  const range = { period, rangeDays, start, end };
  if (!settings) return { status: 'unavailable' as const, reason: '统计采集未启用', ...range };

  // The same qualified events feed the interval, daily and per-app counts.
  // Detail sessions have to be deduplicated independently at each level.
  const { rows: [counts] } = await db.query<{
    items: App[]; days: Day[]; exposed: string; detailSessions: string; usages: string; shares: string;
  }>(`WITH managed_apps AS (
      SELECT a.id, s.manifest->>'name' AS name, COALESCE(l.status, 'published') AS "lifecycleStatus",
        (COALESCE(l.status, 'published') = 'published' AND ${appAccessPredicate('$1::uuid', false, 'a')}) AS "publiclyBrowsable"
      FROM catalog_apps a
      JOIN published_snapshots s ON s.id = a.current_snapshot_id
      JOIN plaza_app_access p ON p.app_id = a.id
      LEFT JOIN catalog_app_lifecycle l ON l.app_id = a.id
      WHERE (p.owner_id = $1 OR $1 = ANY(p.maintainer_ids)) AND s.audience=$6 AND COALESCE(l.status, 'published') <> 'deleted'
    ), events AS (
      SELECT e.app_id, to_char(e.effective_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS day,
        e.event_name, e.session_id,
        e.heat_counted AND ((e.event_name = 'app_entry_clicked' AND e.attributes->>'entryKind' = 'web')
          OR (e.event_name = 'prompt_copy_result' AND e.attributes->>'promptPurpose' = 'usage' AND e.attributes->>'result' = 'success')) AS usage
      FROM analytics_events e JOIN managed_apps a ON a.id = e.app_id
      WHERE e.environment = $2 AND e.site_instance_id = $3
        AND e.effective_at >= $4::timestamptz AND e.effective_at < $5::timestamptz
        AND e.event_name IN ('app_card_exposed', 'app_detail_viewed', 'app_entry_clicked', 'prompt_copy_result', 'app_share_link_copied')
        AND e.attributes->>'pageContext' IN ('catalog', 'random', 'search', 'detail')
        AND COALESCE(e.attributes->>'entryContext', '') NOT IN ('management', 'after_publication')
    ), activity AS (
      SELECT app_id, day,
        COUNT(*) FILTER (WHERE event_name = 'app_card_exposed') AS exposed,
        COUNT(DISTINCT session_id) FILTER (WHERE event_name = 'app_detail_viewed') AS "detailSessions",
        COUNT(*) FILTER (WHERE usage) AS usages,
        COUNT(*) FILTER (WHERE event_name = 'app_share_link_copied') AS shares
      FROM events GROUP BY GROUPING SETS ((app_id), (day), ())
    ), item_counts AS (
      SELECT a.*, COALESCE(c.exposed, 0) AS exposed, COALESCE(c."detailSessions", 0) AS "detailSessions",
        COALESCE(c.usages, 0) AS usages, COALESCE(c.shares, 0) AS shares
      FROM managed_apps a LEFT JOIN activity c ON c.app_id = a.id
    )
    SELECT exposed, "detailSessions", usages, shares,
      COALESCE((SELECT jsonb_agg(i ORDER BY i.name, i.id) FROM item_counts i), '[]') AS items,
      COALESCE((SELECT jsonb_agg(to_jsonb(d) - 'app_id' ORDER BY d.day) FROM activity d WHERE d.day IS NOT NULL), '[]') AS days
    FROM activity WHERE app_id IS NULL AND day IS NULL`,
  [viewerId, settings.environment, settings.siteInstanceId, start, end, audience]);

  const byDay = new Map(counts.days.map(day => [day.day, day]));
  const firstDay = Date.parse(beijingDay.format(new Date(start)));
  const lastDay = Date.parse(beijingDay.format(new Date(now.getTime() - 1)));
  const days: Day[] = [];
  for (let time = firstDay; time <= lastDay; time += dayMs) {
    const day = new Date(time).toISOString().slice(0, 10);
    days.push(byDay.get(day) ?? { day, exposed: 0, detailSessions: 0, usages: 0, shares: 0 });
  }

  return {
    status: 'available' as const,
    ...range,
    summary: {
      totalAppCount: counts.items.length,
      activeAppCount: counts.items.filter(item => item.exposed || item.detailSessions || item.usages || item.shares).length,
      zeroExposureAppCount: counts.items.filter(item => item.exposed === 0).length,
      totalExposed: Number(counts.exposed),
      distinctDetailSessions: Number(counts.detailSessions),
      totalUsages: Number(counts.usages),
      totalShares: Number(counts.shares),
    },
    days,
    items: counts.items,
  };
}
