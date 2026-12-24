import { Module } from '@nestjs/common';
import { OutboxModule } from '../outbox/outbox.module';
import { MetricsController } from './metrics.controller';

@Module({
  imports: [OutboxModule],
  controllers: [MetricsController],
})
export class MetricsModule {}
