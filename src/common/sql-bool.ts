/**
 * Coercition fiable d'un drapeau booléen SQL renvoyé par mysql2.
 *
 * Une expression booléenne MySQL comme `(x IS NOT NULL)` peut revenir, selon le driver/type, en number
 * (0/1), en CHAÎNE ("0"/"1") ou en Buffer. Côté client, `if (flag)` sur la chaîne "0" est TRUTHY → bug
 * vécu : toute invitation d'échecs partait en RESUME (et les duels frais s'affichaient « ajournés »)
 * parce que `adjourned` valait "0" (truthy) au lieu de 0/false. On normalise ici en vrai booléen.
 */
export function sqlBool(v: unknown): boolean {
  if (v == null) return false;
  if (typeof v === 'number') return v > 0;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.length > 0 && v !== '0';
  if (Buffer.isBuffer(v)) return v.some((b) => b !== 0);
  // Buffer sérialisé en JSON ({ type: 'Buffer', data: [...] }).
  if (typeof v === 'object') {
    const data = (v as { data?: unknown }).data;
    if (Array.isArray(data)) return data.some((b) => Number(b) !== 0);
  }
  return Boolean(v);
}
