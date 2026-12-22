import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsNumber,
  IsOptional,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export class NearCoordsDto {
  @ApiProperty({ example: 22.5726 })
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @ApiProperty({ example: 88.3639 })
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;
}

export class CreateEvalActorsDto {
  @ApiPropertyOptional({ example: 5, default: 1 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(500)
  riders?: number = 0;

  @ApiPropertyOptional({ example: 1, default: 1 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  restaurants?: number = 0;

  @ApiPropertyOptional({ example: 1, default: 1 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(500)
  customers?: number = 0;

  @ApiProperty({ type: NearCoordsDto })
  @ValidateNested()
  @Type(() => NearCoordsDto)
  near!: NearCoordsDto;

  @ApiPropertyOptional({ example: 2, default: 2 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10)
  rider_capacity?: number = 2;
}
