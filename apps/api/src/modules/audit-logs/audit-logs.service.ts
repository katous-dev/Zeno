import { isIP } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AuditLogDto,
  type ListAuditLogsQueryInput,
  type PaginatedResponse,
  listAuditLogsQuerySchema,
} from '@rustfs-cloud/shared';
import { type SQL, and, desc, eq, lt } from 'drizzle-orm';
import { AppError } from '../../common/errors/app.error';
import { DRIZZLE_DB, type DrizzleDb } from '../../infrastructure/database/database.module';
import { auditLogs } from '../../infrastructure/database/schema';

const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;

export interface RecordAuditLogEntry {
  actorUserId?: string | null;
  targetUserId?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string;
  userAgent?: string;
}

function normalizeAuditIp(rawIp?: string): string | null {
  if (!rawIp) {
    return null;
  }
  const trimmed = rawIp.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    const v4Candidate = trimmed.slice(7);
    if (isIP(v4Candidate) === 4) {
      return v4Candidate;
    }
  }
  return isIP(trimmed) !== 0 ? trimmed : null;
}

function normalizeAuditUserAgent(rawUa?: string): string | null {
  if (!rawUa) {
    return null;
  }
  const trimmed = rawUa.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 1024) : null;
}

export function parseAuditCursor(cursor: string): bigint {
  if (!/^[1-9]\d*$/.test(cursor)) {
    throw new AppError('VALIDATION_ERROR', 400, 'Cursor must be a positive decimal integer');
  }
  let parsed: bigint;
  try {
    parsed = BigInt(cursor);
  } catch {
    throw new AppError('VALIDATION_ERROR', 400, 'Cursor must be a positive decimal integer');
  }
  if (parsed < 1n || parsed > MAX_PG_BIGINT) {
    throw new AppError('VALIDATION_ERROR', 400, 'Cursor exceeds maximum 64-bit integer');
  }
  return parsed;
}

@Injectable()
export class AuditLogsService {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  async record(entry: RecordAuditLogEntry): Promise<void> {
    await this.db.insert(auditLogs).values({
      actorUserId: entry.actorUserId ?? null,
      targetUserId: entry.targetUserId ?? null,
      action: entry.action,
      resourceType: entry.resourceType,
      resourceId: entry.resourceId ?? null,
      metadata: entry.metadata ?? {},
      ipAddress: normalizeAuditIp(entry.ipAddress),
      userAgent: normalizeAuditUserAgent(entry.userAgent),
    });
  }

  async list(rawQuery: ListAuditLogsQueryInput = {}): Promise<PaginatedResponse<AuditLogDto>> {
    const parsed = listAuditLogsQuerySchema.safeParse(rawQuery);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
        issues: parsed.error.issues,
      });
    }

    const { cursor, limit, action, targetUserId } = parsed.data;
    const conditions: SQL[] = [];

    if (cursor !== undefined) {
      conditions.push(lt(auditLogs.id, parseAuditCursor(cursor)));
    }
    if (action !== undefined) {
      conditions.push(eq(auditLogs.action, action));
    }
    if (targetUserId !== undefined) {
      conditions.push(eq(auditLogs.targetUserId, targetUserId));
    }

    const rows = await this.db
      .select()
      .from(auditLogs)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(auditLogs.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const lastRow = pageRows[pageRows.length - 1];

    return {
      data: pageRows.map((row) => ({
        id: row.id.toString(),
        actorUserId: row.actorUserId,
        targetUserId: row.targetUserId,
        action: row.action,
        resourceType: row.resourceType,
        resourceId: row.resourceId,
        metadata: row.metadata ?? {},
        ipAddress: row.ipAddress,
        userAgent: row.userAgent,
        createdAt: row.createdAt.toISOString(),
      })),
      nextCursor: hasMore && lastRow ? lastRow.id.toString() : null,
    };
  }
}
