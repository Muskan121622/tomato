import { Module } from '@nestjs/common';
import { OutboxModule } from '../outbox/outbox.module';
import { DispatchProcessor } from './dispatch.processor';

@Module({
  imports: [OutboxModule],
  providers: [DispatchProcessor],
})
export class DispatchModule {}
