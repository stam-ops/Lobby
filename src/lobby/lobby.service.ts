import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { GametablePlayerEntity } from './entities/gametable-player.entity';
import { TournamentSubscriptionEntity } from './entities/tournament-subscription.entity';
import { CgTableDto } from './dto/cg-table.dto';
import { ChessChallengeInfoDto } from './dto/chess-challenge-info.dto';
import { FriendCgTableDto } from './dto/friend-cg-table.dto';
import { SngTableDto } from './dto/sng-table.dto';
import { TournamentDto } from './dto/tournament.dto';
import { PlayerStackDto } from './dto/player-stack.dto';
import { SubscribableArchetypeDto } from './dto/subscribable-archetype.dto';
import { sqlBool } from '../common/sql-bool';

@Injectable()
export class LobbyService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(GametablePlayerEntity)
    private readonly gametablePlayerRepo: Repository<GametablePlayerEntity>,
    @InjectRepository(TournamentSubscriptionEntity)
    private readonly tournamentSubRepo: Repository<TournamentSubscriptionEntity>,
  ) {}

  // ── Cash Game Tables ──────────────────────────────────────────────────────
  // Source: GameTable.java → getCGTables()
  // launchstate=2 (running), tabletype=0 (cashgame)

  getCGTables(): Promise<CgTableDto[]> {
    return this.dataSource.query<CgTableDto[]>(`
      SELECT
        gt.gametableid  AS tableId,
        gta.label       AS label,
        gta.minplayers  AS minPlayers,
        gta.maxplayers  AS maxPlayers,
        bv.smallblind   AS smallBlind,
        bv.bigblind     AS bigBlind,
        gta.moneytype   AS moneyType,
        gta.gametype    AS gameType,
        gta.limittype   AS limitType,
        gta.hasvideo    AS hasVideo,
        gt.playerscount AS nbPlayers
      FROM gametable gt
      JOIN gametablearchetype gta ON gt.gametablearchetypeid = gta.gametablearchetypeid
      JOIN blindlevel         bl  ON bl.blindstructureid = gta.blindstructureid
      JOIN blindvalues        bv  ON bv.blindvaluesid    = bl.blindvaluesid
      WHERE gt.launchstate = 2
        AND gt.tabletype   = 0
        AND gt.ownerplayerid IS NULL   -- exclure les tables PRIVÉES (owner renseigné)
      ORDER BY gt.gamestate ASC
    `);
  }

  // Source: GameTable.java → getRunningPrivateCGTables(ownerId)
  // gta.type = 4 (ArchetypeType.privateCG — cf. ClientCodes ; le legacy filtre
  // `gta.type = ArchetypeType.privateCG`. type=1 = mixedGendersSNG/CamDate, PAS privé)

  getPrivateCGTables(playerId: number): Promise<CgTableDto[]> {
    return this.dataSource.query<CgTableDto[]>(`
      SELECT
        gt.gametableid  AS tableId,
        COALESCE(NULLIF(gt.label, ''), gta.label) AS label,
        gta.minplayers  AS minPlayers,
        gta.maxplayers  AS maxPlayers,
        bv.smallblind   AS smallBlind,
        bv.bigblind     AS bigBlind,
        gta.moneytype   AS moneyType,
        gta.gametype    AS gameType,
        gta.limittype   AS limitType,
        gta.hasvideo    AS hasVideo,
        gt.playerscount AS nbPlayers,
        gt.tabletype    AS tableType,
        gta.buyin       AS buyIn,
        gt.gamestate    AS gameState,
        (adj.gametableid IS NOT NULL) AS adjourned,
        -- Nom de l'ADVERSAIRE d'un duel chess (l'autre joueur assis) : la carte lobby d'un duel en cours
        -- affiche « ♟️ <adversaire> ». NULL tant que l'invité n'est pas assis (duel en attente).
        (SELECT pi.screenname
           FROM gametableplayer gtp2
           JOIN playerinfos pi ON pi.playerid = gtp2.playerid
          WHERE gtp2.gametableid = gt.gametableid AND gtp2.playerid <> ? AND gtp2.endts = 0
          LIMIT 1) AS opponentName,
        -- playerid de l'ADVERSAIRE : permet au client de rattacher un duel ajourné à un ami précis
        -- (menu Amis → « Reprendre une partie d'échecs »). NULL tant que l'invité n'est pas assis.
        (SELECT gtp3.playerid
           FROM gametableplayer gtp3
          WHERE gtp3.gametableid = gt.gametableid AND gtp3.playerid <> ? AND gtp3.endts = 0
          LIMIT 1) AS opponentId
      FROM gametable gt
      JOIN gametablearchetype gta ON gt.gametablearchetypeid = gta.gametablearchetypeid
                                  AND gta.type = 4
      JOIN blindlevel         bl  ON bl.blindstructureid = gta.blindstructureid
      JOIN blindvalues        bv  ON bv.blindvaluesid    = bl.blindvaluesid
      -- Duel chess mis en pause (ajournement) : ligne de sauvegarde présente → carte « reprendre ».
      LEFT JOIN chessadjournedgame adj ON adj.gametableid = gt.gametableid
      WHERE gt.gamestate   IN (0, 1, 2)
        -- launchstate=closed(3) pour une table AJOURNÉE (process fermé à la pause) : on l'inclut quand
        -- même via la présence de la ligne adjourned ; sinon états lançables/lancés habituels.
        AND (gt.launchstate IN (0, 1, 2) OR adj.gametableid IS NOT NULL)
        AND (
          gt.ownerplayerid = ?
          -- Visibilité à l'INVITÉ : un duel chess (tabletype=10) remonte aussi au joueur ASSIS, pas
          -- seulement au propriétaire — sinon l'invité ne verrait ni la partie en cours ni l'ajournée.
          OR (gt.tabletype = 10 AND EXISTS (
                SELECT 1 FROM gametableplayer gtp
                WHERE gtp.gametableid = gt.gametableid AND gtp.playerid = ? AND gtp.endts = 0))
        )
      ORDER BY gt.gamestate ASC
    `, [playerId, playerId, playerId, playerId])
      // mysql2 peut rendre `(x IS NOT NULL)` en chaîne "0"/"1" → normaliser en booléen (sinon "0" truthy
      // côté client → duel frais affiché « ajournée » / routé en RESUME au lieu d'ACCEPT).
      .then((rows) => rows.map((r) => ({ ...r, adjourned: sqlBool((r as { adjourned?: unknown }).adjourned) })));
  }

  getOwnerPrivateCGTables(ownerId: number): Promise<CgTableDto[]> {
    return this.dataSource.query<CgTableDto[]>(`
      SELECT
        gt.gametableid  AS tableId,
        COALESCE(NULLIF(gt.label, ''), gta.label) AS label,
        gta.minplayers  AS minPlayers,
        gta.maxplayers  AS maxPlayers,
        bv.smallblind   AS smallBlind,
        bv.bigblind     AS bigBlind,
        gta.moneytype   AS moneyType,
        gta.gametype    AS gameType,
        gta.limittype   AS limitType,
        gta.hasvideo    AS hasVideo,
        gt.playerscount AS nbPlayers,
        gt.tabletype    AS tableType,
        gta.buyin       AS buyIn,
        gt.gamestate    AS gameState,
        (adj.gametableid IS NOT NULL) AS adjourned
      FROM gametable gt
      JOIN gametablearchetype gta ON gt.gametablearchetypeid = gta.gametablearchetypeid
                                  AND gta.type = 4
      JOIN blindlevel         bl  ON bl.blindstructureid = gta.blindstructureid
      JOIN blindvalues        bv  ON bv.blindvaluesid    = bl.blindvaluesid
      LEFT JOIN chessadjournedgame adj ON adj.gametableid = gt.gametableid
      WHERE gt.ownerplayerid = ?
        AND gt.gamestate   IN (0, 1, 2)
        AND (gt.launchstate IN (0, 1, 2) OR adj.gametableid IS NOT NULL)
      ORDER BY gt.gamestate ASC
    `, [ownerId])
      .then((rows) => rows.map((r) => ({ ...r, adjourned: sqlBool((r as { adjourned?: unknown }).adjourned) })));
  }

  // Détails d'un DÉFI d'échecs privé (par tableId) pour la popup de confirmation côté invité, AVANT
  // d'accepter : adversaire (= propriétaire) + buy-in + cadence + Elo de l'adversaire. `joinable` = défi
  // encore en attente et payable une 1re fois (tabletype=10, non lancé, en souscription, pas encore
  // ajourné) → le client sait s'il doit afficher la popup de validation du buy-in (1re fois) ou reprendre.
  getChessChallengeInfo(tableId: number): Promise<ChessChallengeInfoDto | null> {
    return this.dataSource
      .query<Array<Record<string, unknown>>>(`
        SELECT
          gt.ownerplayerid  AS ownerId,
          pi.screenname     AS ownerName,
          pi.avatarid       AS ownerAvatar,
          pi.sex            AS ownerSex,
          COALESCE(pa.chesselo, 0)      AS ownerElo,
          gta.buyin         AS buyIn,
          gta.chessclocksec AS chessClockSec,
          gt.playerscount   AS nbPlayers,
          gt.tabletype      AS tableType,
          gt.launchstate    AS launchState,
          gt.gamestate      AS gameState,
          (adj.gametableid IS NOT NULL) AS adjourned
        FROM gametable gt
        JOIN gametablearchetype gta ON gta.gametablearchetypeid = gt.gametablearchetypeid
        JOIN playerinfos pi ON pi.playerid = gt.ownerplayerid
        LEFT JOIN playeraccount pa ON pa.playerid = gt.ownerplayerid
        LEFT JOIN chessadjournedgame adj ON adj.gametableid = gt.gametableid
        WHERE gt.gametableid = ?
      `, [tableId])
      .then((rows) => {
        const r = rows?.[0];
        if (!r) return null;
        const adjourned = sqlBool(r.adjourned);
        // Défi joignable 1re fois = table chess (tabletype=10), non lancée (launchstate 0), en souscription
        // (gamestate 1), pas encore de siège occupé par l'adversaire et PAS ajournée (sinon = reprise).
        const joinable =
          Number(r.tableType) === 10 &&
          Number(r.launchState) === 0 &&
          Number(r.gameState) === 1 &&
          !adjourned;
        return {
          tableId,
          ownerId: Number(r.ownerId),
          ownerName: String(r.ownerName ?? ''),
          ownerAvatar: Number(r.ownerAvatar ?? 0),
          ownerSex: Number(r.ownerSex ?? 0),
          ownerElo: Number(r.ownerElo ?? 0),
          buyIn: Number(r.buyIn ?? 0),
          chessClockSec: Number(r.chessClockSec ?? 0),
          adjourned,
          joinable,
        };
      })
      .catch(() => null);
  }

  // ── SNG Tables ────────────────────────────────────────────────────────────
  // Source: GameTable.java → getSNGTables()
  // Deux sources : gametable (tabletype=1) + tournament (starttype=0 = maxPlayersReached = SNG)

  async getSNGTables(): Promise<SngTableDto[]> {
    const [sngTables, sngTournaments] = await Promise.all([
      // SNG gametables classiques (tabletype = 1)
      this.dataSource.query<SngTableDto[]>(`
        SELECT
          gt.gametableid  AS tableOrTournId,
          gta.label       AS label,
          gta.minplayers  AS minPlayers,
          gta.maxplayers  AS maxPlayers,
          gta.moneytype   AS moneyType,
          gta.gametype    AS gameType,
          gta.limittype   AS limitType,
          gta.hasvideo    AS hasVideo,
          gt.playerscount AS nbPlayers,
          gta.buyin       AS buyIn,
          gt.gamestate    AS gameState,
          0               AS subscriptionState,
          0               AS subscriptionType,
          0               AS structureType,
          (SELECT percentage FROM tournamentrake tr
            WHERE tr.hasvideo = gta.hasvideo
            ORDER BY tournamentrakeid DESC LIMIT 1) AS rakePercentage
        FROM gametable gt
        JOIN gametablearchetype gta ON gta.gametablearchetypeid = gt.gametablearchetypeid
        WHERE gt.tabletype = 1
          AND (
            (gt.launchstate = 0 AND gt.gamestate = 1)
            OR  (gt.launchstate = 2 AND gt.gamestate = 2)
          )
        ORDER BY gt.gamestate ASC
      `),
      // SNG tournaments (starttype = 0 = maxPlayersReached, gamestate=1=subscription = en attente de joueurs)
      this.dataSource.query<SngTableDto[]>(`
        SELECT
          t.tournamentid      AS tableOrTournId,
          t.label             AS label,
          ta.minplayers       AS minPlayers,
          ta.maxplayers       AS maxPlayers,
          ta.moneytype        AS moneyType,
          ta.gametype         AS gameType,
          ta.limittype        AS limitType,
          ta.hasvideo         AS hasVideo,
          t.playerscount      AS nbPlayers,
          ta.buyin            AS buyIn,
          t.gamestate         AS gameState,
          t.subscriptionstate AS subscriptionState,
          0                   AS subscriptionType,
          ta.structuretype    AS structureType,
          NULL                AS rakePercentage
        FROM tournament t
        JOIN tournamentarchetype ta ON ta.tournamentarchetypeid = t.tournamentarchetypeid
        WHERE ta.starttype = 0
          AND t.gamestate        IN (0, 1, 2)
          AND t.subscriptionstate IN (0, 1)
        ORDER BY t.gamestate ASC
      `),
    ]);

    return [...sngTables, ...sngTournaments];
  }

  // ── Tournaments ───────────────────────────────────────────────────────────
  // Source: Tournament.java → getTournaments(clientId)
  // starttype = 1 (scheduled), gamestate IN (0,1,2,3)

  getTournaments(): Promise<TournamentDto[]> {
    return this.dataSource.query<TournamentDto[]>(`
      SELECT
        t.tournamentid                          AS tournamentId,
        t.label                                 AS label,
        ta.maxplayers                           AS maxPlayers,
        ta.minplayers                           AS minPlayers,
        t.playerscount                          AS playersCount,
        t.ingameplayerscount                    AS inGamePlayersCount,
        ta.gametype                             AS gameType,
        ta.limittype                            AS limitType,
        ta.buyin                                AS buyIn,
        t.gamestate                             AS gameState,
        t.subscriptionstate                     AS subscriptionState,
        UNIX_TIMESTAMP(t.starttime)             AS startTime,
        ta.timeforsubscriptionsbeforestart      AS timeForSubscriptionsBeforeStart,
        ta.moneytype                            AS moneyType,
        ta.hasvideo                             AS hasVideo,
        ta.tablesize                            AS tableSize,
        ta.structuretype                        AS structureType,
        ta.addonbreakindex                      AS addonBreakIndex,
        ta.lastlateregisterlevel                AS lastLateRegisterLevel,
        -- Type du tournoi (TournamentArchetypeType) : 0 classic, 1 ladiesOnly, 2 vipOnly,
        -- 3 levelMin, 4 accessCode (privé par code). Le client s'en sert UNIQUEMENT pour savoir
        -- s'il doit demander un code avant d'envoyer l'inscription.
        -- /!\ NE JAMAIS ajouter ta.accesscode ici : le code ne doit pas quitter le serveur, la
        -- vérification est faite en base à l'inscription (TournamentM.tryTournamentSubscription).
        ta.type                                 AS type
      FROM tournament t
      JOIN tournamentarchetype ta ON ta.tournamentarchetypeid = t.tournamentarchetypeid
      WHERE ta.starttype = 1
        AND ta.clubid IS NULL
        AND (
              -- Pas encore démarré, inscriptions ouvertes (0) ou closes (1). Le cas « closes »
              -- est conservé bien qu'il ne soit pas rejoignable : sans lui, le tournoi
              -- disparaîtrait de la liste entre la fermeture des inscriptions et son démarrage,
              -- puis y reviendrait — un clignotement inexplicable côté joueur.
              -- Seul -1 (inscriptions pas encore ouvertes) est écarté : ces tournois sont créés
              -- longtemps à l'avance et encombreraient la liste sans être actionnables.
              (t.gamestate = 0 AND t.subscriptionstate IN (0, 1))
              -- Déjà en jeu, en pause ou en pause d'addon.
              OR t.gamestate IN (1, 2, 3)
            )
      ORDER BY t.starttime ASC, ta.periodtype ASC
    `);
  }

  // Tournois auxquels le joueur est INSCRIT (tournamentsubscription.subscription = 0 = active).
  getSubscribedTournaments(playerId: number): Promise<TournamentDto[]> {
    return this.dataSource.query<TournamentDto[]>(`
      SELECT
        t.tournamentid                          AS tournamentId,
        t.label                                 AS label,
        ta.maxplayers                           AS maxPlayers,
        ta.minplayers                           AS minPlayers,
        t.playerscount                          AS playersCount,
        t.ingameplayerscount                    AS inGamePlayersCount,
        ta.gametype                             AS gameType,
        ta.limittype                            AS limitType,
        ta.buyin                                AS buyIn,
        t.gamestate                             AS gameState,
        t.subscriptionstate                     AS subscriptionState,
        UNIX_TIMESTAMP(t.starttime)             AS startTime,
        ta.timeforsubscriptionsbeforestart      AS timeForSubscriptionsBeforeStart,
        ta.moneytype                            AS moneyType,
        ta.hasvideo                             AS hasVideo,
        ta.tablesize                            AS tableSize,
        ta.structuretype                        AS structureType,
        ta.addonbreakindex                      AS addonBreakIndex,
        ta.lastlateregisterlevel                AS lastLateRegisterLevel,
        -- Type du tournoi (TournamentArchetypeType) : 0 classic, 1 ladiesOnly, 2 vipOnly,
        -- 3 levelMin, 4 accessCode (privé par code). Le client s'en sert UNIQUEMENT pour savoir
        -- s'il doit demander un code avant d'envoyer l'inscription.
        -- /!\ NE JAMAIS ajouter ta.accesscode ici : le code ne doit pas quitter le serveur, la
        -- vérification est faite en base à l'inscription (TournamentM.tryTournamentSubscription).
        ta.type                                 AS type
      FROM tournamentsubscription ts
      JOIN tournament          t  ON t.tournamentid          = ts.tournamentid
      JOIN tournamentarchetype ta ON ta.tournamentarchetypeid = t.tournamentarchetypeid
      WHERE ts.playerid = ? AND ts.subscription = 0
        AND t.gamestate IN (0, 1, 2, 3)
      ORDER BY t.starttime ASC
    `, [playerId]);
  }

  // Source: Tournament.java → getClubTournaments(playerId)
  // Tournois du club auquel appartient le joueur

  getPrivateTournaments(playerId: number): Promise<TournamentDto[]> {
    return this.dataSource.query<TournamentDto[]>(`
      SELECT
        t.tournamentid                          AS tournamentId,
        t.label                                 AS label,
        ta.maxplayers                           AS maxPlayers,
        ta.minplayers                           AS minPlayers,
        t.playerscount                          AS playersCount,
        t.ingameplayerscount                    AS inGamePlayersCount,
        ta.gametype                             AS gameType,
        ta.limittype                            AS limitType,
        ta.buyin                                AS buyIn,
        t.gamestate                             AS gameState,
        t.subscriptionstate                     AS subscriptionState,
        UNIX_TIMESTAMP(t.starttime)             AS startTime,
        ta.timeforsubscriptionsbeforestart      AS timeForSubscriptionsBeforeStart,
        ta.moneytype                            AS moneyType,
        ta.hasvideo                             AS hasVideo,
        ta.tablesize                            AS tableSize,
        ta.structuretype                        AS structureType,
        ta.addonbreakindex                      AS addonBreakIndex,
        ta.lastlateregisterlevel                AS lastLateRegisterLevel,
        -- Type du tournoi (TournamentArchetypeType) : 0 classic, 1 ladiesOnly, 2 vipOnly,
        -- 3 levelMin, 4 accessCode (privé par code). Le client s'en sert UNIQUEMENT pour savoir
        -- s'il doit demander un code avant d'envoyer l'inscription.
        -- /!\ NE JAMAIS ajouter ta.accesscode ici : le code ne doit pas quitter le serveur, la
        -- vérification est faite en base à l'inscription (TournamentM.tryTournamentSubscription).
        ta.type                                 AS type
      FROM tournament t
      JOIN tournamentarchetype ta ON ta.tournamentarchetypeid = t.tournamentarchetypeid
      JOIN clubplayer          cp ON cp.clubid   = ta.clubid
                                 AND cp.playerid = ?
      WHERE ta.starttype = 1
        AND t.gamestate IN (0, 1, 2, 3)
      ORDER BY t.starttime ASC, ta.periodtype ASC
    `, [playerId]);
  }

  // Source: Tournament.java → getClubTournaments(clubId) limited
  // Tournois d'un club spécifique (owner = le club du joueur)

  getOwnerPrivateTournaments(ownerId: number): Promise<TournamentDto[]> {
    return this.dataSource.query<TournamentDto[]>(`
      SELECT
        t.tournamentid                          AS tournamentId,
        t.label                                 AS label,
        ta.maxplayers                           AS maxPlayers,
        ta.minplayers                           AS minPlayers,
        t.playerscount                          AS playersCount,
        t.ingameplayerscount                    AS inGamePlayersCount,
        ta.gametype                             AS gameType,
        ta.limittype                            AS limitType,
        ta.buyin                                AS buyIn,
        t.gamestate                             AS gameState,
        t.subscriptionstate                     AS subscriptionState,
        UNIX_TIMESTAMP(t.starttime)             AS startTime,
        ta.timeforsubscriptionsbeforestart      AS timeForSubscriptionsBeforeStart,
        ta.moneytype                            AS moneyType,
        ta.hasvideo                             AS hasVideo,
        ta.tablesize                            AS tableSize,
        ta.structuretype                        AS structureType,
        ta.addonbreakindex                      AS addonBreakIndex,
        ta.lastlateregisterlevel                AS lastLateRegisterLevel,
        -- Type du tournoi (TournamentArchetypeType) : 0 classic, 1 ladiesOnly, 2 vipOnly,
        -- 3 levelMin, 4 accessCode (privé par code). Le client s'en sert UNIQUEMENT pour savoir
        -- s'il doit demander un code avant d'envoyer l'inscription.
        -- /!\ NE JAMAIS ajouter ta.accesscode ici : le code ne doit pas quitter le serveur, la
        -- vérification est faite en base à l'inscription (TournamentM.tryTournamentSubscription).
        ta.type                                 AS type
      FROM tournament t
      JOIN tournamentarchetype ta ON ta.tournamentarchetypeid = t.tournamentarchetypeid
      WHERE ta.clubid = ?
      ORDER BY t.starttime ASC
    `, [ownerId]);
  }

  // ── Players ───────────────────────────────────────────────────────────────
  // Tables de cash game (publiques ou privées) où au moins un AMI du joueur est ASSIS (endts=0) et où
  // le joueur lui-même n'est PAS assis. Sert au lobby : mettre ces tables en avant (code couleur).
  // Dès que le joueur s'y assoit, elle sort d'ici (sous-requête d'exclusion) et devient une table
  // active normale → pas de doublon. friendrelationstate=0 = ami, bidirectionnel.
  // Tables cash ACTIVES a mettre en avant sur le lobby : toute table OCCUPEE (>= 1 joueur assis) ou
  // le joueur ne s'est pas assis. Inclut les tables PUBLIQUES (ownerplayerid IS NULL) meme sans ami
  // (c'est l'interet des bots : montrer de l'activite), ET les tables privees ou un AMI est assis.
  // friendNames = seulement les amis (LEFT JOIN friendrelation) -> le client badge en vert si friendCount>0.
  async getFriendsCashTables(playerId: number): Promise<FriendCgTableDto[]> {
    const rows = await this.dataSource.query<any[]>(`
      SELECT
        gt.gametableid  AS tableId,
        COALESCE(NULLIF(gt.label, ''), gta.label) AS label,
        gta.minplayers  AS minPlayers,
        gta.maxplayers  AS maxPlayers,
        bv.smallblind   AS smallBlind,
        bv.bigblind     AS bigBlind,
        gta.moneytype   AS moneyType,
        gta.gametype    AS gameType,
        gta.limittype   AS limitType,
        gta.hasvideo    AS hasVideo,
        COUNT(DISTINCT tp.playerid) AS nbPlayers,
        MAX(gt.ownerplayerid IS NULL) AS isPublic,
        MAX(CASE WHEN fr.friendrelationstate = 0 THEN 1 ELSE 0 END) AS hasFriend,
        GROUP_CONCAT(DISTINCT CASE WHEN fr.friendrelationstate = 0 THEN pi.screenname END SEPARATOR '||') AS friendNamesRaw
      FROM gametable gt
      JOIN gametablearchetype gta ON gt.gametablearchetypeid = gta.gametablearchetypeid
      JOIN blindlevel         bl  ON bl.blindstructureid = gta.blindstructureid
      JOIN blindvalues        bv  ON bv.blindvaluesid    = bl.blindvaluesid
      JOIN gametableplayer    tp  ON tp.gametableid = gt.gametableid AND tp.endts = 0
      LEFT JOIN friendrelation fr ON fr.friendrelationstate = 0
                                  AND ( (fr.playeridfrom = ? AND fr.playeridto = tp.playerid)
                                     OR (fr.playeridto   = ? AND fr.playeridfrom = tp.playerid) )
      LEFT JOIN playerinfos   pi  ON pi.playerid = tp.playerid
      WHERE gt.launchstate = 2
        AND gt.tabletype   = 0
        AND gt.gametableid NOT IN (
              SELECT gametableid FROM gametableplayer WHERE playerid = ? AND endts = 0
        )
      GROUP BY gt.gametableid, gt.label, gta.label, gta.minplayers, gta.maxplayers,
               bv.smallblind, bv.bigblind, gta.moneytype, gta.gametype, gta.limittype, gta.hasvideo
      HAVING nbPlayers >= 1 AND (isPublic = 1 OR hasFriend = 1)
      ORDER BY hasFriend DESC, gt.gametableid
    `, [playerId, playerId, playerId]);

    return rows.map((r) => {
      const names = r.friendNamesRaw ? String(r.friendNamesRaw).split('||') : [];
      return {
        tableId: r.tableId,
        label: r.label,
        minPlayers: r.minPlayers,
        maxPlayers: r.maxPlayers,
        smallBlind: r.smallBlind,
        bigBlind: r.bigBlind,
        moneyType: r.moneyType,
        gameType: r.gameType,
        limitType: r.limitType,
        hasVideo: r.hasVideo,
        nbPlayers: Number(r.nbPlayers),
        friendNames: names,
        friendCount: names.length,
      } as FriendCgTableDto;
    });
  }

  // Source: GameTablePlayer.java → getActiveTablePlayersStacks(tableId)
  // pi.screenname est une vraie colonne de playerinfos

  getTablePlayers(tableId: number): Promise<PlayerStackDto[]> {
    return this.dataSource.query<PlayerStackDto[]>(`
      SELECT
        pi.screenname AS screenName,
        tp.stack      AS stack,
        tp.rank       AS \`rank\`,
        tp.playerid   AS playerId
      FROM gametableplayer tp
      JOIN playerinfos pi ON tp.playerid = pi.playerid
      WHERE tp.gametableid = ?
        AND tp.endts = 0
      ORDER BY tp.rank ASC, tp.stack DESC
    `, [tableId]);
  }

  // Source: GameTablePlayer.java → getActiveTournamentPlayersStacks(tournamentId)
  //       + GameTablePlayer.java → getPreTournamentPlayersStacks(tournamentId)
  // Gère les deux cas : tournoi démarré (gametableplayer) et non démarré (tournamentsubscription)

  async getTournamentPlayers(tourId: number): Promise<PlayerStackDto[]> {
    // Cas 1 : tournoi démarré → joueurs assis en table
    const activePlayers = await this.dataSource.query<PlayerStackDto[]>(`
      SELECT
        pi.screenname AS screenName,
        tp.stack      AS stack,
        tp.rank       AS \`rank\`,
        tp.playerid   AS playerId
      FROM gametableplayer tp
      JOIN playerinfos pi ON tp.playerid    = pi.playerid
      JOIN gametable   gt ON gt.gametableid = tp.gametableid
                          AND gt.tournamentid = ?
      WHERE tp.endts = 0 OR tp.rank > 0
      ORDER BY tp.rank ASC, tp.stack DESC
    `, [tourId]);

    if (activePlayers.length > 0) {
      return activePlayers;
    }

    // Cas 2 : tournoi pas encore démarré → inscrits via tournamentsubscription
    return this.dataSource.query<PlayerStackDto[]>(`
      SELECT
        pi.screenname   AS screenName,
        ta.initstack    AS stack,
        0               AS \`rank\`,
        ts.playerid     AS playerId
      FROM tournamentsubscription ts
      JOIN tournament         t  ON t.tournamentid          = ts.tournamentid
      JOIN tournamentarchetype ta ON ta.tournamentarchetypeid = t.tournamentarchetypeid
      JOIN playerinfos        pi ON ts.playerid             = pi.playerid
      WHERE t.tournamentid = ?
        AND t.gamestate  = 0
        AND ts.subscription = 0
    `, [tourId]);
  }

  // ── Subscribable Archetypes ───────────────────────────────────────────────
  // Source: GameTableArchetype.java → getSubscribableArchetypes()
  // Union fidèle au legacy (2 requêtes) :
  //   result1 : SNG non-classic (tabletype=1, type != classic) → CamDate / CamBlitz.
  //             clientId>0 → clientid = ? ; clientId=0 → clientid IS NULL.
  //   result2 : CG non-classic (tabletype=0, type != classic) avec blinds (JOIN
  //             blindlevel/blindvalues) → publicCG + privateCG. Indépendant du
  //             clientId (le legacy ne filtre pas par client ici).
  // Le client filtre ensuite par archetypeType (ex. privateCG pour les tables privées).

  async getSubscribableArchetypes(clientId = 0): Promise<SubscribableArchetypeDto[]> {
    const sngArchetypes = clientId > 0
      ? this.dataSource.query<SubscribableArchetypeDto[]>(`
          SELECT gta.gametablearchetypeid AS archetypeId,
                 gta.type                AS archetypeType,
                 gta.tabletype           AS tableType,
                 gta.maxplayers          AS tableSize,
                 gta.buyin               AS buyIn,
                 gta.hasvideo            AS hasVideo,
                 gta.label               AS label,
                 0                       AS smallBlind,
                 0                       AS bigBlind,
                 0                       AS ante,
                 0                       AS chessClockSec
          FROM gametablearchetype gta
          WHERE gta.isvalid = 1
            AND gta.clientid = ?
            AND gta.type != 0
            AND gta.tabletype = 1
          ORDER BY gta.maxplayers ASC, gta.buyin ASC
        `, [clientId])
      : this.dataSource.query<SubscribableArchetypeDto[]>(`
          SELECT gta.gametablearchetypeid AS archetypeId,
                 gta.type                AS archetypeType,
                 gta.tabletype           AS tableType,
                 gta.maxplayers          AS tableSize,
                 gta.buyin               AS buyIn,
                 gta.hasvideo            AS hasVideo,
                 gta.label               AS label,
                 0                       AS smallBlind,
                 0                       AS bigBlind,
                 0                       AS ante,
                 0                       AS chessClockSec
          FROM gametablearchetype gta
          WHERE gta.isvalid = 1
            AND gta.clientid IS NULL
            AND gta.type != 0
            AND gta.tabletype = 1
          ORDER BY gta.maxplayers ASC, gta.buyin ASC
        `);

    // result2 — archétypes CG (publicCG + privateCG) avec leurs blinds.
    const cgArchetypes = this.dataSource.query<SubscribableArchetypeDto[]>(`
      SELECT gta.gametablearchetypeid AS archetypeId,
             gta.type                AS archetypeType,
             gta.tabletype           AS tableType,
             gta.maxplayers          AS tableSize,
             gta.buyin               AS buyIn,
             gta.hasvideo            AS hasVideo,
             gta.label               AS label,
             bv.smallblind           AS smallBlind,
             bv.bigblind             AS bigBlind,
             bv.ante                 AS ante,
             0                       AS chessClockSec
      FROM gametablearchetype gta
      JOIN blindlevel  bl ON bl.blindstructureid = gta.blindstructureid
      JOIN blindvalues bv ON bv.blindvaluesid    = bl.blindvaluesid
      WHERE gta.isvalid = 1
        AND gta.type != 0
        AND gta.tabletype = 0
      ORDER BY gta.maxplayers ASC, bv.bigblind ASC
    `);

    // Archétypes de JEUX (échecs = tabletype 10 ; belote 11 plus tard). Comme les SNG (pas de blinds),
    // mais le tabletype les distingue (le client route la vue par tableType). Publics (clientid NULL).
    const gameArchetypes = this.dataSource.query<SubscribableArchetypeDto[]>(`
      SELECT gta.gametablearchetypeid AS archetypeId,
             gta.type                AS archetypeType,
             gta.tabletype           AS tableType,
             gta.maxplayers          AS tableSize,
             gta.buyin               AS buyIn,
             gta.hasvideo            AS hasVideo,
             gta.label               AS label,
             0                       AS smallBlind,
             0                       AS bigBlind,
             0                       AS ante,
             gta.chessclocksec       AS chessClockSec
      FROM gametablearchetype gta
      WHERE gta.isvalid = 1
        AND gta.clientid IS NULL
        AND gta.type != 0
        AND gta.tabletype = 10
      ORDER BY gta.maxplayers ASC, gta.buyin ASC
    `);

    const [sng, cg, game] = await Promise.all([sngArchetypes, cgArchetypes, gameArchetypes]);
    return [...sng, ...cg, ...game];
  }
}
