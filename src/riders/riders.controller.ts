import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import {
  AuthUser,
  CurrentUser,
} from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { UpdateLocationDto } from './dto/riders.dto';
import { RidersService } from './riders.service';

@ApiTags('Riders')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('api/riders')
export class RidersController {
  constructor(private readonly ridersService: RidersService) {}

  @Post(':id/location')
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  @Roles('rider', 'admin')
  @ApiOperation({ summary: 'Ingest rider GPS coordinates into Redis GEO' })
  updateLocation(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateLocationDto,
  ) {
    return this.ridersService.updateLocation(user, id, dto);
  }

  @Get(':id/offers')
  @SkipThrottle()
  @Roles('rider', 'admin')
  @ApiOperation({ summary: 'Get active non-expired dispatch offers for rider' })
  getOffers(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.ridersService.getOffers(user, id);
  }

  @Post(':id/offers/:offerId/accept')
  @HttpCode(HttpStatus.OK)
  @Roles('rider', 'admin')
  @ApiOperation({
    summary: 'Atomically accept a pending dispatch offer before server-side expiry',
  })
  acceptOffer(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('offerId', ParseUUIDPipe) offerId: string,
  ) {
    return this.ridersService.acceptOffer(user, id, offerId);
  }

  @Post(':id/offers/:offerId/reject')
  @HttpCode(HttpStatus.OK)
  @Roles('rider', 'admin')
  @ApiOperation({ summary: 'Reject a pending dispatch offer and trigger next candidate' })
  rejectOffer(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('offerId', ParseUUIDPipe) offerId: string,
  ) {
    return this.ridersService.rejectOffer(user, id, offerId);
  }
}
