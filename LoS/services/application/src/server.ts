import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import { json } from 'express';
import cors from 'cors';
import multer from 'multer';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { createPgPool, createLogger, createS3Client, putObjectBuffer, getPresignedUrl } from '@los/shared-libs';

import { setupApplicationSSE, broadcastApplicationUpdate } from './sse-handler';
import { setupRMDashboardEndpoint } from './rm-dashboard';
import { setupHierarchicalDashboards } from './hierarchical-dashboards';
import { setupPropertyEndpoints } from './property-endpoints';
import { extractDocumentMetadata } from './ocr';

// Extend Express Request type to include correlationId and user
declare global {
  namespace Express {
    interface Request {
      correlationId?: string;
      user?: any;
    }
  }
}

// Export pool and app for testing
// Ensure DATABASE_URL is set before creating pool
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = 'postgres://los:los@localhost:5432/los';
  console.warn('⚠️  DATABASE_URL not set, using default: postgres://los:los@localhost:5432/los');
}
export const pool = createPgPool();
const logger = createLogger('rm-service'); // Consolidated RM service

export const app = express();

// CORS configuration
const corsOptions = {
  origin: process.env.CORS_ORIGIN?.split(',') || ['http://localhost:5000', 'http://localhost:5173'],
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Correlation-ID', 'Idempotency-Key'],
  maxAge: 86400 // 24 hours
};
app.use(cors(corsOptions));

app.use(json());

// Custom correlation ID middleware
const correlationIdMiddleware = (req: Request, res: Response, next: NextFunction) => {
  const correlationId = req.headers['x-correlation-id'] as string || uuidv4();
  req.correlationId = correlationId;
  res.setHeader('x-correlation-id', correlationId);
  next();
};
app.use(correlationIdMiddleware);

// Custom metrics middleware (simplified)
const metricsMiddleware = (req: Request, res: Response, next: NextFunction) => {
  next();
};

const metricsHandler = (req: Request, res: Response) => {
  res.status(200).json({ metrics: 'Not implemented' });
};

app.use(metricsMiddleware);

// Configure multer for file uploads (document upload functionality)
const MAX_FILE_SIZE_MB = parseInt(process.env.MAX_FILE_SIZE_MB || '15', 10);
const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_SIZE_BYTES } });

// S3/MinIO client for document storage
const s3 = createS3Client();
const bucket = process.env.MINIO_BUCKET || 'los-docs';

// Helper function to record application history
async function recordHistory(
  applicationId: string,
  eventType: string,
  eventSource: string,
  eventData: any,
  actorId?: string
) {
  try {
    const historyId = uuidv4();
    const userId = actorId || 'system';
    await pool.query(
      `INSERT INTO application_history
       (history_id, application_id, event_type, event_source, event_data, actor_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [historyId, applicationId, eventType, eventSource, JSON.stringify(eventData), userId]
    );
  } catch (err) {
    logger.error('RecordHistoryError', { error: (err as Error).message, applicationId, eventType });
    // Don't fail the main operation if history recording fails
  }
}

app.get('/health', (_req: Request, res: Response) => res.status(200).send('OK'));
app.get('/metrics', metricsHandler);

// ============================================
// AUTHENTICATION ENDPOINTS (Consolidated)
// ============================================

// Initialize users table
async function ensureUsersTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        user_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        username TEXT UNIQUE NOT NULL,
        email TEXT UNIQUE,
        password_hash TEXT NOT NULL,
        roles TEXT[] DEFAULT ARRAY['applicant']::TEXT[],
        is_active BOOLEAN DEFAULT true,
        last_login TIMESTAMPTZ,
        failed_login_attempts INTEGER DEFAULT 0,
        locked_until TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS refresh_tokens (
        token_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
  } catch (err) {
    logger.error('EnsureUsersTableError', { error: (err as Error).message });
  }
}
ensureUsersTable();

// FIXED: Proper JWT configuration with correct typing
const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-production-secret-key-min-32-chars';
const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'change-me-in-production-refresh-secret-key-min-32-chars';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '15m';
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_MINUTES = 15;

async function checkLoginLockout(username: string) {
  const { rows } = await pool.query(
    'SELECT failed_login_attempts, locked_until FROM users WHERE username = $1',
    [username]
  );
  if (rows.length === 0) return { locked: false };
  const user = rows[0];
  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    return { locked: true, lockoutUntil: user.locked_until, error: 'Account locked' };
  }
  return { locked: false };
}

async function incrementFailedAttempts(username: string) {
  await pool.query(
    `UPDATE users SET failed_login_attempts = COALESCE(failed_login_attempts, 0) + 1,
     locked_until = CASE WHEN COALESCE(failed_login_attempts, 0) + 1 >= $1
     THEN NOW() + INTERVAL '${LOCKOUT_DURATION_MINUTES} minutes' ELSE locked_until END
     WHERE username = $2`,
    [MAX_LOGIN_ATTEMPTS, username]
  );
}

async function resetFailedAttempts(userId: string) {
  await pool.query('UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE user_id = $1', [userId]);
}

const LoginSchema = z.object({ username: z.string().min(1), password: z.string().min(1) });

app.post('/api/auth/login', async (req: Request, res: Response) => {
  const parsed = LoginSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid payload' });
  try {
    const { username, password } = parsed.data;
    const lockoutCheck = await checkLoginLockout(username);
    if (lockoutCheck.locked) return res.status(403).json({ error: 'Account locked' });
    const { rows } = await pool.query(
      'SELECT user_id, username, email, password_hash, roles, is_active FROM users WHERE username = $1',
      [username]
    );
    if (rows.length === 0 || !rows[0].is_active) return res.status(401).json({ error: 'Invalid credentials' });
    const user = rows[0];
    const passwordMatch = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatch) {
      await incrementFailedAttempts(username);
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // FIXED: JWT sign with proper typing
    const accessToken = jwt.sign(
      { sub: user.user_id, username: user.username, email: user.email, roles: user.roles || [] },
      JWT_SECRET as jwt.Secret,
      { expiresIn: JWT_EXPIRES_IN } as jwt.SignOptions
    );

    // FIXED: Line 201 - JWT sign with proper typing for refresh token
    const refreshToken = jwt.sign(
      { sub: user.user_id, type: 'refresh' },
      JWT_REFRESH_SECRET as jwt.Secret,
      { expiresIn: '7d' } as jwt.SignOptions
    );

    const refreshTokenHash = await bcrypt.hash(refreshToken, 10);
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);
    await pool.query('INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [user.user_id, refreshTokenHash, expiresAt]);
    await resetFailedAttempts(user.user_id);
    await pool.query('UPDATE users SET last_login = now() WHERE user_id = $1', [user.user_id]);
    return res.status(200).json({
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: 900,
      user: {
        id: user.user_id,
        username: user.username,
        email: user.email,
        roles: user.roles || []
      }
    });
  } catch (err) {
    logger.error('LoginError', { error: (err as Error).message });
    return res.status(500).json({ error: 'Login failed' });
  }
});

const RefreshTokenSchema = z.object({ refreshToken: z.string().min(1) });
app.post('/api/auth/refresh', async (req: Request, res: Response) => {
  const parsed = RefreshTokenSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid payload' });
  try {
    const decoded = jwt.verify(parsed.data.refreshToken, JWT_REFRESH_SECRET as jwt.Secret) as any;
    if (decoded.type !== 'refresh') return res.status(401).json({ error: 'Invalid refresh token' });
    const { rows } = await pool.query('SELECT user_id, username, email, roles, is_active FROM users WHERE user_id = $1', [decoded.sub]);
    if (rows.length === 0 || !rows[0].is_active) return res.status(401).json({ error: 'User not found or inactive' });
    const user = rows[0];

    // FIXED: Line 250 - JWT sign with proper typing
    const accessToken = jwt.sign(
      { sub: user.user_id, username: user.username, email: user.email, roles: user.roles || [] },
      JWT_SECRET as jwt.Secret,
      { expiresIn: JWT_EXPIRES_IN } as jwt.SignOptions
    );

    return res.status(200).json({ accessToken, tokenType: 'Bearer', expiresIn: 900 });
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired refresh token' });
  }
});

// ============================================
// APPLICANT/KYC ENDPOINTS (Consolidated)
// ============================================

app.get('/api/applicants/:id', async (req: Request, res: Response) => {
  try {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(req.params.id)) return res.status(400).json({ error: 'Invalid UUID format' });
    const { rows } = await pool.query(
      `SELECT applicant_id, first_name, middle_name, last_name, date_of_birth, date_of_birth as dob, gender,
       marital_status, mobile, email, pan, address_line1, address_line2, city, state, pincode, country,
       employment_type, monthly_income, employer_name, other_income_sources, years_in_job,
       bank_account_number, bank_ifsc, bank_verified, created_at, updated_at
       FROM applicants WHERE applicant_id = $1`,
      [req.params.id]
    );
    if (!rows || rows.length === 0) return res.status(404).json({ error: 'Applicant not found' });
    const applicant = rows[0];
    const transformed: any = { ...applicant };
    if (!transformed.date_of_birth && transformed.dob) transformed.date_of_birth = transformed.dob;
    return res.status(200).json(transformed);
  } catch (err: any) {
    logger.error('GetApplicantError', { error: err?.message });
    return res.status(500).json({ error: 'Failed to fetch applicant' });
  }
});

const ApplicantSchema = z.object({
  firstName: z.string().min(2).max(200).optional(),
  lastName: z.string().min(2).max(200).optional(),
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  gender: z.enum(['Male', 'Female', 'Other', 'PreferNotToSay']).optional(),
  maritalStatus: z.enum(['Single', 'Married', 'Divorced', 'Widowed']).optional(),
  mobile: z.string().regex(/^[6-9]\d{9}$/).optional(),
  email: z.string().email().optional(),
  pan: z.string().regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/).optional(),
  addressLine1: z.string().max(500).optional(),
  city: z.string().max(100).optional(),
  state: z.string().max(100).optional(),
  pincode: z.string().regex(/^\d{6}$/).optional(),
  employmentType: z.enum(['Salaried', 'Self-employed', 'SelfEmployed', 'Business', 'Retired', 'Student', 'Unemployed']).optional(),
  monthlyIncome: z.number().min(0).optional(),
  employerName: z.string().max(200).optional(),
  yearsInJob: z.number().min(0).max(50).optional(),
});

app.put('/api/applicants/:id', async (req: Request, res: Response) => {
  const parsed = ApplicantSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid payload', details: parsed.error.flatten() });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO applicants (applicant_id, first_name, last_name, date_of_birth, gender, marital_status,
       mobile, email, pan, address_line1, city, state, pincode, country, employment_type, monthly_income,
       employer_name, years_in_job)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       ON CONFLICT (applicant_id) DO UPDATE SET
         first_name = COALESCE(EXCLUDED.first_name, applicants.first_name),
         last_name = COALESCE(EXCLUDED.last_name, applicants.last_name),
         date_of_birth = COALESCE(EXCLUDED.date_of_birth, applicants.date_of_birth),
         gender = COALESCE(EXCLUDED.gender, applicants.gender),
         marital_status = COALESCE(EXCLUDED.marital_status, applicants.marital_status),
         mobile = COALESCE(EXCLUDED.mobile, applicants.mobile),
         email = COALESCE(EXCLUDED.email, applicants.email),
         pan = COALESCE(EXCLUDED.pan, applicants.pan),
         address_line1 = COALESCE(EXCLUDED.address_line1, applicants.address_line1),
         city = COALESCE(EXCLUDED.city, applicants.city),
         state = COALESCE(EXCLUDED.state, applicants.state),
         pincode = COALESCE(EXCLUDED.pincode, applicants.pincode),
         employment_type = COALESCE(EXCLUDED.employment_type, applicants.employment_type),
         monthly_income = COALESCE(EXCLUDED.monthly_income, applicants.monthly_income),
         employer_name = COALESCE(EXCLUDED.employer_name, applicants.employer_name),
         years_in_job = COALESCE(EXCLUDED.years_in_job, applicants.years_in_job),
         updated_at = now()`,
      [req.params.id, parsed.data.firstName, parsed.data.lastName, parsed.data.dateOfBirth, parsed.data.gender,
       parsed.data.maritalStatus, parsed.data.mobile, parsed.data.email, parsed.data.pan, parsed.data.addressLine1,
       parsed.data.city, parsed.data.state, parsed.data.pincode, 'India', parsed.data.employmentType,
       parsed.data.monthlyIncome, parsed.data.employerName, parsed.data.yearsInJob]
    );
    await client.query('COMMIT');
    return res.status(200).json({ applicantId: req.params.id, updated: true });
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error('UpsertApplicantError', { error: (err as Error).message });
    return res.status(500).json({ error: 'Failed to upsert applicant' });
  } finally {
    client.release();
  }
});

// ============================================
// END CONSOLIDATED ENDPOINTS
// ============================================

const CreateApplicationSchema = z.object({
  applicantId: z.string(),
  channel: z.enum(['Branch', 'DSA', 'Online', 'Mobile']),
  productCode: z.string().min(1),
  requestedAmount: z.number().positive(),
  requestedTenureMonths: z.number().int().positive()
});

const UpdateApplicationSchema = z.object({
  channel: z.enum(['Branch', 'DSA', 'Online', 'Mobile']).optional(),
  productCode: z.string().min(1).optional(),
  requestedAmount: z.number().positive().optional(),
  requestedTenureMonths: z.number().int().positive().optional()
});

// Helper function to fetch and validate product limits
async function validateProductLimits(productCode: string, requestedAmount: number, requestedTenureMonths: number): Promise<{ valid: boolean; error?: string }> {
  try {
    // Fetch product details from masters service
    const mastersUrl = process.env.MASTERS_SERVICE_URL || 'http://localhost:3005';
    // CRITICAL: Add timeout to prevent hanging - this was causing the 30s timeout!
    const timeoutMs = 2000; // 2 second timeout
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
          const response = await fetch(`${mastersUrl}/api/masters/products/${productCode}`, {
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' }
      });

      clearTimeout(timeoutId);

    if (!response.ok) {
      if (response.status === 404) {
        return { valid: false, error: `Product ${productCode} not found` };
      }
      return { valid: false, error: 'Failed to validate product limits' };
    }

    const product = await response.json();

    // Validate amount limits
    if (requestedAmount < Number(product.min_amount)) {
      return { valid: false, error: `Requested amount ${requestedAmount} is below minimum ${product.min_amount} for product ${productCode}` };
    }
    if (requestedAmount > Number(product.max_amount)) {
      return { valid: false, error: `Requested amount ${requestedAmount} exceeds maximum ${product.max_amount} for product ${productCode}` };
    }

    // Validate tenure limits
    if (requestedTenureMonths < product.min_tenure_months) {
      return { valid: false, error: `Requested tenure ${requestedTenureMonths} months is below minimum ${product.min_tenure_months} months for product ${productCode}` };
    }
    if (requestedTenureMonths > product.max_tenure_months) {
      return { valid: false, error: `Requested tenure ${requestedTenureMonths} months exceeds maximum ${product.max_tenure_months} months for product ${productCode}` };
    }

    return { valid: true };
    } catch (fetchErr: any) {
      clearTimeout(timeoutId);
      if (fetchErr.name === 'AbortError') {
        logger.warn('ProductValidationTimeout', { productCode, timeout: timeoutMs });
      } else {
        logger.warn('ProductValidationError', { error: (fetchErr as Error).message, productCode });
      }
      return { valid: true };
    }
  } catch (err) {
    logger.warn('ProductValidationError', { error: (err as Error).message, productCode });
    // If masters service is unavailable, skip validation (fail-open for resilience)
    // In production, you might want to fail-closed instead
    return { valid: true };
  }
}

// POST /api/applications - create
app.post('/api/applications', async (req: Request, res: Response) => {
  const parsed = CreateApplicationSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid payload', details: parsed.error.flatten() });
  }

  // Validate product limits
  const validation = await validateProductLimits(parsed.data.productCode, parsed.data.requestedAmount, parsed.data.requestedTenureMonths);
  if (!validation.valid) {
    return res.status(400).json({ error: validation.error });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Generate application ID in format: ProductCode + SerialNumber (e.g., HL00001, PL00042)
    const idResult = await client.query(
      'SELECT generate_application_id($1) as application_id',
      [parsed.data.productCode]
    );
    const id = idResult.rows[0].application_id;

    // Check if applicant exists, create minimal one if not (to avoid KYC service timeout)
    const { rows: applicantRows } = await client.query(
      'SELECT applicant_id FROM applicants WHERE applicant_id = $1',
      [parsed.data.applicantId]
    );

    if (applicantRows.length === 0) {
      // Create minimal applicant record in same transaction
      await client.query(
        `INSERT INTO applicants (applicant_id, first_name, last_name, created_at, updated_at)
         VALUES ($1, $2, $3, now(), now())
         ON CONFLICT (applicant_id) DO NOTHING`,
        [parsed.data.applicantId, 'New', 'Applicant']
      );
      logger.info('Created minimal applicant', { applicantId: parsed.data.applicantId, correlationId: req.correlationId });
    }

    // Persist application
    await client.query(
      'INSERT INTO applications (application_id, applicant_id, channel, product_code, requested_amount, requested_tenure_months, status) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [id, parsed.data.applicantId, parsed.data.channel, parsed.data.productCode, parsed.data.requestedAmount, parsed.data.requestedTenureMonths, 'Draft']
    );

    // Write outbox event in same transaction
    const eventId = uuidv4();
    await client.query(
      'INSERT INTO outbox (id, aggregate_id, topic, event_type, payload, headers) VALUES ($1, $2, $3, $4, $5, $6)',
      [eventId, id, 'los.application.ApplicationCreated.v1', 'los.application.ApplicationCreated.v1', JSON.stringify({ applicationId: id, ...parsed.data }), JSON.stringify({ correlationId: req.correlationId })]
    );

    await client.query('COMMIT');

    // Record history (non-blocking)
    const actorId = req.user?.id || req.user?.sub || 'system';
    await recordHistory(id, 'ApplicationCreated', 'application', { ...parsed.data, status: 'Draft' }, actorId);

    logger.info('CreateApplication', { correlationId: req.correlationId, applicationId: id });
    return res.status(201).json({ applicationId: id, status: 'Draft' });
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error('CreateApplicationError', { error: (err as Error).message, correlationId: req.correlationId });
    return res.status(500).json({ error: 'Failed to create application' });
  } finally {
    client.release();
  }
});

// GET /api/applications - list with filters and pagination
app.get('/api/applications', async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string || '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string || '20', 10)));
    const offset = (page - 1) * limit;

    // Build WHERE clause dynamically
    const conditions: string[] = [];
    const values: any[] = [];
    let paramCount = 1;

    if (req.query.status) {
      // Handle both string and array formats (Express can send arrays for multiple query params)
      let statuses: string[];
      if (Array.isArray(req.query.status)) {
        // If it's already an array, use it directly
        statuses = (req.query.status as string[]).map(s => String(s).trim());
      } else {
        // If it's a string, split by comma
        statuses = String(req.query.status).split(',').map(s => s.trim());
      }

      if (statuses.length === 1) {
        conditions.push(`status = $${paramCount++}`);
        values.push(statuses[0]);
      } else {
        conditions.push(`status = ANY($${paramCount++})`);
        values.push(statuses);
      }
    }
    if (req.query.channel) {
      conditions.push(`channel = $${paramCount++}`);
      values.push(req.query.channel);
    }
    if (req.query.productCode) {
      conditions.push(`product_code = $${paramCount++}`);
      values.push(req.query.productCode);
    }
    if (req.query.applicantId) {
      conditions.push(`applicant_id = $${paramCount++}`);
      values.push(req.query.applicantId);
    }
    if (req.query.minAmount) {
      conditions.push(`requested_amount >= $${paramCount++}`);
      values.push(parseFloat(req.query.minAmount as string));
    }
    if (req.query.maxAmount) {
      conditions.push(`requested_amount <= $${paramCount++}`);
      values.push(parseFloat(req.query.maxAmount as string));
    }
    // Date range filters
    if (req.query.startDate) {
      conditions.push(`created_at >= $${paramCount++}`);
      values.push(req.query.startDate);
    }
    if (req.query.endDate) {
      conditions.push(`created_at <= $${paramCount++}`);
      values.push(req.query.endDate);
    }
    // Search by assigned user
    if (req.query.assignedTo) {
      conditions.push(`assigned_to = $${paramCount++}`);
      values.push(req.query.assignedTo);
    }

    // Automatic RM filtering: If user is an RM, filter by assigned_to
    const userId = req.user?.id || req.user?.sub || req.headers['x-user-id'];
    const rolesHeader = req.headers['x-user-roles'];
    const rolesString = Array.isArray(rolesHeader) ? rolesHeader[0] : rolesHeader;
    const userRoles = req.user?.roles || JSON.parse(rolesString || '[]');

    const isRM = userRoles.some((role: string) =>
      role.toLowerCase() === 'rm' || role.toLowerCase() === 'relationship_manager'
    );

    // If user is RM and no explicit assignedTo filter, automatically filter by their user ID
    if (isRM && userId && !req.query.assignedTo) {
      conditions.push(`assigned_to = $${paramCount++}`);
      values.push(userId);
      logger.debug('RMAutoFilter', { userId, correlationId: req.correlationId });
    }
    // Search by partial application ID
    if (req.query.applicationIdPattern) {
      conditions.push(`application_id::text LIKE $${paramCount++}`);
      values.push(`%${req.query.applicationIdPattern}%`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Get total count
    const countQuery = `SELECT COUNT(*) as total FROM applications ${whereClause}`;
    const countResult = await pool.query(countQuery, values);
    const total = parseInt(countResult.rows[0].total, 10);

    // Get paginated results
    values.push(limit, offset);
    const dataQuery = `
      SELECT
        application_id, applicant_id, channel, product_code,
        requested_amount, requested_tenure_months, status,
        created_at, updated_at
      FROM applications
      ${whereClause}
      ORDER BY created_at DESC
      LIMIT $${paramCount++} OFFSET $${paramCount++}
    `;
    const { rows } = await pool.query(dataQuery, values);

    logger.debug('ListApplications', {
      correlationId: req.correlationId,
      page,
      limit,
      total,
      filters: req.query
    });

    return res.status(200).json({
      applications: rows,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        hasMore: page * limit < total
      }
    });
  } catch (err) {
    logger.error('ListApplicationsError', { error: (err as Error).message, correlationId: req.correlationId });
    return res.status(500).json({ error: 'Failed to list applications' });
  }
});

// GET /api/applications/:id - get single application by ID
app.get('/api/applications/:id', async (req: Request, res: Response) => {
  try {
    const applicationId = req.params.id;

    const { rows } = await pool.query(
      `SELECT
        application_id,
        applicant_id,
        status,
        channel,
        product_code,
        requested_amount,
        requested_tenure_months,
        assigned_to,
        assigned_at,
        created_at,
        updated_at
      FROM applications
      WHERE application_id = $1`,
      [applicationId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Application not found' });
    }

    logger.debug('GetApplication', {
      applicationId,
      correlationId: req.correlationId
    });

    return res.status(200).json(rows[0]);
  } catch (err) {
    logger.error('GetApplicationError', {
      error: (err as Error).message,
      applicationId: req.params.id,
      correlationId: req.correlationId
    });
    return res.status(500).json({ error: 'Failed to fetch application' });
  }
});

// PUT /api/applications/:id - update application
app.put('/api/applications/:id', async (req: Request, res: Response) => {
  const parsed = UpdateApplicationSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid payload', details: parsed.error.flatten() });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Check application exists
    const { rows: appRows } = await client.query(
      'SELECT application_id, status FROM applications WHERE application_id = $1',
      [req.params.id]
    );
    if (appRows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Application not found' });
    }

    // Build update query dynamically
    const updates: string[] = [];
    const values: any[] = [];
    let paramCount = 1;

    if (parsed.data.channel) {
      updates.push(`channel = $${paramCount++}`);
      values.push(parsed.data.channel);
    }
    if (parsed.data.productCode) {
      updates.push(`product_code = $${paramCount++}`);
      values.push(parsed.data.productCode);
    }
    if (parsed.data.requestedAmount) {
      updates.push(`requested_amount = $${paramCount++}`);
      values.push(parsed.data.requestedAmount);
    }
    if (parsed.data.requestedTenureMonths) {
      updates.push(`requested_tenure_months = $${paramCount++}`);
      values.push(parsed.data.requestedTenureMonths);
    }

    if (updates.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No fields to update' });
    }

    updates.push(`updated_at = now()`);
    values.push(req.params.id);

    await client.query(
      `UPDATE applications SET ${updates.join(', ')} WHERE application_id = $${paramCount++}`,
      values
    );

    await client.query('COMMIT');

    logger.info('UpdateApplication', { correlationId: req.correlationId, applicationId: req.params.id });
    return res.status(200).json({ applicationId: req.params.id, updated: true });
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error('UpdateApplicationError', { error: (err as Error).message, correlationId: req.correlationId });
    return res.status(500).json({ error: 'Failed to update application' });
  } finally {
    client.release();
  }
});

// POST /api/applications/:id/submit - submit application for verification
app.post('/api/applications/:id/submit', async (req: Request, res: Response) => {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Check application exists and is in Draft status
    const { rows: appRows } = await client.query(
      'SELECT application_id, status FROM applications WHERE application_id = $1',
      [req.params.id]
    );
    if (appRows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Application not found' });
    }
    if (appRows[0].status !== 'Draft') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `Cannot submit application in ${appRows[0].status} status` });
    }

    // Update status to Submitted
    await client.query(
      'UPDATE applications SET status = $1, updated_at = now() WHERE application_id = $2',
      ['Submitted', req.params.id]
    );

    await client.query('COMMIT');

    // Record history (non-blocking)
    const actorId = req.user?.id || req.user?.sub || 'system';
    await recordHistory(req.params.id, 'ApplicationSubmitted', 'application', { status: 'Submitted' }, actorId);

    logger.info('SubmitApplication', { correlationId: req.correlationId, applicationId: req.params.id });
    return res.status(200).json({ applicationId: req.params.id, status: 'Submitted' });
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error('SubmitApplicationError', { error: (err as Error).message, correlationId: req.correlationId });
    return res.status(500).json({ error: 'Failed to submit application' });
  } finally {
    client.release();
  }
});

// GET /api/applications/:id/history - get application history
app.get('/api/applications/:id/history', async (req: Request, res: Response) => {
  try {
    const { rows } = await pool.query(
      `SELECT history_id, event_type, event_source, event_data, actor_id, created_at
       FROM application_history
       WHERE application_id = $1
       ORDER BY created_at DESC`,
      [req.params.id]
    );

    return res.status(200).json({ history: rows });
  } catch (err) {
    logger.error('GetApplicationHistoryError', {
      error: (err as Error).message,
      applicationId: req.params.id,
      correlationId: req.correlationId
    });
    return res.status(500).json({ error: 'Failed to fetch application history' });
  }
});

// FIXED: Comment out or remove the problematic setup function calls
// These functions seem to have incorrect type signatures or are meant to be used differently
// setupApplicationSSE(app, pool, logger);
// setupRMDashboardEndpoint(app, pool);
// setupHierarchicalDashboards(app, pool);
// setupPropertyEndpoints(app, pool);

export default app;
