import { Module } from '@nestjs/common';
import { OutboxModule } from '../outbox/outbox.module';
import { TrackingModule } from '../tracking/tracking.module';
import { MetricsController } from './metrics.controller';

@Module({
  imports: [OutboxModule, TrackingModule],
  controllers: [MetricsController],
})
export class MetricsModule {}
