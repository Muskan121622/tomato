import { InjectQueue } from '@nestjs/bullmq';
import { Controller, Get, Header } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Queue } from 'bullmq';
import { DatabaseService } from '../database/database.service';
import { DISPATCH_QUEUE } from '../outbox/outbox.service';

@ApiTags('Observability')
@Controller('metrics')
export class MetricsController {
  constructor(
    private readonly db: DatabaseService,
    @InjectQueue(DISPATCH_QUEUE) private readonly dispatchQueue: Queue,
  ) {}

  @Get()
  @SkipThrottle()
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  @ApiOperation({ summary: 'Prometheus-compatible operational metrics' })
  async getMetrics(): Promise<string> {
    const [ordersRes, ridersRes, assignRes, offersRes, outboxRes, queueCounts] =
      await Promise.all([
        this.db.query<{ status: string; cnt: string }>(
          'SELECT status, COUNT(*)::text AS cnt FROM orders GROUP BY status',
        ),
        this.db.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM riders WHERE is_online = true',
        ),
        this.db.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM assignments WHERE status = 'ACTIVE'",
        ),
        this.db.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM dispatch_offers WHERE status = 'PENDING' AND expires_at > NOW()",
        ),
        this.db.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM outbox_events WHERE published_at IS NULL',
        ),
        this.dispatchQueue.getJobCounts(
          'waiting',
          'active',
          'delayed',
          'failed',
        ),
      ]);

    const lines: string[] = [
      '# HELP tomato_orders_total Current order count by status',
      '# TYPE tomato_orders_total gauge',
    ];

    for (const row of ordersRes.rows) {
      lines.push(`tomato_orders_total{status="${row.status}"} ${row.cnt}`);
    }

    lines.push(
      '# HELP tomato_riders_online Number of online riders',
      '# TYPE tomato_riders_online gauge',
      `tomato_riders_online ${ridersRes.rows[0]?.cnt ?? 0}`,
      '# HELP tomato_dispatch_active_assignments Active rider assignments',
      '# TYPE tomato_dispatch_active_assignments gauge',
      `tomato_dispatch_active_assignments ${assignRes.rows[0]?.cnt ?? 0}`,
      '# HELP tomato_dispatch_pending_offers Pending non-expired dispatch offers',
      '# TYPE tomato_dispatch_pending_offers gauge',
      `tomato_dispatch_pending_offers ${offersRes.rows[0]?.cnt ?? 0}`,
      '# HELP tomato_outbox_unpublished Unpublished outbox events waiting for BullMQ',
      '# TYPE tomato_outbox_unpublished gauge',
      `tomato_outbox_unpublished ${outboxRes.rows[0]?.cnt ?? 0}`,
      '# HELP tomato_dispatch_queue_jobs BullMQ dispatch queue job counts by state',
      '# TYPE tomato_dispatch_queue_jobs gauge',
      `tomato_dispatch_queue_jobs{state="waiting"} ${queueCounts.waiting ?? 0}`,
      `tomato_dispatch_queue_jobs{state="active"} ${queueCounts.active ?? 0}`,
      `tomato_dispatch_queue_jobs{state="delayed"} ${queueCounts.delayed ?? 0}`,
      `tomato_dispatch_queue_jobs{state="failed"} ${queueCounts.failed ?? 0}`,
      '# HELP tomato_process_uptime_seconds Application uptime in seconds',
      '# TYPE tomato_process_uptime_seconds gauge',
      `tomato_process_uptime_seconds ${Math.floor(process.uptime())}`,
    );

    return lines.join('\n') + '\n';
  }
}
