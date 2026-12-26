import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { DatabaseService } from '../database/database.service';

export interface PaymentWebhookPayload {
  id: string;
  type: string;
  data: {
    order_id: string;
    amount: number;
  };
}

@Injectable()
export class PaymentsService {
  constructor(
    private readonly configService: ConfigService,
    private readonly db: DatabaseService,
  ) {}

  verifySignature(signatureHeader: string | undefined, rawBody: Buffer | undefined): void {
    if (!signatureHeader || !rawBody) {
      throw new UnauthorizedException({
        code: 'MISSING_SIGNATURE',
        message: 'Missing X-Signature header or raw request body',
      });
    }

    const parts = signatureHeader.split(',').map((p) => p.trim());
    let timestampStr: string | undefined;
    let sigHex: string | undefined;

    for (const part of parts) {
      if (part.startsWith('t=')) {
        timestampStr = part.slice(2);
      } else if (part.startsWith('v1=')) {
        sigHex = part.slice(3);
      }
    }

    if (!timestampStr || !sigHex || !/^\d+$/.test(timestampStr)) {
      throw new UnauthorizedException({
        code: 'MALFORMED_SIGNATURE',
        message: 'Malformed X-Signature header; expected t=<unix>,v1=<hex>',
      });
    }

    const timestamp = Number(timestampStr);
    const tolerance = Number(
      this.configService.get<string>('PAYMENT_WEBHOOK_TOLERANCE_SECONDS') || '300',
    );
    const nowSeconds = Math.floor(Date.now() / 1000);

    if (Math.abs(nowSeconds - timestamp) > tolerance) {
      throw new UnauthorizedException({
        code: 'SIGNATURE_EXPIRED',
        message: 'Webhook signature timestamp is outside the accepted tolerance window',
      });
    }

    const isProd = this.configService.get<string>('NODE_ENV') === 'production';
    const secret = isProd
      ? this.configService.getOrThrow<string>('PAYMENT_WEBHOOK_SECRET')
      : this.configService.get<string>('PAYMENT_WEBHOOK_SECRET') ||
        'whsec_aiopen_r2_test';

    const signedPayload = `${timestampStr}.${rawBody.toString('utf8')}`;
    const expectedHex = createHmac('sha256', secret)
      .update(signedPayload)
      .digest('hex');

    const sigBuf = Buffer.from(sigHex, 'hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');

    if (
      sigBuf.length !== expectedBuf.length ||
      !timingSafeEqual(sigBuf, expectedBuf)
    ) {
      throw new UnauthorizedException({
        code: 'INVALID_SIGNATURE',
        message: 'Webhook HMAC signature verification failed',
      });
    }
  }

  async handleWebhook(
    signatureHeader: string | undefined,
    rawBody: Buffer | undefined,
    payload: PaymentWebhookPayload,
  ) {
    this.verifySignature(signatureHeader, rawBody);

    if (!payload?.id || !payload?.type || !payload?.data?.order_id) {
      throw new BadRequestException({
        code: 'INVALID_WEBHOOK_PAYLOAD',
        message: 'Webhook payload must include id, type, and data.order_id',
      });
    }

    return this.db.withTransaction(async (client) => {
      // Idempotency check by provider_event_id
      const existingEvent = await client.query<{ id: string; status: string }>(
        'SELECT id, status FROM payments WHERE provider_event_id = $1',
        [payload.id],
      );
      if (existingEvent.rowCount && existingEvent.rowCount > 0) {
        return {
          received: true,
          duplicate: true,
          payment_id: existingEvent.rows[0].id,
          status: existingEvent.rows[0].status,
        };
      }

      const orderRes = await client.query<{
        id: string;
        status: string;
        payment_status: string;
        total: number;
      }>(
        'SELECT id, status, payment_status, total FROM orders WHERE id = $1 FOR UPDATE',
        [payload.data.order_id],
      );

      if (!orderRes.rowCount || orderRes.rowCount === 0) {
        throw new NotFoundException({
          code: 'ORDER_NOT_FOUND',
          message: `Order ${payload.data.order_id} not found`,
        });
      }

      const order = orderRes.rows[0];
      const amount = Math.round(Number(payload.data.amount));
      if (Number.isNaN(amount) || amount !== order.total) {
        throw new BadRequestException({
          code: 'AMOUNT_MISMATCH',
          message: `Payment amount ${payload.data.amount} does not match order total ${order.total}`,
        });
      }

      const paymentId = randomUUID();

      if (payload.type === 'payment.succeeded') {
        if (order.status === 'CANCELLED') {
          await client.query(
            `INSERT INTO payments (id, order_id, amount, status, provider_event_id, raw_payload)
             VALUES ($1, $2, $3, 'REFUND_REQUIRED', $4, $5::jsonb)`,
            [paymentId, order.id, amount, payload.id, JSON.stringify(payload)],
          );
          await client.query(
            `UPDATE orders SET payment_status = 'REFUND_REQUIRED', updated_at = NOW() WHERE id = $1`,
            [order.id],
          );
          return {
            received: true,
            duplicate: false,
            payment_id: paymentId,
            status: 'REFUND_REQUIRED',
          };
        }

        if (order.payment_status === 'SUCCEEDED') {
          return {
            received: true,
            duplicate: true,
            status: 'SUCCEEDED',
          };
        }

        await client.query(
          `INSERT INTO payments (id, order_id, amount, status, provider_event_id, raw_payload)
           VALUES ($1, $2, $3, 'SUCCEEDED', $4, $5::jsonb)`,
          [paymentId, order.id, amount, payload.id, JSON.stringify(payload)],
        );

        await client.query(
          `UPDATE orders SET payment_status = 'SUCCEEDED', updated_at = NOW() WHERE id = $1`,
          [order.id],
        );

        await client.query(
          `INSERT INTO order_events (order_id, event_type, payload)
           VALUES ($1, 'PAYMENT_SUCCEEDED', $2::jsonb)`,
          [
            order.id,
            JSON.stringify({ payment_id: paymentId, amount, event_id: payload.id }),
          ],
        );

        return {
          received: true,
          duplicate: false,
          payment_id: paymentId,
          order_id: order.id,
          status: 'SUCCEEDED',
        };
      }

      // payment.failed or other event
      await client.query(
        `INSERT INTO payments (id, order_id, amount, status, provider_event_id, raw_payload)
         VALUES ($1, $2, $3, 'FAILED', $4, $5::jsonb)`,
        [paymentId, order.id, amount, payload.id, JSON.stringify(payload)],
      );

      if (order.payment_status === 'PENDING') {
        await client.query(
          `UPDATE orders SET payment_status = 'FAILED', updated_at = NOW() WHERE id = $1`,
          [order.id],
        );
      }

      return {
        received: true,
        duplicate: false,
        payment_id: paymentId,
        order_id: order.id,
        status: 'FAILED',
      };
    });
  }
}
