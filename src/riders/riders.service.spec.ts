import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { DatabaseService } from '../database/database.service';
import { RedisService } from '../redis/redis.service';
import { RidersService } from './riders.service';

describe('RidersService', () => {
  const riderUser: AuthUser = {
    userId: 'user-1',
    email: 'r1@test.com',
    role: 'rider',
    riderId: 'rider-1',
  };

  function createService(dbOverrides: Partial<DatabaseService> = {}) {
    const config = {
      get: () => '60',
    } as unknown as ConfigService;

    const db = {
      query: jest.fn(),
      withTransaction: jest.fn(),
      ...dbOverrides,
    } as unknown as DatabaseService;

    const redis = {
      getClient: jest.fn(),
    } as unknown as RedisService;

    const queue = {
      add: jest.fn(),
    } as unknown as Queue;

    return new RidersService(config, db, redis, queue);
  }

  it('rejects location update for another rider', async () => {
    const service = createService();
    await expect(
      service.updateLocation(riderUser, 'other-rider', {
        lat: 22.57,
        lng: 88.36,
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects (0, 0) coordinates', async () => {
    const service = createService();
    await expect(
      service.updateLocation(riderUser, 'rider-1', { lat: 0, lng: 0 }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects offer acceptance when rider is at capacity', async () => {
    const mockClient = {
      query: jest
        .fn()
        // 1. Lock order first (JOIN dispatch_offers + orders)
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              offer_id: 'offer-1',
              offer_status: 'PENDING',
              offer_rider_id: 'rider-1',
              expires_at: new Date(Date.now() + 20_000),
              order_id: 'ord-1',
              order_status: 'READY',
            },
          ],
        })
        // 2. Lock rider second -> at capacity
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'rider-1', active_orders: 2, capacity: 2, is_online: true }],
        }),
    };

    const service = createService({
      withTransaction: (async (fn: any) => fn(mockClient)) as any,
    });

    await expect(
      service.acceptOffer(riderUser, 'rider-1', 'offer-1'),
    ).rejects.toThrow(ConflictException);
  });

  it('rejects late offer acceptance when offer is expired', async () => {
    const mockClient = {
      query: jest
        .fn()
        // 1. Lock order first (JOIN dispatch_offers + orders)
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              offer_id: 'offer-1',
              offer_status: 'PENDING',
              offer_rider_id: 'rider-1',
              expires_at: new Date(Date.now() - 5000),
              order_id: 'ord-1',
              order_status: 'READY',
            },
          ],
        })
        // 2. Lock rider second
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'rider-1', active_orders: 0, capacity: 2, is_online: true }],
        })
        // 3. UPDATE dispatch_offers WHERE expires_at > NOW() -> 0 rows
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }),
    };

    const service = createService({
      withTransaction: (async (fn: any) => fn(mockClient)) as any,
    });

    await expect(
      service.acceptOffer(riderUser, 'rider-1', 'offer-1'),
    ).rejects.toThrow(ConflictException);
  });
});
