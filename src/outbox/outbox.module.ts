import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { DISPATCH_QUEUE, OutboxService } from './outbox.service';

@Module({
  imports: [
    BullModule.registerQueue({
      name: DISPATCH_QUEUE,
    }),
  ],
  providers: [OutboxService],
  exports: [OutboxService, BullModule],
})
export class OutboxModule {}
