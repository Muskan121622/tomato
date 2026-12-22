import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  AuthUser,
  CurrentUser,
} from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { AskSupportDto } from './dto/support.dto';
import { SupportService } from './support.service';

@ApiTags('AI Support')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('api/support')
export class SupportController {
  constructor(private readonly supportService: SupportService) {}

  @Post('ask')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Roles('customer', 'restaurant', 'rider', 'admin')
  @ApiOperation({
    summary:
      'Answer order status and delay questions strictly from grounded tool calls',
  })
  ask(@CurrentUser() user: AuthUser, @Body() dto: AskSupportDto) {
    return this.supportService.ask(user, dto);
  }
}
