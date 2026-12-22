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
      query: jest.fn().mockResolvedValueOnce({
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
        // SELECT riders FOR UPDATE
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'rider-1', active_orders: 0, capacity: 2, is_online: true }],
        })
        // UPDATE dispatch_offers WHERE expires_at > NOW() -> 0 rows
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        // SELECT dispatch_offers fallback check
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              status: 'PENDING',
              expires_at: new Date(Date.now() - 5000),
              rider_id: 'rider-1',
            },
          ],
        }),
    };

    const service = createService({
      withTransaction: (async (fn: any) => fn(mockClient)) as any,
    });

    await expect(
      service.acceptOffer(riderUser, 'rider-1', 'offer-1'),
    ).rejects.toThrow(ConflictException);
  });
});
