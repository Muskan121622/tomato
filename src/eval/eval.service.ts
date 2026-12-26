import { ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { createHmac, randomUUID } from 'crypto';
import { AuthService } from '../auth/auth.service';
import { DatabaseService } from '../database/database.service';
import { RedisService } from '../redis/redis.service';
import { CreateEvalActorsDto } from './dto/eval-actors.dto';

export const RIDER_GEO_KEY = 'riders:geo';
export const riderHeartbeatKey = (riderId: string) =>
  `rider:heartbeat:${riderId}`;

@Injectable()
export class EvalService {
  constructor(
    private readonly configService: ConfigService,
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly authService: AuthService,
  ) {}

  async createActors(dto: CreateEvalActorsDto) {
    const enabled =
      this.configService.get<string>('ENABLE_EVAL_ENDPOINTS') === 'true';
    if (!enabled) {
      throw new ForbiddenException({
        code: 'EVAL_DISABLED',
        message: 'Evaluation endpoints are disabled in this environment',
      });
    }

    const riderCount = dto.riders ?? 0;
    const restaurantCount = dto.restaurants ?? 0;
    const customerCount = dto.customers ?? 0;
    const capacity = dto.rider_capacity ?? 2;
    const offlineTtl = Number(
      this.configService.get<string>('RIDER_OFFLINE_TTL_SECONDS') || '60',
    );

    const passwordHash = await bcrypt.hash('eval_actor_pass_123', 6);
    const batchId = randomUUID().slice(0, 8);

    const ridersOut: Array<{ id: string; token: string; capacity: number }> = [];
    const restaurantsOut: Array<{ id: string; token: string }> = [];
    const customersOut: Array<{ id: string; token: string }> = [];

    await this.db.withTransaction(async (client) => {
      for (let i = 0; i < riderCount; i++) {
        const userId = randomUUID();
        const riderId = randomUUID();
        const email = `eval.rider.${batchId}.${i}@tomato.test`;
        const lat = dto.near.lat + (Math.random() - 0.5) * 0.004;
        const lng = dto.near.lng + (Math.random() - 0.5) * 0.004;

        await client.query(
          `INSERT INTO users (id, name, email, password_hash, role)
           VALUES ($1, $2, $3, $4, 'rider')`,
          [userId, `Eval Rider ${i + 1}`, email, passwordHash],
        );

        await client.query(
          `INSERT INTO riders (id, user_id, capacity, is_online, last_lat, last_lng, last_seen_at)
           VALUES ($1, $2, $3, true, $4, $5, NOW())`,
          [riderId, userId, capacity, lat, lng],
        );

        const token = this.authService.signToken({
          userId,
          email,
          role: 'rider',
          riderId,
        });

        ridersOut.push({ id: riderId, token, capacity });

        // Seed Redis GEO & heartbeat so immediate dispatch works
        const redisClient = this.redis.getClient();
        await redisClient
          .pipeline()
          .geoadd(RIDER_GEO_KEY, lng, lat, riderId)
          .set(riderHeartbeatKey(riderId), String(Date.now()), 'EX', offlineTtl)
          .exec();
      }

      for (let i = 0; i < restaurantCount; i++) {
        const userId = randomUUID();
        const restaurantId = randomUUID();
        const email = `eval.rest.${batchId}.${i}@tomato.test`;
        const lat = dto.near.lat;
        const lng = dto.near.lng;

        await client.query(
          `INSERT INTO users (id, name, email, password_hash, role)
           VALUES ($1, $2, $3, $4, 'restaurant')`,
          [userId, `Eval Restaurant ${i + 1}`, email, passwordHash],
        );

        await client.query(
          `INSERT INTO restaurants (id, owner_user_id, name, lat, lng)
           VALUES ($1, $2, $3, $4, $5)`,
          [restaurantId, userId, `Eval Kitchen ${i + 1}`, lat, lng],
        );

        await client.query(
          `INSERT INTO menu_items (id, restaurant_id, name, price)
           VALUES ($1, $2, 'Margherita Pizza', 250)`,
          [randomUUID(), restaurantId],
        );

        const token = this.authService.signToken({
          userId,
          email,
          role: 'restaurant',
          restaurantId,
        });

        restaurantsOut.push({ id: restaurantId, token });
      }

      for (let i = 0; i < customerCount; i++) {
        const userId = randomUUID();
        const email = `eval.cust.${batchId}.${i}@tomato.test`;

        await client.query(
          `INSERT INTO users (id, name, email, password_hash, role)
           VALUES ($1, $2, $3, $4, 'customer')`,
          [userId, `Eval Customer ${i + 1}`, email, passwordHash],
        );

        const token = this.authService.signToken({
          userId,
          email,
          role: 'customer',
        });

        customersOut.push({ id: userId, token });
      }
    });

    return {
      riders: ridersOut,
      restaurants: restaurantsOut,
      customers: customersOut,
    };
  }

  signWebhook(payload: Record<string, unknown>) {
    const enabled =
      this.configService.get<string>('ENABLE_EVAL_SIGNING') === 'true';
    if (!enabled) {
      throw new ForbiddenException({
        code: 'EVAL_SIGNING_DISABLED',
        message: 'Evaluation webhook signing helper is disabled in this environment',
      });
    }

    const secret =
      this.configService.get<string>('PAYMENT_WEBHOOK_SECRET') ||
      'whsec_aiopen_r2_test';
    const rawBody = JSON.stringify(payload);
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', secret)
      .update(`${t}.${rawBody}`)
      .digest('hex');

    return {
      signature: `t=${t},v1=${v1}`,
      rawBody,
    };
  }
}
