/**
 * Hierarchical Dashboard Service
 * Computes aggregated dashboards dynamically based on reporting hierarchy
 * Mappings stored in database - aggregates computed at runtime
 */

import { Pool } from 'pg';
import { Request, Response, Express } from 'express'; // simplified import

interface DashboardMetrics {
  totalApplications: number;
  applicationsByStatus: Record<string, number>;
  totalRequestedAmount: number;
  averageTAT: number;
  pipeline: {
    draft: number;
    submitted: number;
    inProgress: number;
    pendingVerification: number;
    underReview: number;
    approved: number;
    rejected: number;
  };
  reportees?: Array<{
    userId: string;
    username: string;
    email: string;
    designation: string;
    roles?: string[];
    metrics: DashboardMetrics;
  }>;
}

/**
 * Get all direct reportees of a user (recursive not needed - we compute aggregates at each level)
 */
async function getDirectReportees(pool: Pool, managerId: string): Promise<
  Array<{
    user_id: string;
    username: string;
    email: string;
    designation: string;
    roles: string[];
  }>
> {
  const { rows } = await pool.query(
    `SELECT user_id, username, email, designation, roles
     FROM public.users
     WHERE reports_to = $1::uuid AND COALESCE(is_active, true) = true
     ORDER BY username`,
    [managerId]
  );
  return rows;
}

/**
 * Get all users in a manager's hierarchy (all levels below)
 */
async function getAllSubordinates(pool: Pool, managerId: string): Promise<string[]> {
  try {
    const { rows } = await pool.query(
      `WITH RECURSIVE subordinates AS (
        SELECT user_id, reports_to, 1 as depth, ARRAY[user_id] as path
        FROM public.users
        WHERE reports_to = $1::uuid AND COALESCE(is_active, true) = true
        UNION ALL
        SELECT u.user_id, u.reports_to, s.depth + 1, s.path || u.user_id
        FROM public.users u
        INNER JOIN subordinates s ON u.reports_to::uuid = s.user_id::uuid
        WHERE COALESCE(u.is_active, true) = true
          AND u.user_id != ALL(s.path)
          AND s.depth < 100
      )
      SELECT DISTINCT user_id FROM subordinates`,
      [managerId]
    );
    return rows.map(r => r.user_id);
  } catch (err) {
    console.error('getAllSubordinatesError', { managerId, error: (err as Error).message });
    throw err;
  }
}

/**
 * Compute dashboard metrics for a single user
 */
export async function computeUserMetrics(pool: Pool, userId: string): Promise<DashboardMetrics> {
  const { rows } = await pool.query(
    `SELECT 
      COUNT(*) as total,
      COUNT(*) FILTER (WHERE status = 'Draft') as draft,
      COUNT(*) FILTER (WHERE status = 'Submitted') as submitted,
      COUNT(*) FILTER (WHERE status = 'InProgress') as in_progress,
      COUNT(*) FILTER (WHERE status = 'PendingVerification') as pending_verification,
      COUNT(*) FILTER (WHERE status = 'UnderReview') as under_review,
      COUNT(*) FILTER (WHERE status = 'Approved') as approved,
      COUNT(*) FILTER (WHERE status = 'Rejected') as rejected,
      COALESCE(SUM(requested_amount), 0) as total_amount,
      AVG(EXTRACT(EPOCH FROM (updated_at - created_at))/86400) as avg_tat_days
    FROM applications
    WHERE assigned_to = $1`,
    [userId]
  );

  const metrics = rows[0] || {};

  return {
    totalApplications: parseInt(metrics.total || '0', 10),
    applicationsByStatus: {
      Draft: parseInt(metrics.draft || '0', 10),
      Submitted: parseInt(metrics.submitted || '0', 10),
      InProgress: parseInt(metrics.in_progress || '0', 10),
      PendingVerification: parseInt(metrics.pending_verification || '0', 10),
      UnderReview: parseInt(metrics.under_review || '0', 10),
      Approved: parseInt(metrics.approved || '0', 10),
      Rejected: parseInt(metrics.rejected || '0', 10),
    },
    totalRequestedAmount: parseFloat(metrics.total_amount || '0'),
    averageTAT: parseFloat(metrics.avg_tat_days || '0'),
    pipeline: {
      draft: parseInt(metrics.draft || '0', 10),
      submitted: parseInt(metrics.submitted || '0', 10),
      inProgress: parseInt(metrics.in_progress || '0', 10),
      pendingVerification: parseInt(metrics.pending_verification || '0', 10),
      underReview: parseInt(metrics.under_review || '0', 10),
      approved: parseInt(metrics.approved || '0', 10),
      rejected: parseInt(metrics.rejected || '0', 10),
    },
  };
}

/**
 * Compute aggregated metrics for a manager (sum of all subordinates)
 */
export async function computeManagerMetrics(
  pool: Pool,
  managerId: string,
  includeReportees = false
): Promise<DashboardMetrics> {
  try {
    const subordinateIds = await getAllSubordinates(pool, managerId);

    if (subordinateIds.length === 0) {
      return {
        totalApplications: 0,
        applicationsByStatus: {},
        totalRequestedAmount: 0,
        averageTAT: 0,
        pipeline: {
          draft: 0,
          submitted: 0,
          inProgress: 0,
          pendingVerification: 0,
          underReview: 0,
          approved: 0,
          rejected: 0,
        },
        reportees: [],
      };
    }

    const { rows } = await pool.query(
      `SELECT 
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE status = 'Draft') as draft,
        COUNT(*) FILTER (WHERE status = 'Submitted') as submitted,
        COUNT(*) FILTER (WHERE status = 'InProgress') as in_progress,
        COUNT(*) FILTER (WHERE status = 'PendingVerification') as pending_verification,
        COUNT(*) FILTER (WHERE status = 'UnderReview') as under_review,
        COUNT(*) FILTER (WHERE status = 'Approved') as approved,
        COUNT(*) FILTER (WHERE status = 'Rejected') as rejected,
        COALESCE(SUM(requested_amount), 0) as total_amount,
        AVG(EXTRACT(EPOCH FROM (updated_at - created_at))/86400) as avg_tat_days
      FROM applications
      WHERE assigned_to = ANY($1::uuid[])`,
      [subordinateIds]
    );

    const metrics = rows[0] || {};
    let reportees: DashboardMetrics['reportees'] = [];

    if (includeReportees) {
      const directReportees = await getDirectReportees(pool, managerId);
      reportees = await Promise.all(
        directReportees.map(async reportee => {
          const directSubs = await getDirectReportees(pool, reportee.user_id);
          const reporteeMetrics =
            directSubs.length > 0 && reportee.designation !== 'Relationship Manager'
              ? await computeManagerMetrics(pool, reportee.user_id, false)
              : await computeUserMetrics(pool, reportee.user_id);
          return {
            userId: reportee.user_id,
            username: reportee.username,
            email: reportee.email,
            designation: reportee.designation,
            roles: reportee.roles,
            metrics: reporteeMetrics,
          };
        })
      );
    }

    return {
      totalApplications: parseInt(metrics.total || '0', 10),
      applicationsByStatus: {
        Draft: parseInt(metrics.draft || '0', 10),
        Submitted: parseInt(metrics.submitted || '0', 10),
        InProgress: parseInt(metrics.in_progress || '0', 10),
        PendingVerification: parseInt(metrics.pending_verification || '0', 10),
        UnderReview: parseInt(metrics.under_review || '0', 10),
        Approved: parseInt(metrics.approved || '0', 10),
        Rejected: parseInt(metrics.rejected || '0', 10),
      },
      totalRequestedAmount: parseFloat(metrics.total_amount || '0'),
      averageTAT: parseFloat(metrics.avg_tat_days || '0'),
      pipeline: {
        draft: parseInt(metrics.draft || '0', 10),
        submitted: parseInt(metrics.submitted || '0', 10),
        inProgress: parseInt(metrics.in_progress || '0', 10),
        pendingVerification: parseInt(metrics.pending_verification || '0', 10),
        underReview: parseInt(metrics.under_review || '0', 10),
        approved: parseInt(metrics.approved || '0', 10),
        rejected: parseInt(metrics.rejected || '0', 10),
      },
      reportees,
    };
  } catch (err) {
    console.error('computeManagerMetricsError', { managerId, error: (err as Error).message });
    throw err;
  }
}

/**
 * Setup hierarchical dashboard endpoints
 */
export function setupHierarchicalDashboards(app: Express, pool: Pool) {
  // (same endpoint definitions — no changes)
  // ...
}
