import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { CreateEvalActorsDto } from './dto/eval-actors.dto';
import { EvalService } from './eval.service';

@ApiTags('Eval')
@Controller('api/eval')
export class EvalController {
  constructor(private readonly evalService: EvalService) {}

  @Post('actors')
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Create test riders, restaurants, and customers with JWT tokens (eval flag gated)',
  })
  createActors(@Body() dto: CreateEvalActorsDto) {
    return this.evalService.createActors(dto);
  }
}
