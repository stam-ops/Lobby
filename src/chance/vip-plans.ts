// Formules VIP partagées (chanceomètre `vip-web` ET paiement web poker `pokerpay`). Extraites ici pour
// éviter une dépendance circulaire (vip-web.service importe PokerPayService, et pokerpay a besoin des
// formules). Source de vérité unique des prix/durées VIP.
//
// Pass one-time (`sub:false`) : crédit ponctuel de `months` mois. Abonnement (`sub:true`) : récurrent mensuel.
// NB : le pass 1 mois (8,99 €) est VOLONTAIREMENT plus cher que l'abonnement (5,99 €/mois) → incite à s'abonner.
export const VIP_PLANS = {
  '1m':   { months: 1, cents: 899,  sub: false, name: 'Campok VIP · 1 mois' },
  '3m':   { months: 3, cents: 1599, sub: false, name: 'Campok VIP · 3 mois' },
  '6m':   { months: 6, cents: 2799, sub: false, name: 'Campok VIP · 6 mois' },
  'mois': { months: 1, cents: 599,  sub: true,  name: 'Campok VIP · abonnement mensuel' },
} as const;
export type VipPlan = keyof typeof VIP_PLANS;
export const VIP_PLAN_KEYS = Object.keys(VIP_PLANS) as VipPlan[];
export const CAMS_PER_MONTH = 30;        // comme le VIP des stores (+30 Cam's/mois)
