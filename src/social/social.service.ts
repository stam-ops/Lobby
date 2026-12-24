import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { AuthUser } from '../auth/auth.types';
import { CHANCE_LINK_NOTIF_TYPE, chanceTable } from '../chance/chance-db';
import { NotificationDto } from './dto/notification.dto';
import { PlayerInfoDto, FriendDto, TournamentResultDto, PlayerStatsDto } from './dto/player-info.dto';
import { GameFamiliesDto } from './dto/game-families.dto';
import { GameSettingsDto } from './dto/game-settings.dto';
import { sqlBool } from '../common/sql-bool';

// Types mandatory pour les notifications (toujours remontées si non consommées).
// Inclut les bonus dédiés RÉCLAMABLES (NotificationType) : welcomeBonus(5), dailyBonus(6),
// monthlyBonus(7), specialBonus(8), shareBonus(9), camBonus(18), newFilleul(11), newSponsor(12)
// → filtrés par isconsumed=0 donc disparaissent une fois réclamés (giveBonus les consomme).
// chanceLink(23) : code de liaison au Chance-o-mètre, consommé quand il est utilisé, remplacé ou expiré.
const MANDATORY_NOTIF_TYPES = [1, 5, 6, 7, 8, 9, 11, 12, 18, 19, 20, 21, CHANCE_LINK_NOTIF_TYPE];

@Injectable()
export class SocialService {
  private readonly links: string;

  constructor(private readonly dataSource: DataSource, config: ConfigService) {
    this.links = chanceTable(config, 'chancelink');
  }

  // Source: Social.java → getPlayerNotifications(playerId, nbMaxNotifs)
  // Enrichi (cf. NotifationRow.InvitationNotifInfos legacy) : pour les demandes d'ami, on
  // joint friendrelation → playerinfos pour renvoyer l'AUTRE joueur (fromPlayerId/fromScreenName) :
  //   askFriendReceived → le demandeur ; askFriendAnswerReceived → celui qui a accepté.
  //
  // `caller` : identité de l'appelant (AuthGuard). Le code de liaison au Chance-o-mètre n'est ajouté que
  // si l'appelant EST ce joueur : la route ne vérifie pas que :playerId est celui de la session, et ce code
  // permet de relier son compte Campok (donc de lire ses mains) depuis le Chance-o-mètre.
  async getPlayerNotifications(playerId: number, nbMaxNotifs: number, caller?: AuthUser): Promise<NotificationDto[]> {
    const SELECT = `
      SELECT n.notificationid AS notificationId, n.notificationtype AS notificationType,
             n.isread AS isRead, n.isconsumed AS isConsumed,
             COALESCE(
               CASE WHEN fr.playeridfrom = n.playerid THEN fr.playeridto ELSE fr.playeridfrom END,
               cp.playeridfrom,
               CASE WHEN sp.playeridfrom = n.playerid THEN sp.playeridto ELSE sp.playeridfrom END
             ) AS fromPlayerId,
             COALESCE(pifr.screenname, pcp.screenname, pisp.screenname) AS fromScreenName,
             cp.message        AS campokeMessage,
             cp.invitationtype AS inviteType,
             cp.gametableid    AS gameTableId,
             gtcp.tabletype    AS tableType,
             (adjcp.gametableid IS NOT NULL) AS adjourned,
             n.bonusid         AS bonusType
      FROM notification n
      LEFT JOIN friendrelation fr   ON fr.friendrelationid = n.friendrelationid
      LEFT JOIN campoke        cp   ON cp.campokeid        = n.campokeid
      -- Invitation campoke vers une table : type de jeu (10 = échecs) + présence d'un ajournement
      -- échecs → le client route « Rejoindre » vers ACCEPT (invitation) ou RESUME (reprise) au lieu
      -- d'une simple connexion poker. Null/0 pour les notifs non-campoke.
      LEFT JOIN gametable          gtcp  ON gtcp.gametableid  = cp.gametableid
      LEFT JOIN chessadjournedgame adjcp ON adjcp.gametableid = cp.gametableid
      LEFT JOIN sponsor        sp   ON sp.sponsorid        = n.sponsorid
      LEFT JOIN playerinfos    pifr ON pifr.playerid =
                (CASE WHEN fr.playeridfrom = n.playerid THEN fr.playeridto ELSE fr.playeridfrom END)
      LEFT JOIN playerinfos    pcp  ON pcp.playerid = cp.playeridfrom
      LEFT JOIN playerinfos    pisp ON pisp.playerid =
                (CASE WHEN sp.playeridfrom = n.playerid THEN sp.playeridto ELSE sp.playeridfrom END)
    `;
    const [mandatory, optional] = await Promise.all([
      this.dataSource.query<NotificationDto[]>(`
        ${SELECT}
        WHERE n.playerid = ?
          AND n.notificationtype IN (${MANDATORY_NOTIF_TYPES.join(',')})
          AND n.isconsumed = 0
          AND COALESCE(n.bonusconsumed, 0) = 0
          -- Le daily bonus (type 6) expire le jour meme : on ne remonte que celui du jour.
          AND NOT (n.notificationtype = 6 AND DATE(n.creationts) < CURDATE())
        ORDER BY n.creationts DESC
      `, [playerId]),
      this.dataSource.query<NotificationDto[]>(`
        ${SELECT}
        WHERE n.playerid = ?
          AND n.notificationtype NOT IN (0,${MANDATORY_NOTIF_TYPES.join(',')})
        ORDER BY n.creationts DESC
        LIMIT ?
      `, [playerId, nbMaxNotifs]),
    ]);

    let notifs = [...mandatory, ...optional];
    notifs = await this.withChanceLinkCodes(notifs, caller?.kind === 'player' && Number(caller.playerId) === playerId);

    // Enrichissement des notifs de RÉSULTAT de tournoi (13) / SNG (14) avec rang / gain / label /
    // nb joueurs (cf. legacy Social.getResultTournamentInfos / getResultSNGInfos). `rank` = mot
    // réservé MySQL 8 → backtické. En batch (1 requête par catégorie) sur les ids concernés.
    const resultIds = notifs
      .filter(n => n.notificationType === 13 || n.notificationType === 14)
      .map(n => n.notificationId);
    if (resultIds.length) {
      const ph = resultIds.map(() => '?').join(',');
      const [tourn, sng, chess] = await Promise.all([
        this.dataSource.query<any[]>(`
          SELECT n.notificationid AS notificationId, t.label AS resultLabel,
                 t.playerscount AS resultNbPlayers, w.amount AS resultPrize, gtp.\`rank\` AS resultRank
          FROM notification n
          JOIN genericsubscription    gs  ON gs.genericsubscriptionid     = n.genericsubscriptionid
          JOIN tournamentsubscription ts  ON ts.tournamentsubscriptionid  = gs.tournamentsubscriptionid
          JOIN tournament             t   ON t.tournamentid               = ts.tournamentid
          JOIN wonprize               w   ON w.genericsubscriptionid      = gs.genericsubscriptionid
          JOIN gametable              gt  ON gt.tournamentid              = t.tournamentid
          JOIN gametableplayer        gtp ON gtp.gametableid = gt.gametableid AND gtp.playerid = n.playerid
          WHERE gtp.\`rank\` != 0 AND n.notificationid IN (${ph})
        `, resultIds).catch(() => []),
        this.dataSource.query<any[]>(`
          SELECT n.notificationid AS notificationId, gta.label AS resultLabel,
                 gta.maxplayers AS resultNbPlayers, w.amount AS resultPrize, gtp.\`rank\` AS resultRank
          FROM notification n
          JOIN genericsubscription gs ON gs.genericsubscriptionid = n.genericsubscriptionid
          JOIN gametablearchetypesubscription gtas ON gtas.gametablearchetypesubscriptionid = gs.gametablearchetypesubscriptionid
          JOIN gametablearchetype  gta ON gta.gametablearchetypeid = gtas.gametablearchetypeid
          JOIN gametableplayer     gtp ON gtp.gametableplayerid    = gs.gametableplayerid
          JOIN wonprize            w   ON w.genericsubscriptionid  = gs.genericsubscriptionid
          WHERE n.notificationid IN (${ph})
        `, resultIds).catch(() => []),
        // Résultat d'un JEU table-core (échecs tabletype=10) : chemin différent du SNG poker — un duel
        // PRIVÉ n'a pas de gametablearchetypesubscription (requête SNG ci-dessus), donc resultRank restait
        // NaN → libellé « ?e » générique. On lit le rang directement sur gametableplayer (via la
        // genericsubscription), LEFT JOIN wonprize pour que le PERDANT (sans gain) matche aussi. tableType
        // posé → le client affiche « Gagné »/« Perdu » (rang 1 = vainqueur) au lieu du résultat de tournoi.
        this.dataSource.query<any[]>(`
          SELECT n.notificationid AS notificationId, gtp.\`rank\` AS resultRank,
                 COALESCE(w.amount, 0) AS resultPrize, 2 AS resultNbPlayers, gt.tabletype AS tableType,
                 -- Nom de l'ADVERSAIRE (l'autre joueur assis) → le client affiche « Victoire/Défaite contre X ».
                 (SELECT pi.screenname FROM gametableplayer gtp2
                    JOIN playerinfos pi ON pi.playerid = gtp2.playerid
                   WHERE gtp2.gametableid = gt.gametableid AND gtp2.playerid <> n.playerid
                   LIMIT 1) AS resultLabel
          FROM notification n
          JOIN genericsubscription gs  ON gs.genericsubscriptionid = n.genericsubscriptionid
          JOIN gametableplayer     gtp ON gtp.gametableplayerid    = gs.gametableplayerid
          JOIN gametable           gt  ON gt.gametableid           = gtp.gametableid
          LEFT JOIN wonprize       w   ON w.genericsubscriptionid  = gs.genericsubscriptionid
          WHERE gt.tabletype = 10 AND n.notificationid IN (${ph})
        `, resultIds).catch(() => []),
      ]);
      const byId = new Map<number, any>();
      // chess en dernier → prioritaire pour une table d'échecs (les requêtes tourn/sng ne la matchent pas).
      [...tourn, ...sng, ...chess].forEach(r => byId.set(Number(r.notificationId), r));
      for (const n of notifs) {
        const r = byId.get(n.notificationId);
        if (r) {
          n.resultLabel     = r.resultLabel ?? '';
          n.resultRank      = Number(r.resultRank);
          n.resultPrize     = Number(r.resultPrize);
          n.resultNbPlayers = Number(r.resultNbPlayers);
          if (r.tableType != null) n.tableType = Number(r.tableType);
        }
      }
    }

    // mysql2 peut rendre `(adjcp.gametableid IS NOT NULL)` en chaîne "0"/"1" → "0" est TRUTHY côté client,
    // d'où le bug : « Rejoindre » d'une invitation d'échecs partait en RESUME au lieu d'ACCEPT. On normalise
    // en 0/1 (le type DTO est number).
    for (const n of notifs) {
      if (n.adjourned != null) n.adjourned = sqlBool(n.adjourned) ? 1 : 0;
    }

    return notifs;
  }

  /**
   * Notifications chanceLink (23) : code et expiration ajoutés pour le joueur lui-même (`own`) ; celles dont
   * le code ne vaut plus rien (expiré, utilisé, remplacé) sont consommées et retirées de la liste. Base des
   * comptes absente ou illisible : notifications rendues telles quelles, sans code.
   */
  private async withChanceLinkCodes(notifs: NotificationDto[], own: boolean): Promise<NotificationDto[]> {
    const ids = notifs.filter((n) => Number(n.notificationType) === CHANCE_LINK_NOTIF_TYPE).map((n) => Number(n.notificationId));
    if (!ids.length) return notifs;
    const ph = ids.map(() => '?').join(',');
    // Temps restant calculé par la base (NOW() et expirests dans le même fuseau) : la date rendue à l'app ne
    // dépend pas du fuseau du serveur Node, que mysql2 appliquerait en relisant expirests.
    const rows = await this.dataSource.query<{ id: number; code: string; ttl: number }[]>(`
      SELECT notificationid AS id, code, TIMESTAMPDIFF(SECOND, NOW(), expirests) AS ttl FROM ${this.links}
      WHERE notificationid IN (${ph}) AND usedts IS NULL AND code IS NOT NULL AND expirests > NOW()
    `, ids).catch(() => null);
    if (!rows) return notifs;
    type LinkRow = { id: number; code: string; ttl: number };
    const byId = new Map<number, LinkRow>((rows as LinkRow[]).map((r) => [Number(r.id), r]));
    const dead = ids.filter((id) => !byId.has(id));
    if (dead.length) {
      await this.dataSource.query(
        `UPDATE notification SET isconsumed = 1 WHERE notificationid IN (${dead.map(() => '?').join(',')})`, dead,
      ).catch(() => undefined);
    }
    return notifs.filter((n) => {
      if (Number(n.notificationType) !== CHANCE_LINK_NOTIF_TYPE) return true;
      const r = byId.get(Number(n.notificationId));
      if (!r) return false;
      if (own) {
        n.chanceCode = r.code;
        n.chanceExpiresTs = new Date(Date.now() + Number(r.ttl) * 1000).toISOString();
      }
      return true;
    });
  }

  // Source: Social.java → getPlayerInfos(playerIdFrom, startScreenName, max)
  async getPlayerInfos(playerIdFrom: number, startScreenName: string, max: number): Promise<PlayerInfoDto[]> {
    const players = await this.dataSource.query<any[]>(`
      SELECT pi.playerid, pi.screenname, pi.fbuid, pi.firstname, pi.lastname,
             p.accounttype, pa.gamescore, pa.socialscore
      FROM playerinfos pi
      JOIN player        p  ON p.playerid  = pi.playerid
      JOIN playeraccount pa ON pa.playerid = pi.playerid
      WHERE pi.screenname LIKE ?
      LIMIT ?
    `, [`%${startScreenName}%`, max]);

    if (!players.length) return [];

    // État de relation par joueur (par rapport au chercheur), avec le sens from/to pour
    // distinguer demande envoyée (je suis from) vs reçue (je suis to). Valeurs renvoyées
    // = FriendRelationState client : 0=friend, 1=notFriend, 2=pending(reçue), 3=pendingFromMe(envoyée),
    // 4=blocked, -1=aucune relation.
    const playerIds = players.map(p => p.playerid);
    const relationByPlayer = new Map<number, number>();

    if (playerIdFrom > 0 && playerIds.length > 0) {
      const placeholders = playerIds.map(() => '?').join(',');
      const rows = await this.dataSource.query<
        { playeridfrom: number; playeridto: number; friendrelationstate: number }[]
      >(`
        SELECT playeridfrom, playeridto, friendrelationstate FROM friendrelation
        WHERE (playeridfrom = ? AND playeridto   IN (${placeholders}))
           OR (playeridto   = ? AND playeridfrom IN (${placeholders}))
      `, [playerIdFrom, ...playerIds, playerIdFrom, ...playerIds]);

      for (const r of rows) {
        const otherId = r.playeridfrom === playerIdFrom ? r.playeridto : r.playeridfrom;
        const iAmFrom = r.playeridfrom === playerIdFrom;
        let relationState: number;
        if (r.friendrelationstate === 0)      relationState = 0;        // friend
        else if (r.friendrelationstate === 2) relationState = iAmFrom ? 3 : 2; // envoyée / reçue
        else if (r.friendrelationstate === 4) relationState = 4;        // blocked
        else                                  relationState = -1;       // notFriend → aucune
        relationByPlayer.set(otherId, relationState);
      }
    }

    return players.map(p => {
      const relationState = relationByPlayer.get(p.playerid) ?? -1;
      return {
        playerId: p.playerid,
        screenName: p.screenname,
        fbUid: p.fbuid,
        firstName: p.firstname,
        lastName: p.lastname,
        accountType: p.accounttype,
        gameScore: p.gamescore,
        socialScore: p.socialscore,
        isFriend: relationState === 0,
        relationState,
      };
    });
  }

  // Source: Social.java → getFriends(playerId, max) — bidirectionnel via friendrelation.
  // friendrelationstate = 0 (friend) UNIQUEMENT : on exclut les demandes en attente
  // (state=2 pending) et les relations bloquées (state=4).
  async getFriends(playerId: number, max: number): Promise<FriendDto[]> {
    const rows = await this.dataSource.query<any[]>(`
      (SELECT pi.playerid, pi.screenname, pi.fbuid, pi.firstname, pi.lastname,
              pa.gamescore, pa.socialscore
       FROM friendrelation fr
       JOIN playerinfos  pi ON pi.playerid = fr.playeridto
       JOIN playeraccount pa ON pa.playerid = pi.playerid
       WHERE fr.playeridfrom = ? AND fr.friendrelationstate = 0)
      UNION
      (SELECT pi.playerid, pi.screenname, pi.fbuid, pi.firstname, pi.lastname,
              pa.gamescore, pa.socialscore
       FROM friendrelation fr
       JOIN playerinfos  pi ON pi.playerid = fr.playeridfrom
       JOIN playeraccount pa ON pa.playerid = pi.playerid
       WHERE fr.playeridto = ? AND fr.friendrelationstate = 0)
      LIMIT ?
    `, [playerId, playerId, max]);

    return rows.map(this.mapFriendRow);
  }

  // Joueurs que J'AI bloqués : je suis l'émetteur (playeridfrom), état bloqué (4). On renvoie les
  // infos du joueur bloqué (playeridto). Sert à proposer le déblocage (friendRequestAnswer notFriend).
  async getBlocked(playerId: number, max: number): Promise<FriendDto[]> {
    const rows = await this.dataSource.query<any[]>(`
      SELECT pi.playerid, pi.screenname, pi.fbuid, pi.firstname, pi.lastname,
             pa.gamescore, pa.socialscore
      FROM friendrelation fr
      JOIN playerinfos  pi ON pi.playerid = fr.playeridto
      JOIN playeraccount pa ON pa.playerid = pi.playerid
      WHERE fr.playeridfrom = ? AND fr.friendrelationstate = 4
      LIMIT ?
    `, [playerId, max]);
    return rows.map(this.mapFriendRow);
  }

  // Demandes d'amis REÇUES (à accepter/refuser) : je suis la cible (playeridto),
  // état pending (2). On renvoie les infos du demandeur (playeridfrom).
  async getIncomingFriendRequests(playerId: number): Promise<FriendDto[]> {
    const rows = await this.dataSource.query<any[]>(`
      SELECT pi.playerid, pi.screenname, pi.fbuid, pi.firstname, pi.lastname,
             pa.gamescore, pa.socialscore
      FROM friendrelation fr
      JOIN playerinfos  pi ON pi.playerid = fr.playeridfrom
      JOIN playeraccount pa ON pa.playerid = pi.playerid
      WHERE fr.playeridto = ? AND fr.friendrelationstate = 2
    `, [playerId]);
    return rows.map(this.mapFriendRow);
  }

  // Demandes d'amis ENVOYÉES (en attente de réponse) : je suis l'émetteur
  // (playeridfrom), état pending (2). On renvoie les infos de la cible (playeridto).
  async getOutgoingFriendRequests(playerId: number): Promise<FriendDto[]> {
    const rows = await this.dataSource.query<any[]>(`
      SELECT pi.playerid, pi.screenname, pi.fbuid, pi.firstname, pi.lastname,
             pa.gamescore, pa.socialscore
      FROM friendrelation fr
      JOIN playerinfos  pi ON pi.playerid = fr.playeridto
      JOIN playeraccount pa ON pa.playerid = pi.playerid
      WHERE fr.playeridfrom = ? AND fr.friendrelationstate = 2
    `, [playerId]);
    return rows.map(this.mapFriendRow);
  }

  private mapFriendRow = (r: any): FriendDto => ({
    playerId: r.playerid,
    screenName: r.screenname,
    fbUid: r.fbuid,
    firstName: r.firstname,
    lastName: r.lastname,
    gameScore: r.gamescore,
    socialScore: r.socialscore,
  });

  // Source: Social.java → getSponsoredFriends(playerId, max) — via sponsor table.
  // Colonnes réelles (cf. legacy Bdd) : sponsor.playeridfrom = parrain, playeridto = filleul.
  async getSponsoredFriends(playerId: number, max: number): Promise<FriendDto[]> {
    const rows = await this.dataSource.query<any[]>(`
      SELECT pi.playerid, pi.screenname, pi.fbuid, pi.firstname, pi.lastname,
             pa.gamescore, pa.socialscore
      FROM sponsor s
      JOIN playerinfos  pi ON pi.playerid = s.playeridto
      JOIN playeraccount pa ON pa.playerid = pi.playerid
      WHERE s.playeridfrom = ?
      LIMIT ?
    `, [playerId, max]);

    return rows.map(r => ({
      playerId: r.playerid,
      screenName: r.screenname,
      fbUid: r.fbuid,
      firstName: r.firstname,
      lastName: r.lastname,
      gameScore: r.gamescore,
      socialScore: r.socialscore,
    }));
  }

  // Source: Social.java → getPlayerTournamentLastResults(playerId, max)
  getPlayerTournamentLastResults(playerId: number, max: number): Promise<TournamentResultDto[]> {
    return this.dataSource.query<TournamentResultDto[]>(`
      SELECT
        t.label                       AS label,
        t.playerscount                AS playersCount,
        UNIX_TIMESTAMP(t.starttime)   AS startTime,
        w.amount                      AS amount,
        gtp.rank                      AS \`rank\`
      FROM genericsubscription gs
      JOIN tournamentsubscription ts  ON ts.tournamentsubscriptionid = gs.tournamentsubscriptionid
      JOIN tournament             t   ON t.tournamentid              = ts.tournamentid
      JOIN wonprize               w   ON w.genericsubscriptionid     = gs.genericsubscriptionid
      JOIN gametable              gt  ON gt.tournamentid             = t.tournamentid
      JOIN gametableplayer        gtp ON gtp.gametableid             = gt.gametableid
                                     AND gtp.playerid                = ts.playerid
      WHERE gtp.rank != 0
        AND ts.playerid = ?
      ORDER BY t.starttime DESC
      LIMIT ?
    `, [playerId, max]);
  }

  // Source: Social.java → getPlayerStats(playerId) — agrège plusieurs requêtes.
  // `viewer` (optionnel) = joueur qui consulte : sert à renvoyer camBannedByMe, vrai si CE
  // viewer a posé un ban vidéo 1-à-1 actif sur playerId (maindb.bannedcamone, directionnel) →
  // permet à l'overlay de siège de proposer la RÉACTIVATION plutôt que le ban.
  // Photo de profil Facebook d'un joueur (playerinfos.fbpicture). Sert au rendu de l'avatar 100 sur
  // la table : le client interroge cet endpoint pour les AUTRES joueurs (le héros a déjà son URL via
  // le LOGIN_ANSWER). Renvoie '' si non renseignée (joueur non connecté via Facebook).
  async getPlayerFbPhoto(playerId: number): Promise<{ fbPicture: string }> {
    const rows = await this.dataSource
      .query<{ fbpicture: string; fbuid: string }[]>(
        'SELECT fbpicture, fbuid FROM playerinfos WHERE playerid = ?',
        [playerId],
      )
      .catch(() => [] as { fbpicture: string; fbuid: string }[]);
    const row = rows?.[0];
    // Priorité à l'URL Graph construite depuis le fbuid (app-scoped id) : c'est une REDIRECTION
    // STABLE vers l'image courante, qui n'expire pas — contrairement à `fbpicture` (URL lookaside
    // stockée au login, dont la signature `ext`/`hash` périme → <img> cassé = avatar vide côté table).
    // Repli sur `fbpicture` si le joueur n'a pas de fbuid (compte non-Facebook).
    const fbuid = (row?.fbuid ?? '').trim();
    if (fbuid) return { fbPicture: `https://graph.facebook.com/${encodeURIComponent(fbuid)}/picture?width=256&height=256` };
    return { fbPicture: row?.fbpicture ?? '' };
  }

  async getPlayerStats(playerId: number, viewer?: number): Promise<PlayerStatsDto> {
    const weekStart = `(CURDATE() - INTERVAL WEEKDAY(NOW()) DAY)`;

    // Helpers de résilience : ce endpoint agrège des requêtes legacy historiquement
    // jamais exécutées (aucun appelant avant l'écran profil). Pour ne PAS faire échouer
    // tout l'endpoint (et donc le screenName + gameScore) si une de ces stats casse, on
    // dégrade chaque sous-requête vers une valeur par défaut.
    const nbQ = (sql: string) =>
      this.dataSource.query<{ nb: number }[]>(sql, [playerId])
        .then(r => Number(r[0]?.nb ?? 0)).catch(() => 0);
    const amountQ = (sql: string) =>
      this.dataSource.query<{ amount: number }[]>(sql, [playerId])
        .then(r => Number(r[0]?.amount ?? 0)).catch(() => 0);

    const [identityRows, handsTotal, handsWeek, cashTotal, cashWeek,
           sngTotal, sngWeek, tournTotal, tournWeek,
           nbTourn, nbWonTourn, nbSng] = await Promise.all([
      // Identité + score XP du joueur (screenname éditable + gamescore pour le niveau)
      this.dataSource.query<{ screenname: string; gamescore: number; socialscore: number }[]>(
        `SELECT pi.screenname, pa.gamescore, pa.socialscore
         FROM playerinfos pi
         JOIN playeraccount pa ON pa.playerid = pi.playerid
         WHERE pi.playerid = ?`, [playerId])
        .catch(() => [] as { screenname: string; gamescore: number; socialscore: number }[]),
      // Mains totales
      nbQ(`SELECT COUNT(*) AS nb FROM gametableplayer WHERE playerid = ?`),
      // Mains cette semaine
      nbQ(`SELECT COUNT(*) AS nb FROM gametableplayer WHERE playerid = ? AND startts >= ${weekStart}`),
      // Gains cash total (cashOut - cashIn) — gametransaction est lié au joueur via
      // genericsubscription → gametableplayer (pas de colonne playerid directe).
      amountQ(
        `SELECT COALESCE(SUM(CASE WHEN gtr.type=2 THEN gtr.amount ELSE -gtr.amount END),0) AS amount
         FROM gametransaction gtr
         JOIN genericsubscription gs ON gs.genericsubscriptionid = gtr.genericsubscriptionid
         JOIN gametableplayer gtp ON gtp.gametableplayerid = gs.gametableplayerid
         WHERE gtp.playerid = ? AND gtr.type IN (0,1,2)`),
      // Gains cash cette semaine
      amountQ(
        `SELECT COALESCE(SUM(CASE WHEN gtr.type=2 THEN gtr.amount ELSE -gtr.amount END),0) AS amount
         FROM gametransaction gtr
         JOIN genericsubscription gs ON gs.genericsubscriptionid = gtr.genericsubscriptionid
         JOIN gametableplayer gtp ON gtp.gametableplayerid = gs.gametableplayerid
         WHERE gtp.playerid = ? AND gtr.type IN (0,1,2) AND gtp.startts >= ${weekStart}`),
      // Gains SNG total
      amountQ(
        `SELECT COALESCE(SUM(wp.amount),0) AS amount
         FROM gametableplayer gtp
         JOIN gametable gt ON gt.gametableid=gtp.gametableid AND gt.gametablearchetypeid IN (2,3,4,5,6,7,17,18)
         JOIN genericsubscription gs ON gs.gametableplayerid=gtp.gametableplayerid
         JOIN wonprize wp ON wp.genericsubscriptionid=gs.genericsubscriptionid
         WHERE gtp.playerid = ?`),
      // Gains SNG cette semaine
      amountQ(
        `SELECT COALESCE(SUM(wp.amount),0) AS amount
         FROM gametableplayer gtp
         JOIN gametable gt ON gt.gametableid=gtp.gametableid AND gt.gametablearchetypeid IN (2,3,4,5,6,7,17,18)
         JOIN genericsubscription gs ON gs.gametableplayerid=gtp.gametableplayerid
         JOIN wonprize wp ON wp.genericsubscriptionid=gs.genericsubscriptionid
         WHERE gtp.playerid = ? AND gtp.startts >= ${weekStart}`),
      // Gains tournoi total
      amountQ(
        `SELECT COALESCE(SUM(wp.amount),0) AS amount
         FROM tournamentsubscription ts
         JOIN genericsubscription gs ON gs.tournamentsubscriptionid=ts.tournamentsubscriptionid
         JOIN wonprize wp ON wp.genericsubscriptionid=gs.genericsubscriptionid
         WHERE ts.playerid = ?`),
      // Gains tournoi cette semaine
      amountQ(
        `SELECT COALESCE(SUM(wp.amount),0) AS amount
         FROM tournamentsubscription ts
         JOIN genericsubscription gs ON gs.tournamentsubscriptionid=ts.tournamentsubscriptionid
         JOIN wonprize wp ON wp.genericsubscriptionid=gs.genericsubscriptionid
         WHERE ts.playerid = ? AND ts.subscriptionts >= ${weekStart}`),
      // Nb tournois joués
      nbQ(`SELECT COUNT(*) AS nb FROM tournamentsubscription WHERE playerid = ? AND subscription = 0`),
      // Nb tournois gagnés (rank=1 sur la dernière table)
      nbQ(
        `SELECT COUNT(*) AS nb
         FROM gametableplayer gtp
         JOIN gametable gt ON gt.gametableid=gtp.gametableid AND gt.gametablearchetypeid IS NULL
         WHERE gtp.playerid = ? AND gtp.rank = 1`),
      // Nb SNG joués
      nbQ(
        `SELECT COUNT(*) AS nb
         FROM gametableplayer gtp
         JOIN gametable gt ON gt.gametableid=gtp.gametableid AND gt.gametablearchetypeid IN (2,3,4,5,6,7,17,18)
         WHERE gtp.playerid = ?`),
    ]);
    const identity = identityRows[0];

    // Statut de ban (overlay de siège) — calculé seulement quand un viewer consulte un AUTRE
    // joueur. camBannedByMe = ban 1-à-1 posé par le viewer (directionnel) → réactivable par tout
    // joueur. tchatBanned / camBanned = bans GLOBAUX du joueur (bannedplayer / bannedcamall) →
    // réactivables côté UI par un modérateur uniquement (action gated serveur dans BanTask).
    // relationState (convention client FriendRelationState) : 0=friend, 1=notFriend (aucune relation),
    // 2=pending reçue, 3=pending envoyée, 4=blocked. Permet à l'overlay de proposer ajouter/bloquer.
    let camBannedByMe = false, tchatBanned = false, camBanned = false, relationState = 1;
    if (viewer && viewer !== playerId) {
      const flag = (sql: string, params: unknown[]) =>
        this.dataSource.query<{ nb: number }[]>(sql, params)
          .then(r => Number(r[0]?.nb ?? 0) > 0).catch(() => false);
      const relQ = this.dataSource
        .query<{ playeridfrom: number; friendrelationstate: number }[]>(
          `SELECT playeridfrom, friendrelationstate FROM friendrelation
           WHERE (playeridfrom = ? AND playeridto = ?) OR (playeridfrom = ? AND playeridto = ?) LIMIT 1`,
          [viewer, playerId, playerId, viewer],
        )
        .catch(() => [] as { playeridfrom: number; friendrelationstate: number }[]);
      const [cbm, tb, cb, rel] = await Promise.all([
        flag(`SELECT COUNT(*) AS nb FROM bannedcamone WHERE playerid1 = ? AND playerid2 = ? AND endts = 0`, [viewer, playerId]),
        flag(`SELECT COUNT(*) AS nb FROM bannedplayer WHERE playerid = ? AND endts = 0`, [playerId]),
        flag(`SELECT COUNT(*) AS nb FROM bannedcamall WHERE playerid = ? AND endts = 0`, [playerId]),
        relQ,
      ]);
      camBannedByMe = cbm; tchatBanned = tb; camBanned = cb;
      const r = rel[0];
      if (r) {
        if (r.friendrelationstate === 0)      relationState = 0;                          // friend
        else if (r.friendrelationstate === 2) relationState = r.playeridfrom === viewer ? 3 : 2; // envoyée / reçue
        else if (r.friendrelationstate === 4) relationState = 4;                          // blocked
        else                                  relationState = 1;                          // notFriend
      }
    }

    return {
      playerId,
      camBannedByMe,
      tchatBanned,
      camBanned,
      relationState,
      screenName:  identity?.screenname  ?? '',
      gameScore:   Number(identity?.gamescore   ?? 0),
      socialScore: Number(identity?.socialscore ?? 0),
      nbHandTotal: handsTotal,
      nbHandWeek: handsWeek,
      winCashTotal: cashTotal,
      winCashWeek: cashWeek,
      winSngTotal: sngTotal,
      winSngWeek: sngWeek,
      winTournamentTotal: tournTotal,
      winTournamentWeek: tournWeek,
      nbTournamentTotal: nbTourn,
      nbWonTournamentTotal: nbWonTourn,
      nbSngTotal: nbSng,
    };
  }

  // ── Familles de jeux activées (filtre d'offres du lobby) ────────────────────────────────────────
  // Bitmask playeraccount.enabledgames : bit0=poker(1), bit1=échecs(2). Défaut 3 (les deux) si la
  // colonne/ligne est absente. Au moins une famille reste active (refus serveur ci-dessous).
  private static readonly GF_POKER = 1;
  private static readonly GF_CHESS = 2;

  async getGameFamilies(playerId: number): Promise<GameFamiliesDto> {
    const rows = await this.dataSource.query<{ enabledgames: number; chessonlylocked: number }[]>(
      'SELECT enabledgames, chessonlylocked FROM playeraccount WHERE playerid = ? LIMIT 1',
      [playerId],
    );
    // Pas de ligne compte : défaut poker + échecs, non verrouillé.
    const mask = rows.length ? Number(rows[0].enabledgames) : (SocialService.GF_POKER | SocialService.GF_CHESS);
    return {
      poker: (mask & SocialService.GF_POKER) !== 0,
      chess: (mask & SocialService.GF_CHESS) !== 0,
      chessOnlyLocked: rows.length ? Number(rows[0].chessonlylocked) === 1 : false,
    };
  }

  /** Verrou admin « échecs uniquement » (playeraccount.chessonlylocked = 1). */
  private async isChessOnlyLocked(playerId: number): Promise<boolean> {
    const rows = await this.dataSource.query<{ chessonlylocked: number }[]>(
      'SELECT chessonlylocked FROM playeraccount WHERE playerid = ? LIMIT 1',
      [playerId],
    );
    return rows.length ? Number(rows[0].chessonlylocked) === 1 : false;
  }

  /**
   * Chemin CLIENT (audience joueur). Un joueur verrouillé « échecs uniquement » voit toute
   * tentative d'activer le poker IGNORÉE : on force poker=off / chess=on avant d'écrire.
   */
  async setGameFamilies(playerId: number, poker: boolean, chess: boolean): Promise<GameFamiliesDto> {
    if (await this.isChessOnlyLocked(playerId)) {
      poker = false;
      chess = true;
    }
    if (!poker && !chess) {
      // Garde serveur : le grisage de l'UI n'est pas une garantie — au moins une famille doit rester.
      throw new BadRequestException('Au moins une famille de jeux doit rester active');
    }
    const mask = (poker ? SocialService.GF_POKER : 0) | (chess ? SocialService.GF_CHESS : 0);
    await this.dataSource.query(
      'UPDATE playeraccount SET enabledgames = ? WHERE playerid = ?',
      [mask, playerId],
    );
    // Relu pour renvoyer aussi chessOnlyLocked : le client sait ainsi masquer les toggles.
    return this.getGameFamilies(playerId);
  }

  // ── Variantes BACKOFFICE (audience admin) ──────────────────────────────────────────────────────

  /** Familles + verrou, pour la fiche joueur. */
  async getGameSettings(playerId: number): Promise<GameSettingsDto> {
    const rows = await this.dataSource.query<{ enabledgames: number; chessonlylocked: number }[]>(
      'SELECT enabledgames, chessonlylocked FROM playeraccount WHERE playerid = ? LIMIT 1',
      [playerId],
    );
    if (!rows.length) throw new NotFoundException(`Le joueur ${playerId} n'a pas de compte de jeux.`);
    const mask = Number(rows[0].enabledgames);
    return {
      poker: (mask & SocialService.GF_POKER) !== 0,
      chess: (mask & SocialService.GF_CHESS) !== 0,
      chessOnlyLocked: Number(rows[0].chessonlylocked) === 1,
    };
  }

  /** Fixe les familles côté admin. Refuse d'activer le poker tant que le verrou est en place. */
  async adminSetGameFamilies(playerId: number, poker: boolean, chess: boolean): Promise<GameSettingsDto> {
    if (poker && await this.isChessOnlyLocked(playerId)) {
      throw new BadRequestException(
        'Joueur verrouillé « Échecs uniquement » : retirez d\'abord le verrou pour réactiver le poker.',
      );
    }
    if (!poker && !chess) {
      throw new BadRequestException('Au moins une famille de jeux doit rester active');
    }
    const mask = (poker ? SocialService.GF_POKER : 0) | (chess ? SocialService.GF_CHESS : 0);
    const res = await this.dataSource.query(
      'UPDATE playeraccount SET enabledgames = ? WHERE playerid = ?',
      [mask, playerId],
    );
    if (!res?.affectedRows) throw new NotFoundException(`Le joueur ${playerId} n'a pas de compte de jeux.`);
    return this.getGameSettings(playerId);
  }

  /**
   * Pose/retire le verrou « échecs uniquement ». L'activer force immédiatement l'état cohérent
   * (enabledgames = échecs seul), pour que le joueur ne reste pas affiché « poker activé ».
   */
  async setChessOnlyLock(playerId: number, locked: boolean): Promise<GameSettingsDto> {
    const res = locked
      ? await this.dataSource.query(
        'UPDATE playeraccount SET chessonlylocked = 1, enabledgames = ? WHERE playerid = ?',
        [SocialService.GF_CHESS, playerId],
      )
      : await this.dataSource.query(
        'UPDATE playeraccount SET chessonlylocked = 0 WHERE playerid = ?',
        [playerId],
      );
    if (!res?.affectedRows) throw new NotFoundException(`Le joueur ${playerId} n'a pas de compte de jeux.`);
    return this.getGameSettings(playerId);
  }
}
