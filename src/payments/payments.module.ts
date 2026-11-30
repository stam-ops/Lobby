import { Module } from '@nestjs/common';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { PokerPayController } from './pokerpay.controller';
import { PokerPayService } from './pokerpay.service';

// Paiements : listes admin (backoffice, PaymentsController/Service) + paiement web du client poker via
// Stripe Checkout (PokerPayController/Service). PokerPayService est EXPORTÉ pour que le webhook Stripe
// central (chance/VipWebService) puisse lui dispatcher les événements (owns()/handle()).
@Module({
  controllers: [PaymentsController, PokerPayController],
  providers: [PaymentsService, PokerPayService],
  exports: [PokerPayService],
})
export class PaymentsModule {}
