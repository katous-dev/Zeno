import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { and, isNotNull, lt, or } from 'drizzle-orm';
import {
	DRIZZLE_DB,
	type DrizzleDb,
} from '../../infrastructure/database/database.module';
import {
	auditLogs,
	authSessions,
	authTokens,
} from '../../infrastructure/database/schema';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const ONE_HUNDRED_EIGHTY_DAYS_MS = 180 * 24 * 60 * 60 * 1000;

export interface HousekeepingSummary {
	deletedAuthTokens: number;
	deletedAuthSessions: number;
	deletedAuditLogs: number;
}

@Injectable()
export class HousekeepingCron {
	private readonly logger = new Logger(HousekeepingCron.name);
	private running = false;

	constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

	@Cron('0 3 * * *')
	async handleNightlyHousekeeping(
		now = new Date(),
	): Promise<HousekeepingSummary> {
		if (this.running) {
			return {
				deletedAuthTokens: 0,
				deletedAuthSessions: 0,
				deletedAuditLogs: 0,
			};
		}
		this.running = true;

		try {
			const tokensCutoff = new Date(now.getTime() - SEVEN_DAYS_MS);
			const sessionsCutoff = new Date(now.getTime() - THIRTY_DAYS_MS);
			const auditLogsCutoff = new Date(
				now.getTime() - ONE_HUNDRED_EIGHTY_DAYS_MS,
			);

			const [deletedTokens, deletedSessions, deletedAudits] = await Promise.all(
				[
					this.db
						.delete(authTokens)
						.where(
							or(
								and(
									isNotNull(authTokens.usedAt),
									lt(authTokens.usedAt, tokensCutoff),
								),
								lt(authTokens.expiresAt, tokensCutoff),
							),
						)
						.returning({ id: authTokens.id }),
					this.db
						.delete(authSessions)
						.where(
							or(
								and(
									isNotNull(authSessions.revokedAt),
									lt(authSessions.revokedAt, sessionsCutoff),
								),
								lt(authSessions.expiresAt, sessionsCutoff),
							),
						)
						.returning({ id: authSessions.id }),
					this.db
						.delete(auditLogs)
						.where(lt(auditLogs.createdAt, auditLogsCutoff))
						.returning({ id: auditLogs.id }),
				],
			);

			return {
				deletedAuthTokens: deletedTokens.length,
				deletedAuthSessions: deletedSessions.length,
				deletedAuditLogs: deletedAudits.length,
			};
		} catch (err) {
			this.logger.warn(
				`Nightly housekeeping failed: ${err instanceof Error ? err.message : String(err)}`,
			);
			throw err;
		} finally {
			this.running = false;
		}
	}
}
