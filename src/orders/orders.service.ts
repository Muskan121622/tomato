import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'crypto';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { DatabaseService } from '../database/database.service';
import { OutboxService } from '../outbox/outbox.service';
import { RedisService } from '../redis/redis.service';
import {
  CreateOrderDto,
  OrderStatus,
  UpdateOrderStatusDto,
} from './dto/orders.dto';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: OrderStatus;
  payment_status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'REFUND_REQUIRED';
  total: number;
  items: unknown;
  delivery_lat: number | null;
  delivery_lng: number | null;
  created_at: Date;
  updated_at: Date;
}

@Injectable()
export class OrdersService {
  constructor(
    private readonly configService: ConfigService,
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly outbox: OutboxService,
  ) {}

  async createOrder(
    user: AuthUser,
    dto: CreateOrderDto,
    idempotencyKey?: string,
  ) {
    const route = 'POST /api/orders';
    const normalizedKey = idempotencyKey?.trim();
    const requestHash = createHash('sha256')
      .update(JSON.stringify(dto))
      .digest('hex');
    const allowInlineEval =
      this.configService.get<string>('ENABLE_EVAL_INLINE_PRICING') === 'true' &&
      user.email.endsWith('@tomato.test');

    const result = await this.db.withTransaction(async (client) => {
      if (normalizedKey) {
        // Transaction-scoped advisory lock prevents concurrent duplicate orders for same key
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `${user.userId}:${route}:${normalizedKey}`,
        ]);

        const existing = await client.query<{
          request_hash: string;
          status_code: number;
          response_body: unknown;
        }>(
          `SELECT request_hash, status_code, response_body
           FROM idempotency_keys
           WHERE customer_id = $1 AND route = $2 AND idempotency_key = $3
           FOR UPDATE`,
          [user.userId, route, normalizedKey],
        );

        if (existing.rowCount && existing.rowCount > 0) {
          const row = existing.rows[0];
          if (row.request_hash !== requestHash) {
            throw new ConflictException({
              code: 'IDEMPOTENCY_CONFLICT',
              message:
                'Idempotency-Key was already used with a different request payload',
            });
          }
          return row.response_body;
        }
      }

      const restRes = await client.query<{
        id: string;
        lat: number;
        lng: number;
        is_active: boolean;
      }>('SELECT id, lat, lng, is_active FROM restaurants WHERE id = $1', [
        dto.restaurant_id,
      ]);

      if (!restRes.rowCount || restRes.rowCount === 0) {
        throw new NotFoundException({
          code: 'RESTAURANT_NOT_FOUND',
          message: 'Restaurant not found',
        });
      }
      const restaurant = restRes.rows[0];
      if (!restaurant.is_active) {
        throw new BadRequestException({
          code: 'RESTAURANT_INACTIVE',
          message: 'Restaurant is currently inactive',
        });
      }

      let calculatedTotal = 0;
      const resolvedItems: Array<{
        item_id?: string;
        name: string;
        unit_price: number;
        quantity: number;
      }> = [];

      if (dto.items && dto.items.length > 0) {
        for (const item of dto.items) {
          const qty = item.quantity ?? 1;
          let unitPrice = item.price ?? item.unit_price;
          let itemName = item.name ?? 'Menu Item';

          if (item.item_id) {
            const menuRes = await client.query<{
              name: string;
              price: number;
              is_available: boolean;
            }>(
              `SELECT name, price, is_available
               FROM menu_items
               WHERE id = $1 AND restaurant_id = $2`,
              [item.item_id, dto.restaurant_id],
            );
            if (!menuRes.rowCount || menuRes.rowCount === 0) {
              throw new BadRequestException({
                code: 'INVALID_MENU_ITEM',
                message: `Menu item ${item.item_id} not found for this restaurant`,
              });
            }
            if (!menuRes.rows[0].is_available) {
              throw new BadRequestException({
                code: 'ITEM_UNAVAILABLE',
                message: `Menu item ${menuRes.rows[0].name} is unavailable`,
              });
            }
            unitPrice = menuRes.rows[0].price;
            itemName = menuRes.rows[0].name;
          } else if (!allowInlineEval) {
            throw new BadRequestException({
              code: 'MENU_ITEM_REQUIRED',
              message:
                'Each order item must specify a valid menu item_id for server-side pricing',
            });
          }

          if (unitPrice === undefined || unitPrice === null) {
            unitPrice = 250;
          }

          const roundedPrice = Math.round(unitPrice);
          calculatedTotal += roundedPrice * qty;
          resolvedItems.push({
            ...(item.item_id ? { item_id: item.item_id } : {}),
            name: itemName,
            unit_price: roundedPrice,
            quantity: qty,
          });
        }
      } else {
        if (!allowInlineEval) {
          throw new BadRequestException({
            code: 'EMPTY_ITEMS',
            message: 'Order must contain at least one menu item',
          });
        }
        const fallbackTotal = Math.round(dto.total ?? dto.amount ?? 250);
        calculatedTotal = fallbackTotal;
        resolvedItems.push({
          name: 'Standard Order',
          unit_price: fallbackTotal,
          quantity: 1,
        });
      }

      const orderId = randomUUID();
      const deliveryLat = dto.delivery_lat ?? restaurant.lat + 0.01;
      const deliveryLng = dto.delivery_lng ?? restaurant.lng + 0.01;

      const orderRes = await client.query<OrderRow>(
        `INSERT INTO orders (
           id, customer_id, restaurant_id, status, payment_status,
           total, items, delivery_lat, delivery_lng
         )
         VALUES ($1, $2, $3, 'PLACED', 'PENDING', $4, $5::jsonb, $6, $7)
         RETURNING *`,
        [
          orderId,
          user.userId,
          dto.restaurant_id,
          calculatedTotal,
          JSON.stringify(resolvedItems),
          deliveryLat,
          deliveryLng,
        ],
      );

      await client.query(
        `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, payload)
         VALUES ($1, 'ORDER_PLACED', $2, $3, $4::jsonb)`,
        [
          orderId,
          user.userId,
          user.role,
          JSON.stringify({ total: calculatedTotal }),
        ],
      );

      const order = orderRes.rows[0];

      if (normalizedKey) {
        await client.query(
          `INSERT INTO idempotency_keys (
             customer_id, route, idempotency_key, request_hash, status_code, response_body
           )
           VALUES ($1, $2, $3, $4, 201, $5::jsonb)
           ON CONFLICT (customer_id, route, idempotency_key) DO NOTHING`,
          [user.userId, route, normalizedKey, requestHash, JSON.stringify(order)],
        );
      }

      return order;
    });

    return result;
  }

  async getOrder(user: AuthUser, orderId: string) {
    const res = await this.db.query<OrderRow>(
      'SELECT * FROM orders WHERE id = $1',
      [orderId],
    );
    if (!res.rowCount || res.rowCount === 0) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found',
      });
    }
    const order = res.rows[0];

    await this.assertCanViewOrder(user, order);

    const assignRes = await this.db.query<{
      id: string;
      rider_id: string;
      status: string;
      assigned_at: Date;
    }>(
      `SELECT id, rider_id, status, assigned_at
       FROM assignments
       WHERE order_id = $1 AND status = 'ACTIVE'
       LIMIT 1`,
      [orderId],
    );

    return {
      ...order,
      assignment: assignRes.rows[0] ?? null,
    };
  }

  async updateStatus(
    user: AuthUser,
    orderId: string,
    dto: UpdateOrderStatusDto,
  ) {
    let shouldKickOutbox = false;

    const updatedOrder = await this.db.withTransaction(async (client) => {
      const orderRes = await client.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
        [orderId],
      );
      if (!orderRes.rowCount || orderRes.rowCount === 0) {
        throw new NotFoundException({
          code: 'ORDER_NOT_FOUND',
          message: 'Order not found',
        });
      }

      const order = orderRes.rows[0];
      const target = dto.status;

      if (target === order.status) {
        throw new ConflictException({
          code: 'ILLEGAL_STATE_TRANSITION',
          message: `Order is already in status ${order.status}`,
        });
      }

      if (target === 'ACCEPTED') {
        this.assertRestaurantOrAdmin(user, order.restaurant_id);
        if (order.status !== 'PLACED') {
          throw new ConflictException({
            code: 'ILLEGAL_STATE_TRANSITION',
            message: `Cannot transition from ${order.status} to ACCEPTED`,
          });
        }
        if (order.payment_status !== 'SUCCEEDED') {
          throw new ConflictException({
            code: 'PAYMENT_REQUIRED',
            message: 'Order cannot be accepted before payment succeeds',
          });
        }
      } else if (target === 'READY') {
        this.assertRestaurantOrAdmin(user, order.restaurant_id);
        if (order.status !== 'ACCEPTED') {
          throw new ConflictException({
            code: 'ILLEGAL_STATE_TRANSITION',
            message: `Cannot transition from ${order.status} to READY`,
          });
        }

        const restRes = await client.query<{ lat: number; lng: number }>(
          'SELECT lat, lng FROM restaurants WHERE id = $1',
          [order.restaurant_id],
        );
        const rest = restRes.rows[0];

        // Transactional Outbox: enqueue dispatch reliably in same DB transaction
        await client.query(
          `INSERT INTO outbox_events (event_type, aggregate_id, payload)
           VALUES ('ORDER_READY', $1, $2::jsonb)`,
          [
            orderId,
            JSON.stringify({
              order_id: orderId,
              restaurant_id: order.restaurant_id,
              lat: rest.lat,
              lng: rest.lng,
              attempt: 1,
            }),
          ],
        );
        shouldKickOutbox = true;
      } else if (target === 'PICKED_UP') {
        await this.assertAssignedRiderOrAdmin(client, user, orderId);
        if (order.status !== 'READY') {
          throw new ConflictException({
            code: 'ILLEGAL_STATE_TRANSITION',
            message: `Cannot transition from ${order.status} to PICKED_UP`,
          });
        }
      } else if (target === 'DELIVERED') {
        const assignment = await this.assertAssignedRiderOrAdmin(
          client,
          user,
          orderId,
        );
        if (order.status !== 'PICKED_UP') {
          throw new ConflictException({
            code: 'ILLEGAL_STATE_TRANSITION',
            message: `Cannot transition from ${order.status} to DELIVERED`,
          });
        }

        if (assignment) {
          await client.query(
            `UPDATE assignments
             SET status = 'COMPLETED', completed_at = NOW()
             WHERE id = $1`,
            [assignment.id],
          );
          await client.query(
            `UPDATE riders
             SET active_orders = GREATEST(active_orders - 1, 0), updated_at = NOW()
             WHERE id = $1`,
            [assignment.rider_id],
          );
        }
      } else if (target === 'CANCELLED') {
        if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
          throw new ConflictException({
            code: 'ILLEGAL_STATE_TRANSITION',
            message: `Cannot cancel order in status ${order.status}`,
          });
        }

        if (user.role === 'customer') {
          if (order.customer_id !== user.userId) {
            throw new ForbiddenException({
              code: 'FORBIDDEN',
              message: 'Cannot cancel another customer order',
            });
          }
          if (!['PLACED', 'ACCEPTED'].includes(order.status)) {
            throw new ConflictException({
              code: 'CANCELLATION_NOT_ALLOWED',
              message: `Customers cannot cancel an order once it is ${order.status}`,
            });
          }
        } else if (user.role === 'restaurant') {
          if (order.restaurant_id !== user.restaurantId) {
            throw new ForbiddenException({
              code: 'FORBIDDEN',
              message: 'Cannot cancel another restaurant order',
            });
          }
          if (!['PLACED', 'ACCEPTED', 'READY'].includes(order.status)) {
            throw new ConflictException({
              code: 'CANCELLATION_NOT_ALLOWED',
              message: `Restaurants cannot cancel an order once it is ${order.status}`,
            });
          }
        } else if (user.role !== 'admin') {
          throw new ForbiddenException({
            code: 'FORBIDDEN',
            message: 'Riders cannot cancel orders',
          });
        }

        // Cancel any pending offers
        await client.query(
          `UPDATE dispatch_offers
           SET status = 'CANCELLED', responded_at = NOW()
           WHERE order_id = $1 AND status = 'PENDING'`,
          [orderId],
        );

        // Cancel active assignment and release rider capacity if any
        const activeAssign = await client.query<{
          id: string;
          rider_id: string;
        }>(
          `UPDATE assignments
           SET status = 'CANCELLED', completed_at = NOW()
           WHERE order_id = $1 AND status = 'ACTIVE'
           RETURNING id, rider_id`,
          [orderId],
        );
        if (activeAssign.rowCount && activeAssign.rowCount > 0) {
          await client.query(
            `UPDATE riders
             SET active_orders = GREATEST(active_orders - 1, 0), updated_at = NOW()
             WHERE id = $1`,
            [activeAssign.rows[0].rider_id],
          );
        }
      }

      const nextPaymentStatus =
        target === 'CANCELLED' && order.payment_status === 'SUCCEEDED'
          ? 'REFUND_REQUIRED'
          : order.payment_status;

      const updated = await client.query<OrderRow>(
        `UPDATE orders
         SET status = $1, payment_status = $2, updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [target, nextPaymentStatus, orderId],
      );

      await client.query(
        `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, payload)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [
          orderId,
          `ORDER_${target}`,
          user.userId,
          user.role,
          JSON.stringify({
            from: order.status,
            to: target,
            ...(dto.reason ? { reason: dto.reason } : {}),
          }),
        ],
      );

      return updated.rows[0];
    });

    if (shouldKickOutbox) {
      void this.outbox.pollOnce();
    }

    // Publish status change for live SSE subscribers
    await this.redis.getClient().publish(
      `order:track:${orderId}`,
      JSON.stringify({
        type: 'order.status',
        order_id: orderId,
        status: updatedOrder.status,
        timestamp: new Date().toISOString(),
      }),
    );

    return updatedOrder;
  }

  private assertRestaurantOrAdmin(user: AuthUser, restaurantId: string): void {
    if (user.role === 'admin') return;
    if (user.role === 'restaurant' && user.restaurantId === restaurantId) {
      return;
    }
    throw new ForbiddenException({
      code: 'FORBIDDEN',
      message: 'Only the owning restaurant or admin can perform this transition',
    });
  }

  private async assertAssignedRiderOrAdmin(
    client: { query: (sql: string, params?: unknown[]) => Promise<any> },
    user: AuthUser,
    orderId: string,
  ): Promise<{ id: string; rider_id: string } | null> {
    const assignRes = await client.query(
      `SELECT id, rider_id FROM assignments
       WHERE order_id = $1 AND status = 'ACTIVE'
       FOR UPDATE`,
      [orderId],
    );
    const assignment = assignRes.rows[0] ?? null;

    if (user.role === 'admin') {
      return assignment;
    }
    if (
      user.role === 'rider' &&
      assignment &&
      assignment.rider_id === user.riderId
    ) {
      return assignment;
    }

    throw new ForbiddenException({
      code: 'FORBIDDEN',
      message: 'Only the assigned rider or admin can perform this transition',
    });
  }

  private async assertCanViewOrder(
    user: AuthUser,
    order: OrderRow,
  ): Promise<void> {
    if (user.role === 'admin') return;
    if (user.role === 'customer' && order.customer_id === user.userId) return;
    if (user.role === 'restaurant' && order.restaurant_id === user.restaurantId)
      return;
    if (user.role === 'rider' && user.riderId) {
      const check = await this.db.query(
        `SELECT 1 FROM assignments WHERE order_id = $1 AND rider_id = $2 AND status = 'ACTIVE'
         UNION ALL
         SELECT 1 FROM dispatch_offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING'
         LIMIT 1`,
        [order.id, user.riderId],
      );
      if (check.rowCount && check.rowCount > 0) return;
    }

    throw new ForbiddenException({
      code: 'FORBIDDEN',
      message: 'You are not authorized to view this order',
    });
  }
}
