import { Module } from '@nestjs/common';
import { OrdersModule } from '../orders/orders.module';
import { SupportController } from './support.controller';
import { SupportService } from './support.service';

@Module({
  imports: [OrdersModule],
  controllers: [SupportController],
  providers: [SupportService],
})
export class SupportModule {}
