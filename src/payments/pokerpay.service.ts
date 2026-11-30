import { BadRequestException, ConflictException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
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
    // ── VIP (producttype 1) : ABONNEMENT mensuel récurrent → on réutilise le flux VIP existant.
    // metadata { playerid, plan:'mois' } SANS kind=pokerweb → l'événement n'est PAS capté par owns()
    // ci-dessous : il tombe dans le switch VIP de VipWebService.webhook, qui crédite à chaque
    // invoice.paid (grant('mois') = +1 mois VIP + 30 Cam's) et gère renouvellements/résiliation.
    if (o.productType === 1) {
      if (await this.alreadyVip(playerId)) throw new ConflictException('Vous êtes déjà VIP.');
      const meta = { playerid: String(playerId), plan: 'mois' };
      const sub = await createCheckout(this.key, {
        mode: 'subscription',
        locale: 'fr',
        client_reference_id: String(playerId),
        line_items: [{ quantity: 1, price_data: {
          currency: (o.currency || 'eur').toLowerCase(), unit_amount: o.priceCents,
          recurring: { interval: 'month' },
          product_data: { name: 'Campok VIP · abonnement mensuel' },
        } }],
        metadata: meta,
        subscription_data: { metadata: meta },
        success_url: `${this.webUrl}/?pay=ok`,
        cancel_url: `${this.webUrl}/?pay=cancel`,
      }, checkoutBranding(this.webUrl, 'Campok'), this.logger);
      if (typeof sub.url !== 'string') throw new ServiceUnavailableException(PAY_OFF);
      return { url: sub.url as string };
    }

    // ── Pack (producttype 0) : achat UNIQUE. metadata kind=pokerweb → crédité par handle() ci-dessous.
    const meta = { kind: 'pokerweb', playerid: String(playerId), offerid: String(offerId) };
    const name = `Campok ${o.pAmount} ₱${o.camAmount > 0 ? ` +${o.camAmount} Cam's` : ''}`;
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

  /** VIP actif (endvipts futur) OU abonnement Stripe actif → on refuse un nouvel abonnement (double débit). */
  private async alreadyVip(playerId: number): Promise<boolean> {
    const [v] = await this.ds.query<any[]>('SELECT 1 AS x FROM player WHERE playerid = ? AND endvipts > NOW() LIMIT 1', [playerId]);
    if (v) return true;
    const [s] = await this.ds.query<any[]>(
      "SELECT 1 AS x FROM playersubscription WHERE playerid = ? AND platform = 'stripe' AND status = 'active' LIMIT 1", [playerId]);
    return !!s;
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

    // Seuls les PACKS portent kind=pokerweb (le VIP passe par le flux abonnement de vip-web). Par sécurité,
    // si une offre non-pack arrivait ici, on ne crédite rien (évite un crédit incohérent).
    if (off.productType !== 0) { this.logger.warn(`pokerweb : offre non-pack ${offerId} ignorée (${orderId})`); return; }
    await this.ds.query('UPDATE playeraccount SET amount = amount + ?, cams = cams + ? WHERE playerid = ?',
      [off.pAmount, off.camAmount, pid]);
    this.logger.log(`Pack web player=${pid} +${off.pAmount} P +${off.camAmount} Cam's (${off.productId}, ${orderId})`);
  }
}
