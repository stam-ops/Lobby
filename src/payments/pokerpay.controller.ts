import { BadRequestException, Body, Controller, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/auth.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthUser } from '../auth/auth.types';
import { PokerPayService } from './pokerpay.service';
import { CheckoutDto } from './dto/checkout.dto';

@ApiTags('Payments')
@Auth('player')
@ApiBearerAuth()
@Controller('payments')
export class PokerPayController {
  constructor(private readonly svc: PokerPayService) {}

  @ApiOperation({ summary: 'Crée une session Stripe Checkout (web) pour une offre (pack ou VIP) → { url }' })
  @ApiResponse({ status: 201, schema: { properties: { url: { type: 'string' } } } })
  @Post('checkout')
  checkout(@CurrentUser() user: AuthUser | undefined, @Body() dto: CheckoutDto) {
    if (!user?.playerId) throw new BadRequestException('Joueur non authentifié.');
    return this.svc.checkout(user.playerId, dto.offerId);
  }
}
