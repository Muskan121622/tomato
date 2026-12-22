import { ConfigService } from '@nestjs/config';
import { DatabaseService } from '../database/database.service';
import { OrdersService } from '../orders/orders.service';
import { RedisService } from '../redis/redis.service';
import { SupportService } from './support.service';

describe('SupportService.classifyDelay', () => {
  function createService(events: Array<{ event_type: string; created_at: Date }>) {
    const config = { get: () => undefined } as unknown as ConfigService;
    const db = {
      query: jest.fn().mockResolvedValue({ rows: events, rowCount: events.length }),
    } as unknown as DatabaseService;
    const redis = {} as RedisService;
    const orders = {} as OrdersService;

    return new SupportService(config, db, redis, orders);
  }

  it('classifies LOCATION_DATA_STALE when rider is assigned but heartbeat expired', async () => {
    const service = createService([]);
    const res = await service.classifyDelay('ord-1', 'READY', true, false);
    expect(res.category).toBe('LOCATION_DATA_STALE');
  });

  it('classifies RIDER_ASSIGNMENT_DELAY when offers expired and no rider assigned', async () => {
    const service = createService([
      { event_type: 'ORDER_READY', created_at: new Date(Date.now() - 30_000) },
      { event_type: 'DISPATCH_OFFER_EXPIRED', created_at: new Date(Date.now() - 10_000) },
    ]);
    const res = await service.classifyDelay('ord-1', 'READY', false, false);
    expect(res.category).toBe('RIDER_ASSIGNMENT_DELAY');
  });

  it('classifies RESTAURANT_PREPARATION_DELAY when ACCEPTED exceeds 20 minutes', async () => {
    const service = createService([
      { event_type: 'ORDER_ACCEPTED', created_at: new Date(Date.now() - 25 * 60_000) },
    ]);
    const res = await service.classifyDelay('ord-1', 'ACCEPTED', false, false);
    expect(res.category).toBe('RESTAURANT_PREPARATION_DELAY');
  });
});
