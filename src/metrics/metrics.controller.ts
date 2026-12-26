import { InjectQueue } from '@nestjs/bullmq';
import { Controller, Get, Header } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Queue } from 'bullmq';
import {
  HTTP_LATENCY_BUCKETS_MS,
  httpMetrics,
} from '../common/interceptors/logging.interceptor';
import { DatabaseService } from '../database/database.service';
import { DISPATCH_QUEUE } from '../outbox/outbox.service';
import { TrackingService } from '../tracking/tracking.service';

@ApiTags('Observability')
@Controller('metrics')
export class MetricsController {
  constructor(
    private readonly db: DatabaseService,
    private readonly tracking: TrackingService,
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
      '# HELP tomato_sse_active_connections Active SSE live tracking subscribers',
      '# TYPE tomato_sse_active_connections gauge',
      `tomato_sse_active_connections ${this.tracking.getActiveConnectionCount()}`,
      '# HELP tomato_db_pool_connections PostgreSQL connection pool state',
      '# TYPE tomato_db_pool_connections gauge',
      `tomato_db_pool_connections{state="total"} ${this.db.getPoolStats().total}`,
      `tomato_db_pool_connections{state="idle"} ${this.db.getPoolStats().idle}`,
      `tomato_db_pool_connections{state="waiting"} ${this.db.getPoolStats().waiting}`,
      '# HELP http_requests_total Total HTTP requests by method and status',
      '# TYPE http_requests_total counter',
    );

    for (const [key, count] of httpMetrics.requestsByStatus.entries()) {
      const [method, status] = key.split('|');
      lines.push(`http_requests_total{method="${method}",status="${status}"} ${count}`);
    }

    lines.push(
      '# HELP http_request_duration_ms HTTP request latency histogram in milliseconds (excluding SSE)',
      '# TYPE http_request_duration_ms histogram',
    );
    for (const le of HTTP_LATENCY_BUCKETS_MS) {
      lines.push(
        `http_request_duration_ms_bucket{le="${le}"} ${httpMetrics.bucketCounts.get(le) ?? 0}`,
      );
    }
    lines.push(
      `http_request_duration_ms_bucket{le="+Inf"} ${httpMetrics.totalRequests}`,
      `http_request_duration_ms_sum ${httpMetrics.totalDurationMs}`,
      `http_request_duration_ms_count ${httpMetrics.totalRequests}`,
      '# HELP tomato_process_uptime_seconds Application uptime in seconds',
      '# TYPE tomato_process_uptime_seconds gauge',
      `tomato_process_uptime_seconds ${Math.floor(process.uptime())}`,
    );

    return lines.join('\n') + '\n';
  }
}
