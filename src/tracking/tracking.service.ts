import {
  Injectable,
  MessageEvent,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { EventEmitter } from 'events';
import { finalize, from, interval, map, merge, Observable } from 'rxjs';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { DatabaseService } from '../database/database.service';
import { riderHeartbeatKey } from '../eval/eval.service';
import { OrdersService } from '../orders/orders.service';
import { RedisService } from '../redis/redis.service';
import { riderMetaKey } from '../riders/riders.service';
import { calculateDeliveryEta } from './eta.util';

@Injectable()
export class TrackingService implements OnModuleInit, OnModuleDestroy {
  private readonly emitter = new EventEmitter();
  private readonly channelRefCounts = new Map<string, number>();
  private activeSseConnections = 0;

  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly ordersService: OrdersService,
  ) {
    this.emitter.setMaxListeners(1000);
  }

  getActiveConnectionCount(): number {
    return this.activeSseConnections;
  }

  onModuleInit(): void {
    const sub = this.redis.getSubscriber();
    sub.on('message', (channel: string, message: string) => {
      this.emitter.emit(channel, message);
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.emitter.removeAllListeners();
  }

  async streamOrder(
    user: AuthUser,
    orderId: string,
  ): Promise<Observable<MessageEvent>> {
    // Enforce authorization & existence first
    const order = await this.ordersService.getOrder(user, orderId);

    const restRes = await this.db.query<{ lat: number; lng: number }>(
      'SELECT lat, lng FROM restaurants WHERE id = $1',
      [order.restaurant_id],
    );
    const restaurant = restRes.rows[0];
    const deliveryLat = order.delivery_lat ?? restaurant.lat + 0.01;
    const deliveryLng = order.delivery_lng ?? restaurant.lng + 0.01;

    const channel = `order:track:${orderId}`;
    // Subscribe & buffer incoming events BEFORE building snapshot so zero updates are missed
    const bufferedRaw: string[] = [];
    let buffering = true;
    const bufferListener = (raw: string) => {
      if (buffering) bufferedRaw.push(raw);
    };
    this.emitter.on(channel, bufferListener);
    await this.subscribeChannel(channel);
    this.activeSseConnections++;

    let initialSnapshot: Awaited<ReturnType<TrackingService['buildSnapshot']>>;
    try {
      initialSnapshot = await this.buildSnapshot(
        order,
        restaurant.lat,
        restaurant.lng,
        deliveryLat,
        deliveryLng,
      );
    } catch (err) {
      buffering = false;
      this.emitter.off(channel, bufferListener);
      this.activeSseConnections = Math.max(0, this.activeSseConnections - 1);
      await this.unsubscribeChannel(channel);
      throw err;
    }

    const toMessageEvent = (raw: string): MessageEvent | null => {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (
          parsed.type === 'rider.location' &&
          typeof parsed.lat === 'number' &&
          typeof parsed.lng === 'number'
        ) {
          parsed.eta = calculateDeliveryEta({
            orderStatus: order.status,
            riderLat: parsed.lat,
            riderLng: parsed.lng,
            restaurantLat: restaurant.lat,
            restaurantLng: restaurant.lng,
            deliveryLat,
            deliveryLng,
          });
        }
        return {
          type: String(parsed.type || 'update'),
          data: parsed,
        };
      } catch {
        return null;
      }
    };

    const snapshot$ = from([
      {
        type: 'snapshot',
        data: initialSnapshot,
      } satisfies MessageEvent,
      ...bufferedRaw
        .map(toMessageEvent)
        .filter((ev): ev is MessageEvent => ev !== null),
    ]);

    const liveEvents$ = new Observable<MessageEvent>((observer) => {
      buffering = false;
      this.emitter.off(channel, bufferListener);

      const listener = (raw: string) => {
        const ev = toMessageEvent(raw);
        if (ev) observer.next(ev);
      };

      this.emitter.on(channel, listener);
      return () => {
        this.emitter.off(channel, listener);
      };
    });

    const keepalive$ = interval(15_000).pipe(
      map(
        () =>
          ({
            type: 'heartbeat',
            data: { timestamp: new Date().toISOString() },
          }) satisfies MessageEvent,
      ),
    );

    return merge(snapshot$, liveEvents$, keepalive$).pipe(
      finalize(() => {
        this.activeSseConnections = Math.max(0, this.activeSseConnections - 1);
        void this.unsubscribeChannel(channel);
      }),
    );
  }

  private async buildSnapshot(
    order: Awaited<ReturnType<OrdersService['getOrder']>>,
    restaurantLat: number,
    restaurantLng: number,
    deliveryLat: number,
    deliveryLng: number,
  ) {
    let location: { lat: number; lng: number; updated_at?: string } | null =
      null;
    let eta = null;

    if (order.assignment?.rider_id) {
      const riderId = order.assignment.rider_id;
      const redis = this.redis.getClient();
      const [hasHeartbeat, meta] = await Promise.all([
        redis.exists(riderHeartbeatKey(riderId)),
        redis.hgetall(riderMetaKey(riderId)),
      ]);

      if (hasHeartbeat === 1 && meta.lat && meta.lng) {
        const riderLat = Number(meta.lat);
        const riderLng = Number(meta.lng);
        location = {
          lat: riderLat,
          lng: riderLng,
          updated_at: meta.updated_at,
        };
        eta = calculateDeliveryEta({
          orderStatus: order.status,
          riderLat,
          riderLng,
          restaurantLat,
          restaurantLng,
          deliveryLat,
          deliveryLng,
        });
      }
    }

    return {
      type: 'snapshot',
      order_id: order.id,
      status: order.status,
      rider_id: order.assignment?.rider_id ?? null,
      location,
      eta,
      timestamp: new Date().toISOString(),
    };
  }

  private async subscribeChannel(channel: string): Promise<void> {
    const count = this.channelRefCounts.get(channel) ?? 0;
    this.channelRefCounts.set(channel, count + 1);
    if (count === 0) {
      await this.redis.getSubscriber().subscribe(channel);
    }
  }

  private async unsubscribeChannel(channel: string): Promise<void> {
    const count = this.channelRefCounts.get(channel) ?? 0;
    if (count <= 1) {
      this.channelRefCounts.delete(channel);
      await this.redis.getSubscriber().unsubscribe(channel);
    } else {
      this.channelRefCounts.set(channel, count - 1);
    }
  }
}
