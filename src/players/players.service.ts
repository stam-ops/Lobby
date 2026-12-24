import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { PlayerDetailDto, PlayerListDto, PlayerRowDto } from './dto/player-row.dto';
import { DayCountDto } from './dto/day-count.dto';
import { BanType } from './dto/ban.dto';
import { BlacklistService } from './blacklist.service';

/** Type de compte manipulé par le backoffice (dérivé de accounttype). */
export type PlayerType = 'normal' | 'vip' | 'modo';

/** Paramètres de la liste joueurs (objet plutôt que 10 arguments positionnels). */
export interface PlayerListParams {
  search: string;
  type?: PlayerType;
  removed?: 'active' | 'removed';
  os?: number;
  signInMethod?: number;
  appVersion?: number;
  sponsorCode?: string;
  /** Parrain : pseudo, playerId ou code de parrainage du parrain. */
  sponsor?: string;
  /** 'sponsored' = a un parrain ; 'sponsors' = a au moins un filleul. */
  relation?: 'sponsored' | 'sponsors';
  /** Préférences in-app : 'on' = au moins perso OU général active ; 'off' = aucune. */
  notif?: 'on' | 'off';
  /** Autorisation OS (playerinfos.notifosgranted) reportée par le client : accordée / refusée. */
  notifOs?: 'granted' | 'denied';
  sortBy?: 'creation' | 'solde' | 'cams' | 'filleuls';
  sortDir: 'asc' | 'desc';
  limit: number;
  offset: number;
}

/**
 * Conversion robuste vers boolean. mysql2 peut renvoyer un EXISTS/tinyint sous forme de nombre
 * (0/1) OU de chaîne ("0"/"1") selon les cas → `!!"0"` vaudrait `true` (piège). On teste la valeur.
 */
const toBool = (v: unknown): boolean => v === true || v === 1 || v === '1' || Number(v) === 1;

/**
 * Liste des joueurs + actions de bannissement pour le backoffice.
 *
 * Tables (toutes dans maindb, cf. Bdd/.../BannedPlayer.java & BlackList.java) :
 *  - site : `blacklist` (colonne playerid, PAS de endts → pas de déban).
 *  - chat : `bannedplayer`, endts=0 = actif, moderatorid = auteur.
 *  - cam  : `bannedcamall`, endts=0 = actif, moderatorid = auteur.
 */
@Injectable()
export class PlayersService {
  private readonly logger = new Logger(PlayersService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly blacklist: BlacklistService,
  ) {}

  /** Valeurs distinctes d'appversion présentes en base, pour alimenter le filtre déroulant. */
  async filterOptions(): Promise<{ appVersions: number[] }> {
    const rows = await this.dataSource.query<{ v: number }[]>(
      'SELECT DISTINCT appversion AS v FROM playerinfos WHERE appversion IS NOT NULL ORDER BY v DESC',
    );
    return { appVersions: rows.map((r) => Number(r.v)) };
  }

  async list(params: PlayerListParams): Promise<PlayerListDto> {
    const {
      search, type, removed, os, signInMethod, appVersion, sponsorCode, sponsor, relation, notif,
      notifOs, sortBy, sortDir, limit, offset,
    } = params;
    const like = `%${search}%`;
    const searchId = /^\d+$/.test(search) ? Number(search) : -1;
    const conds: string[] = [];
    const whereArgs: (string | number)[] = [];
    if (search) {
      conds.push('(pi.screenname LIKE ? OR pi.email LIKE ? OR p.playerid = ?)');
      whereArgs.push(like, like, searchId);
    }
    if (type === 'normal') conds.push('p.accounttype = 0');
    else if (type === 'vip') conds.push('p.accounttype = 1');
    else if (type === 'modo') conds.push('p.accounttype >= 2');
    if (removed === 'active') conds.push('p.toremove = 0');
    else if (removed === 'removed') conds.push('p.toremove = 1');
    if (os != null) { conds.push('pi.os = ?'); whereArgs.push(os); }
    if (signInMethod != null) { conds.push('pi.signinmethod = ?'); whereArgs.push(signInMethod); }
    if (appVersion != null) { conds.push('pi.appversion = ?'); whereArgs.push(appVersion); }
    if (sponsorCode) { conds.push('p.sponsorcode = ?'); whereArgs.push(sponsorCode); }
    if (sponsor) {
      // Filleuls d'un parrain : EXISTS plutôt qu'un JOIN, pour ne pas dupliquer les lignes si un
      // joueur a plusieurs entrées `sponsor`. Le parrain est désigné par son id, pseudo ou code.
      const sponsorId = /^\d+$/.test(sponsor) ? Number(sponsor) : -1;
      conds.push(`EXISTS (
        SELECT 1 FROM sponsor s
        JOIN player sp2 ON sp2.playerid = s.playeridfrom
        LEFT JOIN playerinfos spi ON spi.playerid = s.playeridfrom
        WHERE s.playeridto = p.playerid
          AND (s.playeridfrom = ? OR sp2.sponsorcode = ? OR spi.screenname LIKE ?)
      )`);
      whereArgs.push(sponsorId, sponsor, `%${sponsor}%`);
    }
    // sponsor.playeridto = filleul, sponsor.playeridfrom = parrain.
    if (relation === 'sponsored') {
      conds.push('EXISTS (SELECT 1 FROM sponsor s WHERE s.playeridto = p.playerid)');
    } else if (relation === 'sponsors') {
      conds.push('EXISTS (SELECT 1 FROM sponsor s WHERE s.playeridfrom = p.playerid)');
    }
    // Notifications système : « activées » = au moins l'une des deux à 1. COALESCE pour traiter
    // un NULL éventuel comme « désactivé ».
    if (notif === 'on') {
      conds.push('(COALESCE(pi.notifgeneral, 0) = 1 OR COALESCE(pi.notifperso, 0) = 1)');
    } else if (notif === 'off') {
      conds.push('(COALESCE(pi.notifgeneral, 0) = 0 AND COALESCE(pi.notifperso, 0) = 0)');
    }
    // Autorisation système (OS) reportée par le client.
    if (notifOs === 'granted') conds.push('pi.notifosgranted = 1');
    else if (notifOs === 'denied') conds.push('pi.notifosgranted = 0');
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

    // ORDER BY sécurisé (whitelist) : défaut = plus récents.
    const dir = sortDir === 'asc' ? 'ASC' : 'DESC';
    let orderBy = 'p.playerid DESC';
    if (sortBy === 'creation') orderBy = `p.creationts ${dir}`;
    else if (sortBy === 'solde') orderBy = `(COALESCE(pa.amount, 0) + COALESCE(pa.amountbonus, 0)) ${dir}`;
    else if (sortBy === 'cams') orderBy = `COALESCE(pa.cams, 0) ${dir}`;
    else if (sortBy === 'filleuls') orderBy = `filleulCount ${dir}`;
    // Le filtre « a des filleuls » se lit naturellement classé par nombre de filleuls décroissant.
    else if (relation === 'sponsors') orderBy = 'filleulCount DESC';

    const items = await this.dataSource.query<PlayerRowDto[]>(
      `
      SELECT p.playerid AS playerId, pi.screenname AS screenName, p.accounttype AS accountType,
             p.creationts AS creationTs, p.endvipts AS endVipTs, p.toremove AS toRemove,
             p.sponsorcode AS sponsorCode,
             (COALESCE(pa.amount, 0) + COALESCE(pa.amountbonus, 0)) AS solde, COALESCE(pa.cams, 0) AS cams,
             pi.notifgeneral AS notifGeneral, pi.notifperso AS notifPerso,
             pi.notifosgranted AS notifOsGranted,
             (SELECT COUNT(*) FROM sponsor s WHERE s.playeridfrom = p.playerid) AS filleulCount,
             (SELECT s.playeridfrom FROM sponsor s WHERE s.playeridto = p.playerid LIMIT 1) AS sponsorPlayerId,
             (SELECT spi.screenname FROM sponsor s JOIN playerinfos spi ON spi.playerid = s.playeridfrom
               WHERE s.playeridto = p.playerid LIMIT 1) AS sponsorScreenName,
             EXISTS(SELECT 1 FROM blacklist b WHERE b.playerid = p.playerid) AS siteBanned
      FROM player p
      JOIN playerinfos pi ON pi.playerid = p.playerid
      LEFT JOIN playeraccount pa ON pa.playerid = p.playerid
      ${where}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
      `,
      [...whereArgs, limit, offset],
    );

    const totalRow = await this.dataSource.query<{ total: number }[]>(
      `SELECT COUNT(*) AS total FROM player p JOIN playerinfos pi ON pi.playerid = p.playerid ${where}`,
      whereArgs,
    );

    // MySQL renvoie EXISTS/tinyint en 0/1 (nombre OU chaîne) → conversion robuste.
    for (const it of items) {
      it.siteBanned = toBool(it.siteBanned);
      it.toRemove = toBool(it.toRemove);
      it.solde = Number(it.solde);
      it.cams = Number(it.cams);
      it.filleulCount = Number(it.filleulCount);
      it.sponsorPlayerId = it.sponsorPlayerId == null ? null : Number(it.sponsorPlayerId);
    }

    return { items, total: totalRow[0]?.total ?? 0 };
  }

  async detail(playerId: number): Promise<PlayerDetailDto> {
    const rows = await this.dataSource.query<PlayerDetailDto[]>(
      `
      SELECT p.playerid AS playerId, pi.screenname AS screenName, p.accounttype AS accountType,
             p.creationts AS creationTs, p.endvipts AS endVipTs, p.toremove AS toRemove,
             p.sponsorcode AS sponsorCode,
             sp.playeridfrom AS sponsorPlayerId, psp.screenname AS sponsorScreenName,
             pi.email AS email, pi.firstname AS firstName, pi.lastname AS lastName,
             pi.sex AS sex, pi.birthdate AS birthdate, pi.signinmethod AS signInMethod,
             pi.fbuid AS fbUid, pi.os AS os, pi.langid AS langId, pi.appversion AS appVersion,
             pi.tokenfb AS tokenFb, pi.tokenios AS tokenIos,
             pi.lastrate AS lastRate, pi.lastopinion AS lastOpinion,
             pi.notifgeneral AS notifGeneral, pi.notifperso AS notifPerso,
             pi.notifosgranted AS notifOsGranted,
             pa.enabledgames AS enabledGames, COALESCE(pa.chessonlylocked, 0) AS chessOnlyLocked,
             pa.amount AS amount, pa.amountbonus AS amountBonus, COALESCE(pa.cams, 0) AS cams,
             EXISTS(SELECT 1 FROM blacklist b WHERE b.playerid = p.playerid)                                        AS siteBanned,
             EXISTS(SELECT 1 FROM bannedplayer bp WHERE bp.playerid = p.playerid AND (bp.endts = 0 OR bp.endts IS NULL)) AS chatBanned,
             EXISTS(SELECT 1 FROM bannedcamall bc WHERE bc.playerid = p.playerid AND (bc.endts = 0 OR bc.endts IS NULL)) AS camBanned
      FROM player p
      JOIN playerinfos pi ON pi.playerid = p.playerid
      LEFT JOIN playeraccount pa ON pa.playerid = p.playerid
      -- Parrain : sponsor.playeridfrom pour la ligne où le joueur est le filleul (playeridto).
      LEFT JOIN sponsor sp ON sp.playeridto = p.playerid
      LEFT JOIN playerinfos psp ON psp.playerid = sp.playeridfrom
      WHERE p.playerid = ?
      `,
      [playerId],
    );
    if (!rows.length) throw new NotFoundException(`Joueur ${playerId} introuvable`);
    const r = rows[0];
    r.toRemove = toBool(r.toRemove);
    r.siteBanned = toBool(r.siteBanned);
    r.chatBanned = toBool(r.chatBanned);
    r.camBanned = toBool(r.camBanned);
    // Familles de jeux (bitmask enabledgames, défaut 3 = poker + échecs si pas de ligne playeraccount).
    const mask = (r as unknown as { enabledGames: number | null }).enabledGames;
    const games = mask == null ? 3 : Number(mask);
    r.pokerEnabled = (games & 1) !== 0;
    r.chessEnabled = (games & 2) !== 0;
    r.chessOnlyLocked = toBool(r.chessOnlyLocked);
    return r;
  }

  /**
   * Modifie MANUELLEMENT le solde de jetons d'un joueur (playeraccount.amount).
   *
   * ⚠️ Écriture directe, hors du flux de jeu : elle contourne toute la comptabilité normale
   * (débits de buy-in, gains, bonus). À réserver aux corrections d'exploitation. On journalise
   * l'ancien et le nouveau solde avec l'admin auteur — c'est la seule trace de l'opération.
   */
  async setBalance(playerId: number, amount: number, adminId: number, adminEmail?: string): Promise<void> {
    if (!Number.isInteger(amount) || amount < 0) {
      throw new BadRequestException('Le solde doit être un entier positif ou nul.');
    }
    const [row] = await this.dataSource.query<{ amount: number }[]>(
      'SELECT amount FROM playeraccount WHERE playerid = ?',
      [playerId],
    );
    if (!row) {
      // Pas de ligne playeraccount : on ne l'invente pas (colonnes/contraintes inconnues du flux
      // de création). L'admin saura que ce joueur n'a jamais eu de compte de jetons.
      throw new NotFoundException(
        `Le joueur ${playerId} n'a pas de compte de jetons : impossible de fixer son solde.`,
      );
    }
    const before = Number(row.amount);
    await this.dataSource.query(
      'UPDATE playeraccount SET amount = ? WHERE playerid = ?',
      [amount, playerId],
    );
    this.logger.warn(
      `[SOLDE] Modification manuelle du solde du joueur ${playerId} : ${before} -> ${amount} `
      + `par admin ${adminId}${adminEmail ? ` (${adminEmail})` : ''}`,
    );
  }

  /** Applique un ban. Idempotent (no-op si déjà actif). moderatorId = backofficeuserid. */
  async ban(playerId: number, type: BanType, moderatorId: number): Promise<void> {
    switch (type) {
      case 'site':
        // Ban site = entrée blacklist sur le playerid (délégué au propriétaire de la table).
        await this.blacklist.add({ playerId });
        return;
      case 'chat': {
        const active = await this.dataSource.query(
          `SELECT 1 FROM bannedplayer WHERE playerid = ? AND endts = 0 LIMIT 1`, [playerId]);
        if (!active.length) {
          await this.dataSource.query(
            `INSERT INTO bannedplayer (playerid, moderatorid) VALUES (?, ?)`, [playerId, moderatorId]);
        }
        return;
      }
      case 'cam': {
        const active = await this.dataSource.query(
          `SELECT 1 FROM bannedcamall WHERE playerid = ? AND endts = 0 LIMIT 1`, [playerId]);
        if (!active.length) {
          await this.dataSource.query(
            `INSERT INTO bannedcamall (playerid, moderatorid) VALUES (?, ?)`, [playerId, moderatorId]);
        }
        return;
      }
    }
  }

  /** Nombre de connexions par jour d'un joueur (via ses sessions), sur `days` jours. */
  async connectionsPerDay(playerId: number, days: number): Promise<DayCountDto[]> {
    const span = days - 1; // validé côté contrôleur (7/30/90) → inline sûr
    const rows = await this.dataSource.query<DayCountDto[]>(
      `SELECT DATE_FORMAT(c.startts, '%Y-%m-%d') AS day, COUNT(*) AS count
       FROM connection c
       JOIN playersession ps ON ps.playersessionid = c.playersessionid
       WHERE ps.playerid = ? AND c.startts >= CURDATE() - INTERVAL ${span} DAY
       GROUP BY day ORDER BY day`,
      [playerId],
    );
    return rows.map((r) => ({ day: r.day, count: Number(r.count) }));
  }

  /**
   * Change le type d'un joueur (accounttype). VIP exige une date de fin (endvipts).
   *  - normal → accounttype 0 ; modo → accounttype 2 ; vip → accounttype 1 + endvipts.
   */
  async setType(playerId: number, type: PlayerType, endVipTs?: string): Promise<void> {
    switch (type) {
      case 'normal':
        await this.dataSource.query('UPDATE player SET accounttype = 0 WHERE playerid = ?', [playerId]);
        return;
      case 'modo':
        await this.dataSource.query('UPDATE player SET accounttype = 2 WHERE playerid = ?', [playerId]);
        return;
      case 'vip':
        if (!endVipTs) throw new BadRequestException('Date de fin VIP requise');
        await this.dataSource.query(
          'UPDATE player SET accounttype = 1, endvipts = ? WHERE playerid = ?', [endVipTs, playerId]);
        return;
    }
  }

  /** Lève un ban. chat/cam → endts ; site → suppression de l'entrée blacklist du joueur. */
  async unban(playerId: number, type: BanType): Promise<void> {
    switch (type) {
      case 'chat':
        await this.dataSource.query(
          `UPDATE bannedplayer SET endts = CURRENT_TIMESTAMP WHERE playerid = ? AND endts = 0`, [playerId]);
        return;
      case 'cam':
        await this.dataSource.query(
          `UPDATE bannedcamall SET endts = CURRENT_TIMESTAMP WHERE playerid = ? AND endts = 0`, [playerId]);
        return;
      case 'site':
        await this.blacklist.remove({ playerId });
        return;
    }
  }
}
