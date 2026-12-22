import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsUUID, MinLength } from 'class-validator';

export class AskSupportDto {
  @ApiProperty({ example: 'order-uuid' })
  @IsUUID()
  order_id!: string;

  @ApiProperty({ example: 'Where is my order and why is it late?' })
  @IsString()
  @MinLength(2)
  question!: string;
}
