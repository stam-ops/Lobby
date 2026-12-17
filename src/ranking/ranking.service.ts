import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { RankEntryDto, PlayerRankRowDto, PlayerRankingDto, DailyResultDto } from './dto/rank-entry.dto';

// Métrique de classement demandée par le client (défaut : somme poker + social).
// 'chess' = note Elo échecs (playeraccount.chesselo), métrique SÉPARÉE : jamais incluse dans 'sum'
// (échelle ~1000 sans rapport avec les gains poker, et elle peut baisser).
export type RankMetric = 'sum' | 'poker' | 'social' | 'chess';
export function parseRankMetric(v?: string): RankMetric {
  return v === 'poker' || v === 'social' || v === 'chess' ? v : 'sum';
}

// Seuil « provisoire » du classement échecs : un joueur n'apparaît au classement GLOBAL (top + rang
// autour du joueur) qu'à partir de ce nombre de parties notées. Le classement entre AMIS l'ignore.
const CHESS_MIN_GAMES = 10;

const PERIOD_FILTER: Record<number, string> = {
  0: '',                                                                                                                             // all time
  1: `AND YEAR({{ts}})=YEAR(now()) AND MONTH({{ts}})=MONTH(now())`,                                                               // current month
  2: `AND MONTH({{ts}})=MONTH(now())-1`,                                                                                           // last month
  3: `AND {{ts}}>(CURDATE() - INTERVAL weekday(now()) DAY)`,                                                                       // current week
  4: `AND {{ts}}>=(CURDATE() - INTERVAL DAYOFWEEK(CURDATE())+6 DAY) AND {{ts}}<(CURDATE() - INTERVAL DAYOFWEEK(CURDATE())-1 DAY)`, // last week
};

function periodFilter(period: number, tsCol: string): string {
  const tpl = PERIOD_FILTER[period] ?? '';
  return tpl.replace(/\{\{ts\}\}/g, tsCol);
}

const DAILY_HOUR_MAP: Record<number, string> = {
  1: '01:00:00', 2: '09:00:00', 3: '11:00:00', 4: '13:00:00', 5: '15:00:00',
  6: '17:00:00', 7: '19:00:00', 8: '21:00:00', 9: '22:00:00', 10: '23:00:00',
};

@Injectable()
export class RankingService {
  constructor(private readonly dataSource: DataSource) {}

  // Source: Challenges.java → getResultsDaily(number)
  async getResultsDaily(number: number): Promise<DailyResultDto[]> {
    const hour = DAILY_HOUR_MAP[number];
    if (!hour) return [];

    const tournaments = await this.dataSource.query<{ tournamentid: number }[]>(`
      SELECT tournamentid FROM tournament
      WHERE starttime = CONCAT(CURDATE() - INTERVAL 1 DAY, ' ', ?)
      LIMIT 1
    `, [hour]);

    if (!tournaments.length) return [];
    const tournamentId = tournaments[0].tournamentid;

    return this.dataSource.query<DailyResultDto[]>(`
      SELECT
        pi.screenname   AS screenName,
        pi.fbuid        AS fbUid,
        wp.amount       AS amount,
        gtp.rank        AS \`rank\`,
        pa.gamescore    AS gameScore,
        pp.label        AS lot
      FROM gametableplayer gtp
      JOIN gametable                gt  ON gt.tournamentid  = ? AND gt.gametableid = gtp.gametableid
      JOIN playerinfos              pi  ON pi.playerid      = gtp.playerid
      JOIN player                   p   ON p.playerid       = gtp.playerid
      JOIN tournamentsubscription   ts  ON ts.playerid      = gtp.playerid
                                       AND ts.tournamentid  = gt.tournamentid
                                       AND ts.subscription  = 0
      JOIN genericsubscription      gs  ON gs.tournamentsubscriptionid = ts.tournamentsubscriptionid
      JOIN wonprize                 wp  ON wp.genericsubscriptionid    = gs.genericsubscriptionid
      JOIN playeraccount            pa  ON pa.playerid      = gtp.playerid
      JOIN prize                    pp  ON pp.prizeid       = wp.prizeid
      WHERE gtp.rank != 0
      ORDER BY gtp.rank ASC
    `, [tournamentId]);
  }

  // Source: Challenges.java → getTopWinTournament(number) + period variants
  getTopWinTournamentWithPeriod(number: number, period: number): Promise<RankEntryDto[]> {
    const pf = periodFilter(period, 'gtp.startts');
    return this.dataSource.query<RankEntryDto[]>(`
      SELECT
        pi.screenname               AS screenName,
        pi.fbuid                    AS fbUid,
        sum(tr.playerscount)        AS score,
        count(*)                    AS nb,
        pa.gamescore                AS gameScore
      FROM playerinfos pi
      JOIN gametableplayer gtp ON gtp.playerid = pi.playerid
                               AND gtp.rank = 1
                               ${pf}
      JOIN gametable gt        ON gt.gametableid = gtp.gametableid
                               AND gt.gametablearchetypeid IS NULL
      JOIN tournament tr       ON tr.tournamentid = gt.tournamentid
      JOIN playeraccount pa    ON pa.playerid = pi.playerid
      GROUP BY pi.fbuid
      ORDER BY score DESC
      LIMIT ?
    `, [number]);
  }

  // Source: Challenges.java → getRankTournament(number) + period variants
  getRankTournamentWithPeriod(number: number, period: number): Promise<RankEntryDto[]> {
    const pf = periodFilter(period, 'ts.subscriptionts');
    return this.dataSource.query<RankEntryDto[]>(`
      SELECT
        pi.screenname       AS screenName,
        pi.fbuid            AS fbUid,
        sum(wp.amount)      AS score,
        count(*)            AS nb,
        pa.gamescore        AS gameScore
      FROM playerinfos pi
      JOIN tournamentsubscription ts ON ts.playerid = pi.playerid
                                     ${pf}
      JOIN genericsubscription    gs ON gs.tournamentsubscriptionid = ts.tournamentsubscriptionid
      JOIN wonprize               wp ON wp.genericsubscriptionid    = gs.genericsubscriptionid
      JOIN playeraccount          pa ON pa.playerid                 = pi.playerid
      GROUP BY pi.fbuid
      ORDER BY score DESC
      LIMIT ?
    `, [number]);
  }

  // Source: Challenges.java → getRankSNG(number) + period variants
  getRankSNGWithPeriod(number: number, period: number): Promise<RankEntryDto[]> {
    const pf = periodFilter(period, 'gtp.startts');
    return this.dataSource.query<RankEntryDto[]>(`
      SELECT
        pi.screenname   AS screenName,
        pi.fbuid        AS fbUid,
        count(*)        AS nb,
        pa.gamescore    AS gameScore,
        sum(wp.amount)  AS score
      FROM playerinfos pi
      JOIN gametableplayer gtp ON gtp.playerid = pi.playerid
                               ${pf}
      JOIN gametable gt        ON gt.gametableid = gtp.gametableid
                               AND gt.gametablearchetypeid IN (2,3,4,5,6,7,17,18)
      JOIN genericsubscription gs  ON gs.gametableplayerid   = gtp.gametableplayerid
      JOIN wonprize            wp  ON wp.genericsubscriptionid = gs.genericsubscriptionid
      JOIN playeraccount       pa  ON pa.playerid             = pi.playerid
      GROUP BY pi.fbuid
      ORDER BY score DESC
      LIMIT ?
    `, [number]);
  }

  // Source: Challenges.java → getRankCash + period variants
  async getRankCashGameWithPeriod(number: number, period: number): Promise<RankEntryDto[]> {
    const pf = periodFilter(period, 'gt.createts');

    const [cashInRows, cashOutRows] = await Promise.all([
      this.dataSource.query<{ fbuid: string; screenName: string; gameScore: number; cashIn: number }[]>(`
        SELECT pi.fbuid, pi.screenname AS screenName, pa.gamescore AS gameScore, SUM(gt.amount) AS cashIn
        FROM gametransaction gt
        JOIN playerinfos  pi ON pi.playerid = gt.playerid
        JOIN playeraccount pa ON pa.playerid = gt.playerid
        WHERE gt.type IN (0, 1)
          ${pf}
        GROUP BY pi.fbuid
      `),
      this.dataSource.query<{ fbuid: string; cashOut: number }[]>(`
        SELECT pi.fbuid, SUM(gt.amount) AS cashOut
        FROM gametransaction gt
        JOIN playerinfos pi ON pi.playerid = gt.playerid
        WHERE gt.type = 2
          ${pf}
        GROUP BY pi.fbuid
      `),
    ]);

    const cashOutMap = new Map(cashOutRows.map(r => [r.fbuid, r.cashOut]));
    const results: RankEntryDto[] = cashInRows
      .map(r => ({
        screenName: r.screenName,
        fbUid: r.fbuid,
        score: (cashOutMap.get(r.fbuid) ?? 0) - r.cashIn,
        nb: 0,
        gameScore: r.gameScore,
      }))
      .filter(r => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, number);

    return results;
  }

  // Source: Challenges.java → getRankAll — merge cashgame + tournament + SNG
  async getRankAllWithPeriod(number: number, period: number): Promise<RankEntryDto[]> {
    const [cash, tournament, sng] = await Promise.all([
      this.getRankCashGameWithPeriod(number, period),
      this.getRankTournamentWithPeriod(number, period),
      this.getRankSNGWithPeriod(number, period),
    ]);

    const byFbUid = new Map<string, RankEntryDto>();
    for (const r of [...cash, ...tournament, ...sng]) {
      const existing = byFbUid.get(r.fbUid);
      if (existing) {
        existing.score += r.score;
        existing.nb += r.nb;
      } else {
        byFbUid.set(r.fbUid, { ...r });
      }
    }

    return [...byFbUid.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, number);
  }

  // Expression SQL de tri du classement selon la métrique demandée. WHITELIST stricte : la valeur
  // vient du client, on ne l'interpole JAMAIS telle quelle — on mappe vers une expression fixe.
  // `alias` permet de viser pa (ligne courante) ou pa2 (sous-requête de rang).
  private metricExpr(metric: RankMetric, alias: 'pa' | 'pa2'): string {
    switch (metric) {
      case 'poker':  return `${alias}.gamescore`;
      case 'social': return `${alias}.socialscore`;
      case 'chess':  return `${alias}.chesselo`;
      case 'sum':
      default:       return `${alias}.gamescore + ${alias}.socialscore`;
    }
  }

  private metricValue(metric: RankMetric, gamescore: number, socialscore: number, chesselo: number): number {
    switch (metric) {
      case 'poker':  return gamescore;
      case 'social': return socialscore;
      case 'chess':  return chesselo;
      case 'sum':
      default:       return gamescore + socialscore;
    }
  }

  // Filtre « provisoire » (parties >= seuil) appliqué au classement GLOBAL échecs uniquement. Vide pour
  // les autres métriques et pour le classement entre amis.
  private metricQualify(metric: RankMetric, alias: 'pa' | 'pa2'): string {
    return metric === 'chess' ? `AND ${alias}.chessgames >= ${CHESS_MIN_GAMES}` : '';
  }

  // Source: PlayerAccount.java → getPlayerGameScoreRow + getRankedPlayersBefore/After
  async getPlayerRanking(playerId: number, nBefore: number, nAfter: number, metric: RankMetric = 'sum'): Promise<PlayerRankingDto> {
    const expr  = this.metricExpr(metric, 'pa');
    const expr2 = this.metricExpr(metric, 'pa2');

    const qualify  = this.metricQualify(metric, 'pa');
    const qualify2 = this.metricQualify(metric, 'pa2');

    const playerRows = await this.dataSource.query<any[]>(`
      SELECT
        pa.gamescore, pa.socialscore, pa.chesselo, pa.chessgames, pi.screenname, pi.fbuid,
        p.accounttype, UNIX_TIMESTAMP(p.endvipts) AS endVipTs, 0 AS subscription,
        ((SELECT COUNT(*) FROM playeraccount pa2
          WHERE ${expr2} > ${expr} ${qualify2}) + 1) AS \`rank\`
      FROM playeraccount pa
      JOIN playerinfos pi ON pi.playerid = pa.playerid
      JOIN player      p  ON p.playerid  = pa.playerid
      WHERE pa.playerid = ?
    `, [playerId]);

    if (!playerRows.length) {
      return { rank: 0, player: null, before: [], after: [] };
    }

    const pr = playerRows[0];
    const totalScore = this.metricValue(metric, pr.gamescore, pr.socialscore, pr.chesselo);

    const mapRow = (r: any): PlayerRankRowDto => ({
      playerId: r.playerid ?? playerId,
      screenName: r.screenname,
      fbUid: r.fbuid,
      gameScore: r.gamescore,
      socialScore: r.socialscore,
      chessScore: r.chesselo,
      chessGames: r.chessgames,
      accountType: r.accounttype,
      endVipTs: r.endVipTs,
      subscription: r.subscription,
    });

    const [before, after] = await Promise.all([
      this.dataSource.query<any[]>(`
        SELECT pi.playerid, pa.gamescore, pa.socialscore, pa.chesselo, pa.chessgames, pi.screenname, pi.fbuid,
               p.accounttype, UNIX_TIMESTAMP(p.endvipts) AS endVipTs, 0 AS subscription
        FROM playeraccount pa
        JOIN playerinfos pi ON pi.playerid = pa.playerid
        JOIN player      p  ON p.playerid  = pa.playerid
        WHERE ${expr} > ? AND pa.playerid != ? ${qualify}
        ORDER BY ${expr} ASC
        LIMIT ?
      `, [totalScore, playerId, nBefore]),
      this.dataSource.query<any[]>(`
        SELECT pi.playerid, pa.gamescore, pa.socialscore, pa.chesselo, pa.chessgames, pi.screenname, pi.fbuid,
               p.accounttype, UNIX_TIMESTAMP(p.endvipts) AS endVipTs, 0 AS subscription
        FROM playeraccount pa
        JOIN playerinfos pi ON pi.playerid = pa.playerid
        JOIN player      p  ON p.playerid  = pa.playerid
        WHERE ${expr} < ? AND pa.playerid != ? ${qualify}
        ORDER BY ${expr} DESC
        LIMIT ?
      `, [totalScore, playerId, nAfter]),
    ]);

    return {
      // COUNT(*)+1 revient en chaîne via le driver MySQL → on force en nombre (le client faisait
      // sinon `"3" + i + 1` = "301"). Le DTO type déjà `rank: number`.
      rank: Number(pr.rank),
      player: mapRow({ ...pr, playerid: playerId }),
      before: before.map(mapRow),
      after: after.map(mapRow),
    };
  }

  // Source: PlayerAccount.java → getRankedPlayersTop(number)
  // metric 'chess' → top par Elo échecs, filtré au seuil provisoire (>= 10 parties).
  getPlayerTop(number: number, metric: RankMetric = 'sum'): Promise<PlayerRankRowDto[]> {
    const expr    = this.metricExpr(metric, 'pa');
    const qualify = this.metricQualify(metric, 'pa');
    return this.dataSource.query<PlayerRankRowDto[]>(`
      SELECT
        pi.playerid                          AS playerId,
        pa.gamescore                         AS gameScore,
        pa.socialscore                       AS socialScore,
        pa.chesselo                          AS chessScore,
        pa.chessgames                        AS chessGames,
        pi.screenname                        AS screenName,
        pi.fbuid                             AS fbUid,
        p.accounttype                        AS accountType,
        UNIX_TIMESTAMP(p.endvipts)           AS endVipTs,
        0                                    AS subscription
      FROM playeraccount pa
      JOIN playerinfos pi ON pi.playerid = pa.playerid
      JOIN player      p  ON p.playerid  = pa.playerid
      WHERE 1=1 ${qualify}
      ORDER BY ${expr} DESC
      LIMIT ?
    `, [number]);
  }

  // Classement parmi les amis : le joueur + ses amis (bidirectionnel, friendrelationstate=0),
  // triés par score total (gamescore+socialscore) décroissant. Le client en déduit le rang
  // (index+1) et surligne sa propre ligne.
  getFriendsRanking(playerId: number, metric: RankMetric = 'sum'): Promise<PlayerRankRowDto[]> {
    const expr = this.metricExpr(metric, 'pa');
    return this.dataSource.query<PlayerRankRowDto[]>(`
      SELECT pi.playerid                AS playerId,
             pi.screenname              AS screenName,
             pi.fbuid                   AS fbUid,
             pa.gamescore               AS gameScore,
             pa.socialscore             AS socialScore,
             pa.chesselo                AS chessScore,
             pa.chessgames              AS chessGames,
             p.accounttype              AS accountType,
             UNIX_TIMESTAMP(p.endvipts) AS endVipTs,
             0                          AS subscription
      FROM playeraccount pa
      JOIN playerinfos pi ON pi.playerid = pa.playerid
      JOIN player      p  ON p.playerid  = pa.playerid
      WHERE pa.playerid = ?
         OR pa.playerid IN (
           SELECT fr.playeridto   FROM friendrelation fr WHERE fr.playeridfrom = ? AND fr.friendrelationstate = 0
           UNION
           SELECT fr.playeridfrom FROM friendrelation fr WHERE fr.playeridto   = ? AND fr.friendrelationstate = 0
         )
      ORDER BY ${expr} DESC
    `, [playerId, playerId, playerId]);
  }
}
