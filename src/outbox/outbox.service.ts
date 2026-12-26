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
  private reconcileTimer: NodeJS.Timeout | null = null;
  private isPolling = false;

  constructor(
    private readonly db: DatabaseService,
    @InjectQueue(DISPATCH_QUEUE) private readonly dispatchQueue: Queue,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, 500);
    // DB-authoritative recovery: expire any PENDING offers whose delayed BullMQ job was lost on crash
    this.reconcileTimer = setInterval(() => {
      void this.reconcileExpiredOffers();
    }, 10_000);
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  async reconcileExpiredOffers(): Promise<void> {
    try {
      const reconciledCount = await this.db.withTransaction(async (client) => {
        const res = await client.query<{
          order_id: string;
          attempt: number;
          restaurant_id: string;
          lat: number;
          lng: number;
        }>(
          `WITH expired AS (
             UPDATE dispatch_offers
             SET status = 'EXPIRED', responded_at = NOW()
             WHERE status = 'PENDING' AND expires_at <= NOW()
             RETURNING id, order_id, rider_id, attempt
           )
           SELECT e.order_id, e.attempt, o.restaurant_id, r.lat, r.lng
           FROM expired e
           JOIN orders o ON o.id = e.order_id
           JOIN restaurants r ON r.id = o.restaurant_id
           WHERE o.status = 'READY'`,
        );

        for (const row of res.rows) {
          const nextAttempt = row.attempt + 1;
          await client.query(
            `INSERT INTO outbox_events (event_type, aggregate_id, payload)
             VALUES ('ORDER_READY', $1, $2::jsonb)`,
            [
              row.order_id,
              JSON.stringify({
                order_id: row.order_id,
                restaurant_id: row.restaurant_id,
                lat: row.lat,
                lng: row.lng,
                attempt: nextAttempt,
              }),
            ],
          );
        }

        return res.rows.length;
      });

      if (reconciledCount > 0) {
        void this.pollOnce();
      }
    } catch (err) {
      this.logger.error('Expired offer reconciliation failed', err);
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
