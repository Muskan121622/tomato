import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { PaymentWebhookPayload, PaymentsService } from './payments.service';

@ApiTags('Payments')
@Controller('api/payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  @ApiHeader({
    name: 'X-Signature',
    required: true,
    description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>',
  })
  @ApiOperation({
    summary: 'Handle signed payment provider webhook idempotently',
  })
  handleWebhook(
    @Headers('x-signature') signature: string | undefined,
    @Req() req: RawBodyRequest<Request>,
    @Body() body: PaymentWebhookPayload,
  ) {
    return this.paymentsService.handleWebhook(signature, req.rawBody, body);
  }
}
