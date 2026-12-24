import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { context, propagation } from '@opentelemetry/api';
import { Queue } from 'bullmq';
import { DatabaseService } from '../database/database.service';

export const DISPATCH_QUEUE = 'dispatch';

@Injectable()
export class OutboxService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxService.name);
  private timer: NodeJS.Timeout | null = null;
  private isPolling = false;

  constructor(
    private readonly db: DatabaseService,
    @InjectQueue(DISPATCH_QUEUE) private readonly dispatchQueue: Queue,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, 500);
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pollOnce(): Promise<void> {
    if (this.isPolling) return;
    this.isPolling = true;
    try {
      await this.db.withTransaction(async (client) => {
        const res = await client.query<{
          id: string;
          event_type: string;
          aggregate_id: string;
          payload: Record<string, unknown>;
        }>(
          `SELECT id, event_type, aggregate_id, payload
           FROM outbox_events
           WHERE published_at IS NULL
           ORDER BY created_at ASC
           LIMIT 50
           FOR UPDATE SKIP LOCKED`,
        );

        if (!res.rowCount || res.rowCount === 0) return;

        const publishedIds: string[] = [];
        for (const row of res.rows) {
          if (row.event_type === 'ORDER_READY') {
            const attempt = Number(row.payload.attempt ?? 1);
            const traceCarrier: Record<string, string> = {};
            propagation.inject(context.active(), traceCarrier);

            await this.dispatchQueue.add(
              'dispatch-order',
              { ...row.payload, _trace: traceCarrier },
              {
                jobId: `dispatch_${row.aggregate_id}_attempt_${attempt}`,
                removeOnComplete: 500,
                removeOnFail: 500,
                attempts: 3,
                backoff: { type: 'exponential', delay: 1000 },
              },
            );
          }
          publishedIds.push(row.id);
        }

        if (publishedIds.length > 0) {
          await client.query(
            `UPDATE outbox_events
             SET published_at = NOW()
             WHERE id = ANY($1::bigint[])`,
            [publishedIds],
          );
        }
      });
    } catch (err) {
      this.logger.error('Outbox poll failed', err);
    } finally {
      this.isPolling = false;
    }
  }
}
