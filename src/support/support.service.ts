import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { DatabaseService } from '../database/database.service';
import { riderHeartbeatKey } from '../eval/eval.service';
import { OrdersService } from '../orders/orders.service';
import { RedisService } from '../redis/redis.service';
import { riderMetaKey } from '../riders/riders.service';
import { calculateDeliveryEta } from '../tracking/eta.util';
import { AskSupportDto } from './dto/support.dto';

export type DelayCategory =
  | 'RESTAURANT_PREPARATION_DELAY'
  | 'RIDER_ASSIGNMENT_DELAY'
  | 'RIDER_PICKUP_DELAY'
  | 'TRAFFIC_DELAY'
  | 'LOCATION_DATA_STALE'
  | 'ON_TRACK'
  | 'UNKNOWN';

export interface ToolTrace {
  tool: string;
  result: unknown;
}

@Injectable()
export class SupportService {
  constructor(
    private readonly configService: ConfigService,
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly ordersService: OrdersService,
  ) {}

  async ask(user: AuthUser, dto: AskSupportDto) {
    const toolCalls: ToolTrace[] = [];

    // Tool 1: getOrderStatus (enforces RBAC ownership via OrdersService)
    const order = await this.ordersService.getOrder(user, dto.order_id);
    const restRes = await this.db.query<{ name: string; lat: number; lng: number }>(
      'SELECT name, lat, lng FROM restaurants WHERE id = $1',
      [order.restaurant_id],
    );
    const restaurant = restRes.rows[0];

    const orderStatusResult = {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      total: order.total,
      restaurant_name: restaurant?.name ?? 'Unknown',
      created_at: order.created_at,
      updated_at: order.updated_at,
    };
    toolCalls.push({ tool: 'getOrderStatus', result: orderStatusResult });

    // Tool 2: getAssignedRider
    const assignedRider = order.assignment
      ? {
          rider_id: order.assignment.rider_id,
          assigned_at: order.assignment.assigned_at,
        }
      : null;
    toolCalls.push({ tool: 'getAssignedRider', result: assignedRider });

    // Tool 3: getLatestRiderLocation
    let riderLocation: {
      available: boolean;
      lat?: number;
      lng?: number;
      updated_at?: string;
      reason?: string;
    } = { available: false, reason: 'NO_RIDER_ASSIGNED' };

    if (assignedRider) {
      const redis = this.redis.getClient();
      const [hasHeartbeat, meta] = await Promise.all([
        redis.exists(riderHeartbeatKey(assignedRider.rider_id)),
        redis.hgetall(riderMetaKey(assignedRider.rider_id)),
      ]);
      if (hasHeartbeat === 1 && meta.lat && meta.lng) {
        riderLocation = {
          available: true,
          lat: Number(meta.lat),
          lng: Number(meta.lng),
          updated_at: meta.updated_at,
        };
      } else {
        riderLocation = {
          available: false,
          reason: 'LOCATION_DATA_STALE',
        };
      }
    }
    toolCalls.push({ tool: 'getLatestRiderLocation', result: riderLocation });

    // Tool 4: calculateETA
    let etaResult: {
      distance_km: number;
      eta_minutes: number;
      eta_iso: string;
    } | null = null;

    if (
      riderLocation.available &&
      riderLocation.lat !== undefined &&
      riderLocation.lng !== undefined &&
      restaurant &&
      !['DELIVERED', 'CANCELLED'].includes(order.status)
    ) {
      etaResult = calculateDeliveryEta({
        orderStatus: order.status,
        riderLat: riderLocation.lat,
        riderLng: riderLocation.lng,
        restaurantLat: restaurant.lat,
        restaurantLng: restaurant.lng,
        deliveryLat: order.delivery_lat ?? restaurant.lat + 0.01,
        deliveryLng: order.delivery_lng ?? restaurant.lng + 0.01,
      });
    }
    toolCalls.push({ tool: 'calculateETA', result: etaResult });

    // Tool 5: classifyOrderDelay (deterministic from order_events)
    const delayClassification = await this.classifyDelay(
      order.id,
      order.status,
      assignedRider !== null,
      riderLocation.available,
    );
    toolCalls.push({
      tool: 'classifyOrderDelay',
      result: delayClassification,
    });

    const groundedAnswer = await this.generateGroundedAnswer(
      dto.question,
      orderStatusResult,
      assignedRider,
      riderLocation,
      etaResult,
      delayClassification,
    );

    return {
      order_id: order.id,
      status: order.status,
      delay_reason: delayClassification.category,
      eta_minutes: etaResult?.eta_minutes ?? null,
      answer: groundedAnswer,
      tool_calls: toolCalls,
    };
  }

  async classifyDelay(
    orderId: string,
    currentStatus: string,
    hasAssignedRider: boolean,
    hasFreshLocation: boolean,
  ): Promise<{ category: DelayCategory; details: string }> {
    if (['DELIVERED', 'CANCELLED'].includes(currentStatus)) {
      return {
        category: 'ON_TRACK',
        details: `Order is already ${currentStatus}.`,
      };
    }

    const eventsRes = await this.db.query<{
      event_type: string;
      created_at: Date;
    }>(
      `SELECT event_type, created_at
       FROM order_events
       WHERE order_id = $1
       ORDER BY created_at ASC`,
      [orderId],
    );

    const timestamps = new Map<string, number>();
    let expiredOffers = 0;
    for (const ev of eventsRes.rows) {
      if (!timestamps.has(ev.event_type)) {
        timestamps.set(ev.event_type, new Date(ev.created_at).getTime());
      }
      if (ev.event_type === 'DISPATCH_OFFER_EXPIRED') {
        expiredOffers++;
      }
    }

    const now = Date.now();
    const placedAt = timestamps.get('ORDER_PLACED');
    const acceptedAt = timestamps.get('ORDER_ACCEPTED');
    const readyAt = timestamps.get('ORDER_READY');
    const assignedAt = timestamps.get('RIDER_ASSIGNED');
    const pickedUpAt = timestamps.get('ORDER_PICKED_UP');

    if (currentStatus === 'PLACED' && placedAt && now - placedAt > 5 * 60_000) {
      return {
        category: 'RESTAURANT_PREPARATION_DELAY',
        details: 'Restaurant has not accepted the order within 5 minutes.',
      };
    }

    if (
      currentStatus === 'ACCEPTED' &&
      acceptedAt &&
      now - acceptedAt > 20 * 60_000
    ) {
      return {
        category: 'RESTAURANT_PREPARATION_DELAY',
        details: 'Restaurant preparation has exceeded 20 minutes.',
      };
    }

    if (currentStatus === 'READY' && !hasAssignedRider) {
      if ((readyAt && now - readyAt > 2 * 60_000) || expiredOffers > 0) {
        return {
          category: 'RIDER_ASSIGNMENT_DELAY',
          details:
            expiredOffers > 0
              ? `Waiting for rider acceptance (${expiredOffers} prior offer(s) expired).`
              : 'Waiting to match an available nearby rider.',
        };
      }
    }

    if (hasAssignedRider && !hasFreshLocation) {
      return {
        category: 'LOCATION_DATA_STALE',
        details: 'Assigned rider has not reported a fresh location within 60 seconds.',
      };
    }

    if (
      currentStatus === 'READY' &&
      hasAssignedRider &&
      assignedAt &&
      now - assignedAt > 10 * 60_000
    ) {
      return {
        category: 'RIDER_PICKUP_DELAY',
        details: 'Rider has been assigned for over 10 minutes without pickup.',
      };
    }

    if (
      currentStatus === 'PICKED_UP' &&
      pickedUpAt &&
      now - pickedUpAt > 35 * 60_000
    ) {
      return {
        category: 'TRAFFIC_DELAY',
        details: 'Transit duration since pickup has exceeded 35 minutes.',
      };
    }

    return {
      category: 'ON_TRACK',
      details: 'Order is progressing within normal operational thresholds.',
    };
  }

  private async generateGroundedAnswer(
    question: string,
    orderStatus: Record<string, unknown>,
    assignedRider: { rider_id: string; assigned_at: Date } | null,
    riderLocation: {
      available: boolean;
      lat?: number;
      lng?: number;
      reason?: string;
    },
    eta: { distance_km: number; eta_minutes: number; eta_iso: string } | null,
    delay: { category: DelayCategory; details: string },
  ): Promise<string> {
    const deterministic = this.buildDeterministicAnswer(
      orderStatus,
      assignedRider,
      riderLocation,
      eta,
      delay,
    );

    const apiKey = this.configService.get<string>('GEMINI_API_KEY');
    if (!apiKey) {
      return deterministic;
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3500);

      const prompt = [
        'You are Tomato Live support assistant. Answer ONLY using the verified JSON facts below.',
        'Never invent a status, rider location, or ETA. If location is unavailable, state that live location is temporarily unavailable.',
        `User question: ${question}`,
        `Verified facts: ${JSON.stringify({
          orderStatus,
          assignedRider,
          riderLocation,
          eta,
          delay,
        })}`,
      ].join('\n');

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
          }),
          signal: controller.signal,
        },
      );
      clearTimeout(timeout);

      if (!res.ok) return deterministic;
      const json = (await res.json()) as any;
      const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
      return typeof text === 'string' && text.trim().length > 0
        ? text.trim()
        : deterministic;
    } catch {
      return deterministic;
    }
  }

  private buildDeterministicAnswer(
    orderStatus: Record<string, unknown>,
    assignedRider: { rider_id: string } | null,
    riderLocation: { available: boolean; reason?: string },
    eta: { distance_km: number; eta_minutes: number } | null,
    delay: { category: DelayCategory; details: string },
  ): string {
    const status = String(orderStatus.status);
    const parts: string[] = [
      `Your order is currently ${status} (payment: ${orderStatus.payment_status}).`,
    ];

    if (assignedRider) {
      if (riderLocation.available && eta) {
        parts.push(
          `Your rider is approximately ${eta.distance_km} km away with an estimated arrival time of ${eta.eta_minutes} minute(s).`,
        );
      } else {
        parts.push(
          'A rider is assigned, but live rider location is temporarily unavailable.',
        );
      }
    } else if (!['DELIVERED', 'CANCELLED'].includes(status)) {
      parts.push('No rider has been assigned yet.');
    }

    if (delay.category !== 'ON_TRACK') {
      parts.push(`Delay classification: ${delay.category} — ${delay.details}`);
    }

    return parts.join(' ');
  }
}
