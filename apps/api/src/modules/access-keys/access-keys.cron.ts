import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { and, eq, isNotNull, lte } from 'drizzle-orm';
import {
	DRIZZLE_DB,
	type DrizzleDb,
} from '../../infrastructure/database/database.module';
import { accessKeys } from '../../infrastructure/database/schema';
import { RustfsAdminService } from '../../infrastructure/rustfs/rustfs-admin.client';
import { BucketsService } from '../buckets/buckets.service';

@Injectable()
export class AccessKeysCron {
	private readonly logger = new Logger(AccessKeysCron.name);
	private running = false;

	constructor(
		@Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
		@Inject(RustfsAdminService)
		private readonly rustfsAdmin: RustfsAdminService,
		@Inject(BucketsService) private readonly bucketsService: BucketsService,
	) {}

	@Cron('*/15 * * * *')
	async handleExpiredKeys(): Promise<void> {
		if (this.running) {
			return;
		}
		this.running = true;

		try {
			const now = new Date();
			const expiredRows = await this.db
				.select()
				.from(accessKeys)
				.where(
					and(
						eq(accessKeys.status, 'active'),
						isNotNull(accessKeys.expiresAt),
						lte(accessKeys.expiresAt, now),
					),
				);

			const affectedUserIds = new Set<string>();

			for (const row of expiredRows) {
				try {
					await this.rustfsAdmin.deleteServiceAccount(row.accessKeyId);
					await this.db
						.update(accessKeys)
						.set({ status: 'expired' })
						.where(
							and(eq(accessKeys.id, row.id), eq(accessKeys.status, 'active')),
						);
					affectedUserIds.add(row.userId);
				} catch (err) {
					this.logger.warn(
						`Failed to expire access key ${row.accessKeyId}: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}

			for (const userId of affectedUserIds) {
				await this.bucketsService
					.invalidateOverviewCache(userId)
					.catch(() => undefined);
			}
		} finally {
			this.running = false;
		}
	}
}
