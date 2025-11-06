// services/document/src/server.ts
import express, { Request, Response, NextFunction } from 'express';
import { json } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { createPgPool, createLogger, createS3Client, putObjectBuffer, getPresignedUrl } from '@los/shared-libs';
import crypto from 'crypto';
import { extractDocumentMetadata } from './ocr';

// Extend Express Request type to include correlationId
declare global {
  namespace Express {
    interface Request {
      correlationId?: string;
    }
  }
}

const app = express();
const MAX_FILE_SIZE_MB = parseInt(process.env.MAX_FILE_SIZE_MB || '15', 10);
const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_SIZE_BYTES } });

app.use(json());

// Custom correlation ID middleware
const correlationIdMiddleware = (req: Request, res: Response, next: NextFunction) => {
  const correlationId = req.headers['x-correlation-id'] as string || uuidv4();
  req.correlationId = correlationId;
  res.setHeader('x-correlation-id', correlationId);
  next();
};
app.use(correlationIdMiddleware);

const pool = createPgPool();
const logger = createLogger('document-service');
const s3 = createS3Client();
const bucket = process.env.MINIO_BUCKET || 'los-docs';

app.get('/health', (_req: Request, res: Response) => res.status(200).send('OK'));

// Helper to safely access correlationId
function getCorrelationId(req: Request): string {
  return req.correlationId || 'unknown';
}

// POST /api/applications/:id/documents
app.post('/api/applications/:id/documents', upload.single('file'), async (req: Request, res: Response) => {
  if (!req.file) return res.status(400).json({ error: 'File required' });

  const allowedTypes = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png'];
  if (!allowedTypes.includes(req.file.mimetype)) {
    return res.status(400).json({ error: 'Invalid file type. Allowed: PDF, JPG, PNG' });
  }

  const docType = req.body.documentCode || req.body.docType;
  if (!docType) {
    return res.status(400).json({ error: 'documentCode or docType is required' });
  }

  const docId = uuidv4();
  const fileHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    let extractedData = null;
    let ocrProvider = null;
    let ocrConfidence = null;
    try {
      const metadata = await extractDocumentMetadata(req.file.buffer, req.file.mimetype, docType);
      extractedData = metadata;
      ocrProvider = process.env.OCR_PROVIDER || 'mock';
      ocrConfidence = metadata.confidence || null;
    } catch (ocrErr) {
      logger.warn('OCRFailed', { error: (ocrErr as Error).message, docId, docType });
    }

    const existingDoc = await client.query(
      'SELECT doc_id, version FROM documents WHERE application_id = $1 AND doc_type = $2 ORDER BY version DESC LIMIT 1',
      [req.params.id, docType]
    );

    const version = existingDoc.rows.length > 0 ? existingDoc.rows[0].version + 1 : 1;
    const previousVersionId = existingDoc.rows.length > 0 ? existingDoc.rows[0].doc_id : null;

    await client.query(
      'INSERT INTO documents (doc_id, application_id, doc_type, file_name, file_type, size_bytes, hash, status, extracted_data, ocr_provider, ocr_confidence, version, previous_version_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)',
      [docId, req.params.id, docType, req.file.originalname, req.file.mimetype, req.file.size, fileHash, 'Uploaded', extractedData ? JSON.stringify(extractedData) : null, ocrProvider, ocrConfidence, version, previousVersionId]
    );

    const objectKey = `${req.params.id}/${docId}/${req.file.originalname}`;
    await putObjectBuffer(s3, { bucket, key: objectKey, body: req.file.buffer, contentType: req.file.mimetype });
    await client.query('UPDATE documents SET object_key = $1 WHERE doc_id = $2', [objectKey, docId]);

    const eventId = uuidv4();
    await client.query(
      'INSERT INTO outbox (id, aggregate_id, topic, event_type, payload, headers) VALUES ($1, $2, $3, $4, $5, $6)',
      [eventId, req.params.id, 'los.document.DocumentUploaded.v1', 'los.document.DocumentUploaded.v1', JSON.stringify({ applicationId: req.params.id, docId, docType, fileName: req.file.originalname, sizeBytes: req.file.size, objectKey }), JSON.stringify({ correlationId: getCorrelationId(req) })]
    );

    await client.query('COMMIT');
    logger.info('DocumentUploaded', { correlationId: getCorrelationId(req), applicationId: req.params.id, docId, docType });
    return res.status(201).json({ applicationId: req.params.id, docId, docType, fileName: req.file.originalname });
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error('DocumentUploadError', { error: (err as Error).message, correlationId: getCorrelationId(req) });
    return res.status(500).json({ error: 'Failed to upload document' });
  } finally {
    client.release();
  }
});

// PATCH /api/documents/:docId/verify
app.patch('/api/documents/:docId/verify', async (req: Request, res: Response) => {
  const VerifySchema = z.object({ remarks: z.string().optional() });
  const parsed = VerifySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid payload' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT application_id, status FROM documents WHERE doc_id = $1', [req.params.docId]);
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Document not found' });
    }

    await client.query('UPDATE documents SET status = $1 WHERE doc_id = $2', ['Verified', req.params.docId]);

    const eventId = uuidv4();
    await client.query(
      'INSERT INTO outbox (id, aggregate_id, topic, event_type, payload, headers) VALUES ($1, $2, $3, $4, $5, $6)',
      [eventId, rows[0].application_id, 'los.document.DocumentVerified.v1', 'los.document.DocumentVerified.v1', JSON.stringify({ docId: req.params.docId, remarks: parsed.data.remarks }), JSON.stringify({ correlationId: getCorrelationId(req) })]
    );

    await client.query('COMMIT');
    logger.info('DocumentVerified', { correlationId: getCorrelationId(req), docId: req.params.docId });
    return res.status(200).json({ docId: req.params.docId, status: 'Verified', verified: true });
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error('DocumentVerifyError', { error: (err as Error).message, correlationId: getCorrelationId(req) });
    return res.status(500).json({ error: 'Failed to verify document' });
  } finally {
    client.release();
  }
});

// GET /api/applications/:id/checklist
app.get('/api/applications/:id/checklist', async (req: Request, res: Response) => {
  try {
    const appResult = await pool.query('SELECT product_code FROM applications WHERE application_id = $1', [req.params.id]);
    if (appResult.rows.length === 0) {
      return res.status(404).json({ error: 'Application not found' });
    }
    const productCode = appResult.rows[0].product_code;

    const { rows } = await pool.query(
      `SELECT DISTINCT ON (dc.doc_type)
         dc.doc_type as document_code,
         COALESCE(dm.document_name,
           CASE
             WHEN dc.doc_type = 'PAN' THEN 'PAN Card'
             WHEN dc.doc_type = 'ITR' THEN 'Income Tax Return'
             WHEN dc.doc_type = 'SALARY_SLIP' THEN 'Salary Slip'
             WHEN dc.doc_type = 'FORM_16' THEN 'Form 16'
             WHEN dc.doc_type = 'BANK_STATEMENT' THEN 'Bank Statement'
             WHEN dc.doc_type = 'AADHAAR' THEN 'Aadhaar Card'
             WHEN dc.doc_type = 'PROPERTY_DOCS' THEN 'Property Documents'
             ELSE REPLACE(dc.doc_type, '_', ' ')
           END
         ) as document_name,
         dc.required as is_mandatory,
         CASE WHEN d.doc_id IS NOT NULL THEN true ELSE false END as uploaded
       FROM document_checklist dc
       LEFT JOIN document_master dm ON dm.document_code = dc.doc_type
       LEFT JOIN documents d ON d.application_id = $2 AND d.doc_type = dc.doc_type
       WHERE dc.product_code = $1
       ORDER BY dc.doc_type, dc.required DESC`,
      [productCode, req.params.id]
    );

    return res.status(200).json({
      productCode,
      checklist: rows,
      completion: rows.length > 0 ? Math.round((rows.filter((r: any) => r.uploaded).length / rows.length) * 100) : 0
    });
  } catch (err) {
    logger.error('GetChecklistError', { error: (err as Error).message, correlationId: getCorrelationId(req) });
    return res.status(500).json({ error: 'Failed to get checklist' });
  }
});

// GET /api/applications/:id/documents
app.get('/api/applications/:id/documents', async (req: Request, res: Response) => {
  try {
    const { rows } = await pool.query(
      'SELECT doc_id, doc_type, file_name, file_type, size_bytes, status, created_at, object_key FROM documents WHERE application_id = $1 ORDER BY created_at DESC',
      [req.params.id]
    );
    const documents = rows.map((row: any) => ({
      document_id: row.doc_id,
      document_code: row.doc_type,
      document_name: row.file_name || row.doc_type,
      file_url: row.object_key ? `/api/documents/${row.doc_id}/download` : undefined,
      verification_status: row.status,
      uploaded_at: row.created_at,
      file_type: row.file_type,
      size_bytes: row.size_bytes,
    }));
    return res.status(200).json({ documents });
  } catch (err) {
    logger.error('ListDocumentsError', { error: (err as Error).message, correlationId: getCorrelationId(req) });
    return res.status(500).json({ error: 'Failed to list documents' });
  }
});

// GET /api/applications/:id/documents/compliance
app.get('/api/applications/:id/documents/compliance', async (req: Request, res: Response) => {
  try {
    const appResult = await pool.query('SELECT product_code FROM applications WHERE application_id = $1', [req.params.id]);
    if (appResult.rows.length === 0) {
      return res.status(404).json({ error: 'Application not found' });
    }
    const productCode = appResult.rows[0].product_code;

    const checklistResult = await pool.query('SELECT doc_type, required FROM document_checklist WHERE product_code = $1', [productCode]);
    const checklist = checklistResult.rows.reduce((acc: Record<string, boolean>, row: any) => {
      acc[row.doc_type] = row.required;
      return acc;
    }, {});

    const docsResult = await pool.query('SELECT doc_type, status FROM documents WHERE application_id = $1', [req.params.id]);
    const uploaded = docsResult.rows.map((r: any) => r.doc_type);
    const uploadedSet = new Set(uploaded);

    const missing: string[] = [];
    for (const [docType, required] of Object.entries(checklist)) {
      if (required && !uploadedSet.has(docType)) {
        missing.push(docType);
      }
    }

    const verified = docsResult.rows.filter((r: any) => r.status === 'Verified').length;
    const requiredCount = Object.values(checklist).filter((r: boolean) => r).length;
    const isCompliant = missing.length === 0 && verified >= requiredCount;

    return res.status(200).json({
      productCode,
      isCompliant,
      checklist,
      uploaded,
      missing,
      verified,
      requiredCount,
      totalUploaded: docsResult.rows.length
    });
  } catch (err) {
    logger.error('CheckComplianceError', { error: (err as Error).message, correlationId: getCorrelationId(req) });
    return res.status(500).json({ error: 'Failed to check compliance' });
  }
});

// GET /api/documents/:docId/download
app.get('/api/documents/:docId/download', async (req: Request, res: Response) => {
  try {
    const { rows } = await pool.query('SELECT object_key, file_name, file_type FROM documents WHERE doc_id = $1', [req.params.docId]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Document not found' });
    }
    if (!rows[0].object_key) {
      return res.status(404).json({ error: 'Document file not found (object_key missing)' });
    }

    try {
      const url = await getPresignedUrl(s3, { bucket, key: rows[0].object_key, expiresInSec: 300 });
      return res.status(200).json({
        url,
        fileName: rows[0].file_name,
        fileType: rows[0].file_type,
        expiresInSec: 300
      });
    } catch (s3Err: any) {
      logger.warn('S3PresignedUrlError', {
        error: (s3Err as Error).message,
        objectKey: rows[0].object_key,
        correlationId: getCorrelationId(req)
      });
      const directUrl = `/api/documents/${req.params.docId}/file`;
      return res.status(200).json({
        url: directUrl,
        fileName: rows[0].file_name,
        fileType: rows[0].file_type,
        expiresInSec: 300,
        note: 'Using direct download URL (S3/MinIO not available)'
      });
    }
  } catch (err) {
    logger.error('DownloadPresignError', { error: (err as Error).message, correlationId: getCorrelationId(req) });
    return res.status(500).json({ error: 'Failed to generate download link', details: (err as Error).message });
  }
});

// GET /api/documents/:docId/file - direct file download endpoint
app.get('/api/documents/:docId/file', async (req: Request, res: Response) => {
  try {
    const { rows } = await pool.query('SELECT object_key, file_name, file_type FROM documents WHERE doc_id = $1', [req.params.docId]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Document not found' });
    }
    if (!rows[0].object_key) {
      return res.status(404).json({ error: 'Document file not found' });
    }

    // In a real implementation, you would stream the file from S3/MinIO
    // For now, redirect to presigned URL or return error
    try {
      const url = await getPresignedUrl(s3, { bucket, key: rows[0].object_key, expiresInSec: 300 });
      return res.redirect(url);
    } catch (s3Err) {
      return res.status(500).json({ error: 'File storage service unavailable' });
    }
  } catch (err) {
    logger.error('DirectDownloadError', { error: (err as Error).message, correlationId: getCorrelationId(req) });
    return res.status(500).json({ error: 'Failed to download document' });
  }
});

const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 3003;
app.listen(port, () => {
  console.log(`Document service listening on ${port}`);
});
