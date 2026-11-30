import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { checkoutBranding, createCheckout, PAY_OFF } from '../chance/stripe';

type Obj = Record<string, any>;

interface OfferRow {
  offerId: number; productType: number; productId: string; priceCents: number; currency: string;
  pAmount: number; camAmount: number; vipDays: number;
}

/**
 * Paiement WEB du client poker (packs ₱+Cam's et VIP), via Stripe Checkout HOSTED — authentifié par le
 * joueur Campok (≠ vip-web qui passe par un compte Chance-o-mètre relié).
 *
 * Flux : POST /payments/checkout { offerId } → createCheckout → { url } (redirection navigateur) →
 * webhook Stripe (dispatché depuis VipWebService.webhook via owns()/handle()) → crédit.
 *
 * Idempotence : ledger `paymentpoker` (orderid UNIQUE = id Stripe). Un événement rejoué n'affectedRows 0 →
 * pas de double crédit. Packs = achat unique (mode 'payment'). VIP vendu ici en PASS one-time (vipDays) :
 * pas d'auto-renouvellement (les abonnements récurrents = vip-web, à généraliser plus tard).
 */
@Injectable()
export class PokerPayService {
  private readonly logger = new Logger(PokerPayService.name);
  private readonly key: string;
  private readonly webUrl: string;

  constructor(private readonly ds: DataSource, config: ConfigService) {
    this.key = config.get<string>('STRIPE_SECRET_KEY', '');
    // URL de l'app web poker (retour après paiement). À renseigner au déploiement (CAMPOK_WEB_URL).
    this.webUrl = config.get<string>('CAMPOK_WEB_URL', 'http://localhost:5173').replace(/\/+$/, '');
  }

  private async offer(offerId: number): Promise<OfferRow | null> {
    const [r] = await this.ds.query<any[]>(
      `SELECT offerid AS offerId, producttype AS productType, productid AS productId, pricecents AS priceCents,
              currency AS currency, pamount AS pAmount, camamount AS camAmount, vipdays AS vipDays
       FROM offer WHERE offerid = ? AND active = 1 AND productid <> '' AND pricecents > 0 LIMIT 1`, [offerId]);
    if (!r) return null;
    return { offerId: Number(r.offerId), productType: Number(r.productType), productId: r.productId ?? '',
      priceCents: Number(r.priceCents), currency: String(r.currency || 'EUR'),
      pAmount: Number(r.pAmount) || 0, camAmount: Number(r.camAmount) || 0, vipDays: Number(r.vipDays) || 0 };
  }

  /** Crée la session Stripe Checkout pour l'offre choisie → { url }. */
  async checkout(playerId: number, offerId: number): Promise<{ url: string }> {
    if (!this.key) throw new ServiceUnavailableException(PAY_OFF);
    if (!playerId) throw new BadRequestException('Joueur inconnu.');
    const o = await this.offer(offerId);
    if (!o) throw new BadRequestException('Offre introuvable.');
    // Offre « premier achat uniquement » déjà payée → refus (comme le filtrage de /offers).
    const once = await this.ds.query<any[]>(
      `SELECT 1 FROM offer WHERE offerid = ? AND COALESCE(firstpurchaseonly,0) = 1 LIMIT 1`, [offerId]);
    if (once.length) {
      const already = await this.ds.query<any[]>(
        `SELECT 1 FROM paymentpoker WHERE playerid = ? AND productid = ? AND validated = 1 LIMIT 1`, [playerId, o.productId]);
      if (already.length) throw new BadRequestException('Offre déjà achetée.');
    }
    const meta = { kind: 'pokerweb', playerid: String(playerId), offerid: String(offerId) };
    const name = o.productType === 1
      ? `Campok VIP ${o.vipDays} j${o.camAmount > 0 ? ` +${o.camAmount} Cam's` : ''}`
      : `Campok ${o.pAmount} ₱${o.camAmount > 0 ? ` +${o.camAmount} Cam's` : ''}`;
    const s = await createCheckout(this.key, {
      mode: 'payment',
      locale: 'fr',
      client_reference_id: String(playerId),
      line_items: [{ quantity: 1, price_data: {
        currency: (o.currency || 'eur').toLowerCase(), unit_amount: o.priceCents,
        product_data: { name },
      } }],
      metadata: meta,
      payment_intent_data: { metadata: meta },
      invoice_creation: { enabled: true },
      success_url: `${this.webUrl}/?pay=ok`,
      cancel_url: `${this.webUrl}/?pay=cancel`,
    }, checkoutBranding(this.webUrl, 'Campok'), this.logger);
    if (typeof s.url !== 'string') throw new ServiceUnavailableException(PAY_OFF);
    return { url: s.url as string };
  }

  /** true si l'événement Stripe est un paiement poker web (dispatché depuis VipWebService.webhook). */
  owns(ev: Obj): boolean {
    const m = ev?.data?.object?.metadata;
    return !!m && m.kind === 'pokerweb';
  }

  /** Crédite le paiement (pack ou VIP one-time), une seule fois (orderid UNIQUE). */
  async handle(ev: Obj): Promise<void> {
    const o: Obj = ev?.data?.object ?? {};
    if (ev.type !== 'checkout.session.completed' && ev.type !== 'checkout.session.async_payment_succeeded') return;
    if (o.payment_status !== 'paid') return;
    const pid = Number(o.metadata?.playerid), offerId = Number(o.metadata?.offerid);
    if (!pid || !offerId) { this.logger.warn(`pokerweb ${ev.type} sans joueur/offre (${o.id})`); return; }
    const off = await this.offer(offerId);
    if (!off) { this.logger.warn(`pokerweb : offre ${offerId} introuvable (${o.id})`); return; }
    const orderId = `stripe:${o.id}`;

    // Ledger idempotent : un événement rejoué (même orderid) n'affectedRows 0 → on NE crédite PAS 2 fois.
    const res: { affectedRows?: number } = await this.ds.query(
      `INSERT INTO paymentpoker (playerid, platform, productid, producttype, orderid, subkey, validated)
       VALUES (?, 'stripe', ?, ?, ?, '', 1) ON DUPLICATE KEY UPDATE paymentpokerid = paymentpokerid`,
      [pid, off.productId, off.productType, orderId]);
    if (!(Number(res?.affectedRows ?? 0) > 0)) return;

    if (off.productType === 1) {
      // VIP (pass one-time) : prolonge endvipts de vipDays + Cam's offerts.
      await this.ds.query(
        `UPDATE player SET accounttype = 1, endvipts = GREATEST(COALESCE(endvipts, NOW()), NOW()) + INTERVAL ? DAY
          WHERE playerid = ?`, [off.vipDays, pid]);
      if (off.camAmount > 0) await this.ds.query('UPDATE playeraccount SET cams = cams + ? WHERE playerid = ?', [off.camAmount, pid]);
      this.logger.log(`VIP web player=${pid} +${off.vipDays}j +${off.camAmount} Cam's (${off.productId}, ${orderId})`);
    } else {
      // Pack : crédite les ₱ (amount) + les Cam's.
      await this.ds.query('UPDATE playeraccount SET amount = amount + ?, cams = cams + ? WHERE playerid = ?',
        [off.pAmount, off.camAmount, pid]);
      this.logger.log(`Pack web player=${pid} +${off.pAmount} P +${off.camAmount} Cam's (${off.productId}, ${orderId})`);
    }
  }
}
