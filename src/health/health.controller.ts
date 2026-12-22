import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { DatabaseService } from '../database/database.service';
import { RedisService } from '../redis/redis.service';

@ApiTags('Health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Liveness and readiness check for Postgres & Redis' })
  async check() {
    const [pgOk, redisOk] = await Promise.all([
      this.db.ping(),
      this.redis.ping(),
    ]);

    if (!pgOk || !redisOk) {
      throw new ServiceUnavailableException({
        code: 'DEPENDENCY_UNAVAILABLE',
        message: 'One or more backing services are unreachable',
        details: { postgres: pgOk, redis: redisOk },
      });
    }

    return {
      status: 'ok',
      postgres: 'up',
      redis: 'up',
      timestamp: new Date().toISOString(),
    };
  }
}
