import { ConflictException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { DatabaseService } from '../database/database.service';
import { OutboxService } from '../outbox/outbox.service';
import { RedisService } from '../redis/redis.service';
import { OrdersService } from './orders.service';

describe('OrdersService state machine', () => {
  const restaurantUser: AuthUser = {
    userId: 'rest-user-1',
    email: 'rest@test.com',
    role: 'restaurant',
    restaurantId: 'rest-1',
  };

  function createService(mockOrder: Record<string, unknown>) {
    const mockClient = {
      query: jest.fn().mockResolvedValueOnce({
        rowCount: 1,
        rows: [mockOrder],
      }),
    };

    const db = {
      withTransaction: (async (fn: any) => fn(mockClient)) as any,
    } as unknown as DatabaseService;

    const redis = {
      getClient: () => ({ publish: jest.fn() }),
    } as unknown as RedisService;

    const config = { get: () => 'true' } as unknown as ConfigService;
    const outbox = { pollOnce: jest.fn() } as unknown as OutboxService;
    return new OrdersService(config, db, redis, outbox);
  }

  it('blocks restaurant from accepting an unpaid order', async () => {
    const service = createService({
      id: 'ord-1',
      restaurant_id: 'rest-1',
      status: 'PLACED',
      payment_status: 'PENDING',
    });

    await expect(
      service.updateStatus(restaurantUser, 'ord-1', { status: 'ACCEPTED' }),
    ).rejects.toThrow(ConflictException);
  });

  it('blocks illegal transition DELIVERED -> READY', async () => {
    const service = createService({
      id: 'ord-1',
      restaurant_id: 'rest-1',
      status: 'DELIVERED',
      payment_status: 'SUCCEEDED',
    });

    await expect(
      service.updateStatus(restaurantUser, 'ord-1', { status: 'READY' }),
    ).rejects.toThrow(ConflictException);
  });

  it('blocks another restaurant from updating order status', async () => {
    const service = createService({
      id: 'ord-1',
      restaurant_id: 'other-rest',
      status: 'PLACED',
      payment_status: 'SUCCEEDED',
    });

    await expect(
      service.updateStatus(restaurantUser, 'ord-1', { status: 'ACCEPTED' }),
    ).rejects.toThrow(ForbiddenException);
  });
});
