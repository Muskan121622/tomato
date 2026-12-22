import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export class OrderItemDto {
  @ApiPropertyOptional({ example: 'uuid-of-menu-item' })
  @IsOptional()
  @IsUUID()
  item_id?: string;

  @ApiPropertyOptional({ example: 'Margherita Pizza' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ example: 250 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  price?: number;

  @ApiPropertyOptional({ example: 250 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  unit_price?: number;

  @ApiPropertyOptional({ example: 2, default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  quantity?: number = 1;
}

export class CreateOrderDto {
  @ApiProperty({ example: 'restaurant-uuid' })
  @IsUUID()
  restaurant_id!: string;

  @ApiPropertyOptional({ type: [OrderItemDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderItemDto)
  items?: OrderItemDto[];

  @ApiPropertyOptional({ example: 500 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  total?: number;

  @ApiPropertyOptional({ example: 500 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  amount?: number;

  @ApiPropertyOptional({ example: 22.58 })
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  delivery_lat?: number;

  @ApiPropertyOptional({ example: 88.37 })
  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  delivery_lng?: number;
}

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export class UpdateOrderStatusDto {
  @ApiProperty({
    enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
    example: 'ACCEPTED',
  })
  @IsIn(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'])
  status!: Exclude<OrderStatus, 'PLACED'>;

  @ApiPropertyOptional({ example: 'Customer requested cancellation' })
  @IsOptional()
  @IsString()
  reason?: string;
}
