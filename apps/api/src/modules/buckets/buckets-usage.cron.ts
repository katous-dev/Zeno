import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { eq, isNull } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../../infrastructure/database/database.module';
import { buckets, users } from '../../infrastructure/database/schema';
import { BucketsService } from './buckets.service';

@Injectable()
export class BucketsUsageCron {
  private readonly logger = new Logger(BucketsUsageCron.name);
  private running = false;

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
    @Inject(BucketsService) private readonly bucketsService: BucketsService,
  ) {}

  @Cron('*/5 * * * *')
  async handleUsageSync(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;

    try {
      const [activeBucketOwners, overQuotaUsers] = await Promise.all([
        this.db
          .selectDistinct({ userId: buckets.userId })
          .from(buckets)
          .where(isNull(buckets.deletedAt)),
        this.db.select({ userId: users.id }).from(users).where(eq(users.isOverQuota, true)),
      ]);

      const userIds = new Set<string>();
      for (const row of activeBucketOwners) {
        userIds.add(row.userId);
      }
      for (const row of overQuotaUsers) {
        userIds.add(row.userId);
      }

      for (const userId of userIds) {
        try {
          await this.bucketsService.syncUserUsage(userId);
        } catch (err) {
          this.logger.warn(
            `Background bucket usage sync failed for user ${userId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }
}
