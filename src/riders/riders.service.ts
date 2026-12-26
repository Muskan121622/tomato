import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { DatabaseService } from '../database/database.service';
import { RIDER_GEO_KEY, riderHeartbeatKey } from '../eval/eval.service';
import { DISPATCH_QUEUE } from '../outbox/outbox.service';
import { RedisService } from '../redis/redis.service';
import { UpdateLocationDto } from './dto/riders.dto';

export const riderPendingOfferKey = (riderId: string) =>
  `rider:pending_offer:${riderId}`;
export const riderMetaKey = (riderId: string) => `rider:meta:${riderId}`;
const riderDbSyncKey = (riderId: string) => `rider:db_sync:${riderId}`;

@Injectable()
export class RidersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RidersService.name);
  private offlineSweepTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    @InjectQueue(DISPATCH_QUEUE) private readonly dispatchQueue: Queue,
  ) {}

  onModuleInit(): void {
    // Periodic sweep to keep PostgreSQL riders.is_online accurate after 60s silence
    this.offlineSweepTimer = setInterval(() => {
      void this.sweepOfflineRiders();
    }, 15_000);
  }

  onModuleDestroy(): void {
    if (this.offlineSweepTimer) {
      clearInterval(this.offlineSweepTimer);
      this.offlineSweepTimer = null;
    }
  }

  async sweepOfflineRiders(): Promise<void> {
    const offlineTtl = Number(
      this.configService.get<string>('RIDER_OFFLINE_TTL_SECONDS') || '60',
    );
    try {
      const res = await this.db.query<{ id: string }>(
        `UPDATE riders
         SET is_online = false, updated_at = NOW()
         WHERE is_online = true
           AND (last_seen_at IS NULL OR last_seen_at < NOW() - ($1 || ' seconds')::interval)
         RETURNING id`,
        [String(offlineTtl)],
      );
      if (res.rowCount && res.rowCount > 0) {
        const ids = res.rows.map((r) => r.id);
        await this.redis.getClient().zrem(RIDER_GEO_KEY, ...ids);
      }
    } catch (err) {
      this.logger.error('Offline rider sweep failed', err);
    }
  }

  async updateLocation(
    user: AuthUser,
    riderId: string,
    dto: UpdateLocationDto,
  ) {
    this.assertRiderAccess(user, riderId);

    const offlineTtl = Number(
      this.configService.get<string>('RIDER_OFFLINE_TTL_SECONDS') || '60',
    );
    const redis = this.redis.getClient();
    const nowMs = Date.now();
    const clientTs = dto.timestamp ?? nowMs;

    // Atomic Redis Lua script: rejects stale out-of-order timestamps without read-then-write race
    const luaScript = `
      local prev = redis.call('HGET', KEYS[3], 'client_ts')
      if prev and tonumber(ARGV[6]) < tonumber(prev) then
        return {0, 'STALE'}
      end
      redis.call('GEOADD', KEYS[1], ARGV[2], ARGV[1], ARGV[7])
      redis.call('SET', KEYS[2], ARGV[3], 'EX', tonumber(ARGV[4]))
      redis.call('HSET', KEYS[3], 'lat', ARGV[1], 'lng', ARGV[2], 'updated_at', ARGV[5], 'client_ts', ARGV[6])
      redis.call('EXPIRE', KEYS[3], tonumber(ARGV[4]) * 2)
      local synced = redis.call('GET', KEYS[4])
      return {1, synced or ''}
    `;

    const evalRes = (await redis.eval(
      luaScript,
      4,
      RIDER_GEO_KEY,
      riderHeartbeatKey(riderId),
      riderMetaKey(riderId),
      riderDbSyncKey(riderId),
      String(dto.lat),
      String(dto.lng),
      String(nowMs),
      String(offlineTtl),
      new Date(nowMs).toISOString(),
      String(clientTs),
      riderId,
    )) as [number, string];

    if (evalRes[0] === 0) {
      return { ok: true, ignored_stale: true };
    }

    const dbSyncCached = evalRes[1];

    // Throttle PostgreSQL writes to once every 20s per rider (or when coming online)
    if (!dbSyncCached) {
      const updated = await this.db.query(
        `UPDATE riders
         SET is_online = true,
             last_lat = $1,
             last_lng = $2,
             last_seen_at = NOW(),
             updated_at = NOW()
         WHERE id = $3`,
        [dto.lat, dto.lng, riderId],
      );
      if (!updated.rowCount || updated.rowCount === 0) {
        throw new NotFoundException({
          code: 'RIDER_NOT_FOUND',
          message: `Rider ${riderId} not found`,
        });
      }
      await redis.set(riderDbSyncKey(riderId), '1', 'EX', 20);
    }

    // Fan-out live location to any active orders assigned to this rider
    const activeOrders = await this.db.query<{ order_id: string }>(
      `SELECT order_id FROM assignments WHERE rider_id = $1 AND status = 'ACTIVE'`,
      [riderId],
    );

    if (activeOrders.rowCount && activeOrders.rowCount > 0) {
      const pubPipeline = redis.pipeline();
      for (const row of activeOrders.rows) {
        pubPipeline.publish(
          `order:track:${row.order_id}`,
          JSON.stringify({
            type: 'rider.location',
            order_id: row.order_id,
            rider_id: riderId,
            lat: dto.lat,
            lng: dto.lng,
            timestamp: new Date(nowMs).toISOString(),
          }),
        );
      }
      await pubPipeline.exec();
    }

    return {
      ok: true,
      rider_id: riderId,
      lat: dto.lat,
      lng: dto.lng,
      is_online: true,
    };
  }

  async getOffers(user: AuthUser, riderId: string) {
    this.assertRiderAccess(user, riderId);

    const res = await this.db.query<{
      offer_id: string;
      order_id: string;
      expires_at: Date;
      attempt: number;
    }>(
      `SELECT id AS offer_id, order_id, expires_at, attempt
       FROM dispatch_offers
       WHERE rider_id = $1
         AND status = 'PENDING'
         AND expires_at > NOW()
       ORDER BY created_at ASC`,
      [riderId],
    );

    return {
      offers: res.rows,
    };
  }

  async acceptOffer(user: AuthUser, riderId: string, offerId: string) {
    this.assertRiderAccess(user, riderId);

    const assignmentResult = await this.db.withTransaction(async (client) => {
      // 1. Lock order FIRST (global lock order across codebase: orders -> riders)
      const offerOrderRes = await client.query<{
        offer_id: string;
        offer_status: string;
        offer_rider_id: string;
        expires_at: Date;
        order_id: string;
        order_status: string;
      }>(
        `SELECT d.id AS offer_id,
                d.status AS offer_status,
                d.rider_id AS offer_rider_id,
                d.expires_at,
                o.id AS order_id,
                o.status AS order_status
         FROM dispatch_offers d
         JOIN orders o ON o.id = d.order_id
         WHERE d.id = $1
         FOR UPDATE OF o`,
        [offerId],
      );

      if (!offerOrderRes.rowCount || offerOrderRes.rowCount === 0) {
        throw new NotFoundException({
          code: 'OFFER_NOT_FOUND',
          message: 'Dispatch offer not found',
        });
      }

      const info = offerOrderRes.rows[0];
      if (info.offer_rider_id !== riderId) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'This offer does not belong to you',
        });
      }
      if (info.order_status !== 'READY') {
        throw new ConflictException({
          code: 'ORDER_NOT_DISPATCHABLE',
          message: `Order is no longer READY (status: ${info.order_status})`,
        });
      }

      // 2. Lock rider SECOND (consistent lock order: orders -> riders)
      const riderRes = await client.query<{
        id: string;
        active_orders: number;
        capacity: number;
        is_online: boolean;
      }>(
        `SELECT id, active_orders, capacity, is_online
         FROM riders
         WHERE id = $1
         FOR UPDATE`,
        [riderId],
      );

      if (!riderRes.rowCount || riderRes.rowCount === 0) {
        throw new NotFoundException({
          code: 'RIDER_NOT_FOUND',
          message: 'Rider not found',
        });
      }

      const rider = riderRes.rows[0];
      if (rider.active_orders >= rider.capacity) {
        throw new ConflictException({
          code: 'RIDER_AT_CAPACITY',
          message: `Rider has reached maximum capacity (${rider.capacity})`,
        });
      }

      // 3. Atomically claim offer only if PENDING and not expired on server clock
      const offerRes = await client.query<{ order_id: string }>(
        `UPDATE dispatch_offers
         SET status = 'ACCEPTED', responded_at = NOW()
         WHERE id = $1
           AND rider_id = $2
           AND status = 'PENDING'
           AND expires_at > NOW()
         RETURNING order_id`,
        [offerId, riderId],
      );

      if (!offerRes.rowCount || offerRes.rowCount === 0) {
        if (
          info.offer_status === 'EXPIRED' ||
          new Date(info.expires_at).getTime() <= Date.now()
        ) {
          throw new ConflictException({
            code: 'OFFER_EXPIRED',
            message: 'Dispatch offer has expired',
          });
        }
        throw new ConflictException({
          code: 'OFFER_ALREADY_HANDLED',
          message: `Offer is already in status ${info.offer_status}`,
        });
      }

      const orderId = offerRes.rows[0].order_id;

      // 4. Create assignment (protected by uq_active_assignment_per_order partial unique index)
      const assignmentId = randomUUID();
      await client.query(
        `INSERT INTO assignments (id, order_id, rider_id, status)
         VALUES ($1, $2, $3, 'ACTIVE')`,
        [assignmentId, orderId, riderId],
      );

      // 5. Increment rider active_orders
      await client.query(
        `UPDATE riders
         SET active_orders = active_orders + 1, updated_at = NOW()
         WHERE id = $1`,
        [riderId],
      );

      // 6. Record order event
      await client.query(
        `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, payload)
         VALUES ($1, 'RIDER_ASSIGNED', $2, $3, $4::jsonb)`,
        [
          orderId,
          user.userId,
          user.role,
          JSON.stringify({ rider_id: riderId, offer_id: offerId, assignment_id: assignmentId }),
        ],
      );

      return {
        assignment_id: assignmentId,
        order_id: orderId,
        rider_id: riderId,
        offer_id: offerId,
        status: 'ACTIVE',
      };
    });

    const redis = this.redis.getClient();
    await redis.del(riderPendingOfferKey(riderId));
    await redis.publish(
      `order:track:${assignmentResult.order_id}`,
      JSON.stringify({
        type: 'order.assigned',
        order_id: assignmentResult.order_id,
        rider_id: riderId,
        timestamp: new Date().toISOString(),
      }),
    );

    return assignmentResult;
  }

  async rejectOffer(user: AuthUser, riderId: string, offerId: string) {
    this.assertRiderAccess(user, riderId);

    const rejected = await this.db.withTransaction(async (client) => {
      const res = await client.query<{
        order_id: string;
        attempt: number;
      }>(
        `UPDATE dispatch_offers
         SET status = 'REJECTED', responded_at = NOW()
         WHERE id = $1 AND rider_id = $2 AND status = 'PENDING'
         RETURNING order_id, attempt`,
        [offerId, riderId],
      );

      if (!res.rowCount || res.rowCount === 0) {
        throw new ConflictException({
          code: 'OFFER_NOT_PENDING',
          message: 'Offer is not pending or does not exist',
        });
      }

      const { order_id, attempt } = res.rows[0];
      const orderRes = await client.query<{
        restaurant_id: string;
        lat: number;
        lng: number;
      }>(
        `SELECT o.restaurant_id, r.lat, r.lng
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1`,
        [order_id],
      );

      return {
        order_id,
        attempt,
        restaurant_id: orderRes.rows[0].restaurant_id,
        lat: orderRes.rows[0].lat,
        lng: orderRes.rows[0].lng,
      };
    });

    await this.redis.getClient().del(riderPendingOfferKey(riderId));

    // Immediately trigger next dispatch attempt
    const nextAttempt = rejected.attempt + 1;
    await this.dispatchQueue.add(
      'dispatch-order',
      {
        order_id: rejected.order_id,
        restaurant_id: rejected.restaurant_id,
        lat: rejected.lat,
        lng: rejected.lng,
        attempt: nextAttempt,
      },
      {
        jobId: `dispatch_${rejected.order_id}_attempt_${nextAttempt}`,
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    );

    return { ok: true, offer_id: offerId, status: 'REJECTED' };
  }

  private assertRiderAccess(user: AuthUser, riderId: string): void {
    if (user.role === 'admin') return;
    if (user.role === 'rider' && user.riderId === riderId) return;
    throw new ForbiddenException({
      code: 'FORBIDDEN',
      message: 'You are not authorized to act for this rider',
    });
  }
}
