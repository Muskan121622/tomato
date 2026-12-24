import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Observable, tap } from 'rxjs';

@Injectable()
export class StructuredLoggingInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const start = performance.now();

    const logRequest = (statusCode: number) => {
      // Never log Authorization headers, tokens, or webhook signatures
      const entry = {
        level: statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info',
        method: req.method,
        path: req.path,
        status: statusCode,
        duration_ms: Math.round(performance.now() - start),
        timestamp: new Date().toISOString(),
      };
      console.log(JSON.stringify(entry));
    };

    return next.handle().pipe(
      tap({
        next: () => logRequest(res.statusCode),
        error: (err) => logRequest(err?.status ?? 500),
      }),
    );
  }
}
