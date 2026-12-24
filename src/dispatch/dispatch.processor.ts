import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  context,
  propagation,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { Job, Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { DatabaseService } from '../database/database.service';
import { RIDER_GEO_KEY, riderHeartbeatKey } from '../eval/eval.service';
import { DISPATCH_QUEUE } from '../outbox/outbox.service';
import { RedisService } from '../redis/redis.service';
import { riderPendingOfferKey } from '../riders/riders.service';

export interface DispatchOrderJob {
  order_id: string;
  restaurant_id: string;
  lat: number;
  lng: number;
  attempt: number;
  _trace?: Record<string, string>;
}

export interface ExpireOfferJob {
  offer_id: string;
  order_id: string;
  restaurant_id: string;
  lat: number;
  lng: number;
  attempt: number;
  _trace?: Record<string, string>;
}

@Processor(DISPATCH_QUEUE, { concurrency: 10 })
export class DispatchProcessor extends WorkerHost {
  private readonly logger = new Logger(DispatchProcessor.name);
  private readonly tracer = trace.getTracer('tomato-dispatch');

  constructor(
    private readonly configService: ConfigService,
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    @InjectQueue(DISPATCH_QUEUE) private readonly dispatchQueue: Queue,
  ) {
    super();
  }

  async process(job: Job<any, any, string>): Promise<void> {
    const parentCtx = job.data?._trace
      ? propagation.extract(context.active(), job.data._trace)
      : context.active();

    return context.with(parentCtx, () =>
      this.tracer.startActiveSpan(`bullmq.${job.name}`, async (span) => {
        span.setAttribute('order.id', String(job.data?.order_id ?? ''));
        span.setAttribute('dispatch.attempt', Number(job.data?.attempt ?? 1));
        try {
          if (job.name === 'dispatch-order') {
            await this.handleDispatchOrder(job.data as DispatchOrderJob);
          } else if (job.name === 'expire-offer') {
            await this.handleExpireOffer(job.data as ExpireOfferJob);
          }
        } catch (err) {
          span.recordException(err as Error);
          span.setStatus({ code: SpanStatusCode.ERROR });
          throw err;
        } finally {
          span.end();
        }
      }),
    );
  }

  private getSearchRadiusKm(attempt: number, isSurge = false): number {
    if (isSurge) {
      if (attempt <= 3) return 6;
      if (attempt <= 6) return 12;
      return 25;
    }
    if (attempt <= 3) return 3;
    if (attempt <= 6) return 6;
    if (attempt <= 10) return 12;
    return 25;
  }

  private async handleDispatchOrder(data: DispatchOrderJob): Promise<void> {
    const { order_id, restaurant_id, lat, lng, attempt = 1 } = data;
    const baseOfferTtl = Number(
      this.configService.get<string>('DISPATCH_OFFER_TTL_SECONDS') || '30',
    );

    // Quick pre-check before hitting Redis GEO
    const preCheck = await this.db.query<{ status: string }>(
      'SELECT status FROM orders WHERE id = $1',
      [order_id],
    );
    if (!preCheck.rowCount || preCheck.rows[0].status !== 'READY') {
      return;
    }

    const activeAssign = await this.db.query(
      `SELECT 1 FROM assignments WHERE order_id = $1 AND status = 'ACTIVE'`,
      [order_id],
    );
    if (activeAssign.rowCount && activeAssign.rowCount > 0) {
      return;
    }

    // Surge detection: compare unassigned READY orders vs online riders with free capacity
    const surgeRes = await this.db.query<{
      ready_unassigned: string;
      free_riders: string;
    }>(
      `SELECT
         (SELECT COUNT(*) FROM orders o
          WHERE o.status = 'READY'
            AND NOT EXISTS (
              SELECT 1 FROM assignments a WHERE a.order_id = o.id AND a.status = 'ACTIVE'
            ))::text AS ready_unassigned,
         (SELECT COUNT(*) FROM riders r
          WHERE r.is_online = true AND r.active_orders < r.capacity)::text AS free_riders`,
    );
    const readyUnassigned = Number(surgeRes.rows[0]?.ready_unassigned ?? 0);
    const freeRiders = Math.max(1, Number(surgeRes.rows[0]?.free_riders ?? 1));
    const surgeRatio = Number((readyUnassigned / freeRiders).toFixed(2));
    const isSurge = surgeRatio >= 1.5;
    const offerTtl = isSurge ? Math.min(baseOfferTtl, 20) : baseOfferTtl;

    const radiusKm = this.getSearchRadiusKm(attempt, isSurge);
    const redis = this.redis.getClient();

    const geoCandidates = (await redis.geosearch(
      RIDER_GEO_KEY,
      'FROMLONLAT',
      lng,
      lat,
      'BYRADIUS',
      radiusKm,
      'km',
      'ASC',
      'COUNT',
      40,
    )) as string[];

    // Check which riders already got an offer for this order
    const offeredRes = await this.db.query<{ rider_id: string }>(
      'SELECT rider_id FROM dispatch_offers WHERE order_id = $1',
      [order_id],
    );
    const alreadyOffered = new Set(offeredRes.rows.map((r) => r.rider_id));

    const freshCandidates: string[] = [];
    const staleCandidates: string[] = [];

    if (geoCandidates.length > 0) {
      const pipe = redis.pipeline();
      for (const riderId of geoCandidates) {
        pipe.exists(riderHeartbeatKey(riderId));
        pipe.exists(riderPendingOfferKey(riderId));
      }
      const res = await pipe.exec();

      for (let i = 0; i < geoCandidates.length; i++) {
        const riderId = geoCandidates[i];
        const hasHeartbeat = res?.[i * 2]?.[1] === 1;
        const hasPendingOffer = res?.[i * 2 + 1]?.[1] === 1;

        if (!hasHeartbeat) {
          staleCandidates.push(riderId);
          continue;
        }
        // Skip riders already holding another pending offer
        if (hasPendingOffer) {
          continue;
        }
        // Avoid re-offering to the same rider on early attempts
        if (attempt <= 5 && alreadyOffered.has(riderId)) {
          continue;
        }
        freshCandidates.push(riderId);
      }

      if (staleCandidates.length > 0) {
        await redis.zrem(RIDER_GEO_KEY, ...staleCandidates);
      }
    }

    if (freshCandidates.length === 0) {
      await this.scheduleRetryOrExhaust(data);
      return;
    }

    const offerId = randomUUID();
    let chosenRiderId: string | null = null;

    try {
      chosenRiderId = await this.db.withTransaction(async (client) => {
        const orderRes = await client.query<{ status: string }>(
          'SELECT status FROM orders WHERE id = $1 FOR UPDATE',
          [order_id],
        );
        if (!orderRes.rowCount || orderRes.rows[0].status !== 'READY') {
          return null;
        }

        const existingPending = await client.query(
          `SELECT 1 FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
          [order_id],
        );
        if (existingPending.rowCount && existingPending.rowCount > 0) {
          return null;
        }

        const existingAssign = await client.query(
          `SELECT 1 FROM assignments WHERE order_id = $1 AND status = 'ACTIVE'`,
          [order_id],
        );
        if (existingAssign.rowCount && existingAssign.rowCount > 0) {
          return null;
        }

        // Pessimistic lock with SKIP LOCKED (EXISTS avoids duplicate rows from joins):
        // Batching bonus: prefer riders already carrying an active order from the same restaurant.
        // Surge-aware: during high demand (isSurge), prioritize riders with more remaining capacity.
        const riderRes = await client.query<{ id: string; batched: boolean }>(
          `SELECT r.id,
             EXISTS (
               SELECT 1 FROM assignments a
               JOIN orders o ON o.id = a.order_id
               WHERE a.rider_id = r.id AND a.status = 'ACTIVE' AND o.restaurant_id = $2
             ) AS batched
           FROM riders r
           WHERE r.id = ANY($1::uuid[])
             AND r.active_orders < r.capacity
           ORDER BY
             CASE WHEN EXISTS (
               SELECT 1 FROM assignments a
               JOIN orders o ON o.id = a.order_id
               WHERE a.rider_id = r.id AND a.status = 'ACTIVE' AND o.restaurant_id = $2
             ) THEN 0 ELSE 1 END ASC,
             CASE WHEN $3::boolean THEN (r.capacity - r.active_orders) ELSE 0 END DESC,
             array_position($1::uuid[], r.id) ASC
           LIMIT 1
           FOR UPDATE OF r SKIP LOCKED`,
          [freshCandidates, restaurant_id, isSurge],
        );

        if (!riderRes.rowCount || riderRes.rowCount === 0) {
          return null;
        }

        const riderId = riderRes.rows[0].id;
        const batched = Boolean(riderRes.rows[0].batched);

        await client.query(
          `INSERT INTO dispatch_offers (id, order_id, rider_id, status, attempt, expires_at)
           VALUES ($1, $2, $3, 'PENDING', $4, NOW() + ($5 || ' seconds')::interval)`,
          [offerId, order_id, riderId, attempt, String(offerTtl)],
        );

        await client.query(
          `INSERT INTO order_events (order_id, event_type, payload)
           VALUES ($1, 'DISPATCH_OFFER_CREATED', $2::jsonb)`,
          [
            order_id,
            JSON.stringify({
              offer_id: offerId,
              rider_id: riderId,
              attempt,
              batched,
              surge_mode: isSurge,
              surge_ratio: surgeRatio,
            }),
          ],
        );

        return riderId;
      });
    } catch (err: any) {
      // Unique index uq_pending_offer_per_order or uq_active_assignment_per_order caught a parallel race safely
      if (err?.code === '23505') {
        this.logger.debug(
          `Concurrent dispatch race prevented by DB constraint for order ${order_id}`,
        );
        return;
      }
      throw err;
    }

    if (!chosenRiderId) {
      // Either order is no longer dispatchable or all candidates were locked/full
      const stillReady = await this.db.query<{ status: string }>(
        'SELECT status FROM orders WHERE id = $1',
        [order_id],
      );
      if (stillReady.rows[0]?.status === 'READY') {
        await this.scheduleRetryOrExhaust(data);
      }
      return;
    }

    await redis.set(riderPendingOfferKey(chosenRiderId), offerId, 'EX', offerTtl);

    await this.dispatchQueue.add(
      'expire-offer',
      {
        offer_id: offerId,
        order_id,
        restaurant_id,
        lat,
        lng,
        attempt,
      } satisfies ExpireOfferJob,
      {
        jobId: `expire_${offerId}`,
        delay: offerTtl * 1000,
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    );
  }

  private async handleExpireOffer(data: ExpireOfferJob): Promise<void> {
    const expired = await this.db.withTransaction(async (client) => {
      const res = await client.query<{ rider_id: string }>(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = NOW()
         WHERE id = $1
           AND status = 'PENDING'
           AND expires_at <= NOW()
         RETURNING rider_id`,
        [data.offer_id],
      );
      if (!res.rowCount || res.rowCount === 0) {
        return null;
      }

      await client.query(
        `INSERT INTO order_events (order_id, event_type, payload)
         VALUES ($1, 'DISPATCH_OFFER_EXPIRED', $2::jsonb)`,
        [
          data.order_id,
          JSON.stringify({
            offer_id: data.offer_id,
            rider_id: res.rows[0].rider_id,
            attempt: data.attempt,
          }),
        ],
      );

      return res.rows[0].rider_id;
    });

    if (!expired) {
      return;
    }

    await this.redis.getClient().del(riderPendingOfferKey(expired));

    const nextAttempt = data.attempt + 1;
    await this.dispatchQueue.add(
      'dispatch-order',
      {
        order_id: data.order_id,
        restaurant_id: data.restaurant_id,
        lat: data.lat,
        lng: data.lng,
        attempt: nextAttempt,
      } satisfies DispatchOrderJob,
      {
        jobId: `dispatch_${data.order_id}_attempt_${nextAttempt}`,
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    );
  }

  private async scheduleRetryOrExhaust(data: DispatchOrderJob): Promise<void> {
    if (data.attempt >= 20) {
      await this.db.query(
        `INSERT INTO order_events (order_id, event_type, payload)
         VALUES ($1, 'DISPATCH_EXHAUSTED', $2::jsonb)`,
        [data.order_id, JSON.stringify({ attempts: data.attempt })],
      );
      return;
    }

    const nextAttempt = data.attempt + 1;
    await this.dispatchQueue.add(
      'dispatch-order',
      {
        ...data,
        attempt: nextAttempt,
      } satisfies DispatchOrderJob,
      {
        jobId: `dispatch_${data.order_id}_attempt_${nextAttempt}`,
        delay: 2500,
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    );
  }
}
