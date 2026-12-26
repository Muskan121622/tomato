import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Observable, tap } from 'rxjs';

export const httpMetrics = {
  requestsByStatus: new Map<string, number>(),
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

    const recordAndLog = (statusCode: number) => {
      const durationMs = Math.round(performance.now() - start);
      const key = `${req.method}|${statusCode}`;
      httpMetrics.requestsByStatus.set(
        key,
        (httpMetrics.requestsByStatus.get(key) ?? 0) + 1,
      );
      httpMetrics.totalDurationMs += durationMs;
      httpMetrics.totalRequests += 1;

      // Never log Authorization headers, tokens, or webhook signatures
      const entry = {
        level: statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info',
        method: req.method,
        path: req.path,
        status: statusCode,
        duration_ms: durationMs,
        timestamp: new Date().toISOString(),
      };
      console.log(JSON.stringify(entry));
    };

    return next.handle().pipe(
      tap({
        next: () => recordAndLog(res.statusCode),
        error: (err) => recordAndLog(err?.status ?? 500),
      }),
    );
  }
}
