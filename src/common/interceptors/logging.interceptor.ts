import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Observable } from 'rxjs';

export const HTTP_LATENCY_BUCKETS_MS = [10, 50, 100, 250, 500, 1000, 5000];

export const httpMetrics = {
  requestsByStatus: new Map<string, number>(),
  bucketCounts: new Map<number, number>(
    HTTP_LATENCY_BUCKETS_MS.map((b) => [b, 0]),
  ),
  totalDurationMs: 0,
  totalRequests: 0,
};

@Injectable()
export class StructuredLoggingInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const start = performance.now();

    // Exclude long-lived SSE streams from ordinary HTTP latency histograms
    const isSse = req.path.endsWith('/track');
    if (!isSse) {
      res.once('finish', () => {
        const durationMs = Math.round(performance.now() - start);
        const statusCode = res.statusCode;
        const key = `${req.method}|${statusCode}`;
        httpMetrics.requestsByStatus.set(
          key,
          (httpMetrics.requestsByStatus.get(key) ?? 0) + 1,
        );
        httpMetrics.totalDurationMs += durationMs;
        httpMetrics.totalRequests += 1;
        for (const le of HTTP_LATENCY_BUCKETS_MS) {
          if (durationMs <= le) {
            httpMetrics.bucketCounts.set(
              le,
              (httpMetrics.bucketCounts.get(le) ?? 0) + 1,
            );
          }
        }

        // Never log Authorization headers, tokens, or webhook signatures
        console.log(
          JSON.stringify({
            level:
              statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info',
            method: req.method,
            path: req.path,
            status: statusCode,
            duration_ms: durationMs,
            timestamp: new Date().toISOString(),
          }),
        );
      });
    }

    return next.handle();
  }
}
