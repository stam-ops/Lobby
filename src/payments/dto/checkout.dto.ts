import { ApiProperty } from '@nestjs/swagger';
import { IsInt, IsIn, IsPositive } from 'class-validator';
import { VIP_PLAN_KEYS, type VipPlan } from '../../chance/vip-plans';

export class CheckoutDto {
  @ApiProperty({ example: 3, description: "offerId d'une offre active (table offer)" })
  @IsInt()
  @IsPositive()
  offerId: number;
}

export class VipCheckoutDto {
  @ApiProperty({ example: '3m', enum: VIP_PLAN_KEYS, description: 'Formule VIP : 1m / 3m / 6m (pass) ou mois (abonnement)' })
  @IsIn(VIP_PLAN_KEYS)
  plan: VipPlan;
}
