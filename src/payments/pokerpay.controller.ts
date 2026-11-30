import { BadRequestException, Body, Controller, Get, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/auth.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthUser } from '../auth/auth.types';
import { PokerPayService } from './pokerpay.service';
import { CheckoutDto, VipCheckoutDto } from './dto/checkout.dto';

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

  @ApiOperation({ summary: 'Formules VIP proposées sur le web (pass 1/3/6 mois + abonnement) avec réductions' })
  @Get('vip-plans')
  vipPlans() {
    return this.svc.vipPlans();
  }

  @ApiOperation({ summary: 'Crée une session Stripe Checkout (web) pour une formule VIP → { url }' })
  @ApiResponse({ status: 201, schema: { properties: { url: { type: 'string' } } } })
  @Post('vip-checkout')
  vipCheckout(@CurrentUser() user: AuthUser | undefined, @Body() dto: VipCheckoutDto) {
    if (!user?.playerId) throw new BadRequestException('Joueur non authentifié.');
    return this.svc.vipCheckout(user.playerId, dto.plan);
  }
}
