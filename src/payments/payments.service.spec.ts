import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'crypto';
import { DatabaseService } from '../database/database.service';
import { PaymentsService } from './payments.service';

describe('PaymentsService.verifySignature', () => {
  const secret = 'whsec_aiopen_r2_test';
  let service: PaymentsService;

  beforeEach(() => {
    const config = {
      get: (key: string) => {
        if (key === 'PAYMENT_WEBHOOK_SECRET') return secret;
        if (key === 'PAYMENT_WEBHOOK_TOLERANCE_SECONDS') return '300';
        return undefined;
      },
    } as unknown as ConfigService;

    service = new PaymentsService(config, {} as DatabaseService);
  });

  function sign(rawBody: string, timestamp: number, customSecret = secret) {
    const sig = createHmac('sha256', customSecret)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');
    return `t=${timestamp},v1=${sig}`;
  }

  it('accepts a valid HMAC signature within tolerance window', () => {
    const body = JSON.stringify({
      id: 'evt_1',
      type: 'payment.succeeded',
      data: { order_id: 'ord_1', amount: 500 },
    });
    const now = Math.floor(Date.now() / 1000);
    const header = sign(body, now);

    expect(() =>
      service.verifySignature(header, Buffer.from(body, 'utf8')),
    ).not.toThrow();
  });

  it('rejects a forged signature', () => {
    const body = JSON.stringify({ id: 'evt_1' });
    const now = Math.floor(Date.now() / 1000);
    const header = sign(body, now, 'wrong_secret');

    expect(() =>
      service.verifySignature(header, Buffer.from(body, 'utf8')),
    ).toThrow(UnauthorizedException);
  });

  it('rejects an expired timestamp (replay protection)', () => {
    const body = JSON.stringify({ id: 'evt_1' });
    const oldTimestamp = Math.floor(Date.now() / 1000) - 600;
    const header = sign(body, oldTimestamp);

    expect(() =>
      service.verifySignature(header, Buffer.from(body, 'utf8')),
    ).toThrow(UnauthorizedException);
  });

  it('rejects missing signature header', () => {
    expect(() =>
      service.verifySignature(undefined, Buffer.from('{}', 'utf8')),
    ).toThrow(UnauthorizedException);
  });
});
