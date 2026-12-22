import { ApiProperty } from '@nestjs/swagger';

/** Résultat de GameTable.getCGTables() — GameTable_LobbyCGTableRow */
export class CgTableDto {
  @ApiProperty({ example: 42, description: 'gametable.gametableid' })
  tableId: number;

  @ApiProperty({ example: 'NL Hold\'em 1/2', description: 'gametablearchetype.label' })
  label: string;

  @ApiProperty({ example: 2 })
  minPlayers: number;

  @ApiProperty({ example: 9 })
  maxPlayers: number;

  @ApiProperty({ example: 100, description: 'blindvalues.smallblind en centimes' })
  smallBlind: number;

  @ApiProperty({ example: 200, description: 'blindvalues.bigblind en centimes' })
  bigBlind: number;

  @ApiProperty({ example: 0, description: '0=réel, 1=fictif' })
  moneyType: number;

  @ApiProperty({ example: 1, description: '0=Hold\'em, 1=Omaha' })
  gameType: number;

  @ApiProperty({ example: 0, description: '0=NL, 1=PL, 2=L' })
  limitType: number;

  @ApiProperty({ example: 0, description: '0=pas de vidéo, 1=vidéo' })
  hasVideo: number;

  @ApiProperty({ example: 5, description: 'gametable.playerscount' })
  nbPlayers: number;

  @ApiProperty({ example: 0, required: false, description: 'gametable.tabletype (0=cash, 10=duel échecs privé) — présent pour les tables privées du joueur, sert à distinguer un duel d\'échecs (10) d\'une table poker privée côté client' })
  tableType?: number;

  @ApiProperty({ example: 50000, required: false, description: 'gametablearchetype.buyin — présent pour les tables privées (affichage de la mise d\'un duel d\'échecs qui n\'a pas de blinds)' })
  buyIn?: number;

  @ApiProperty({ example: 1, required: false, description: 'gametable.gamestate (0=idle/ajourné, 1=subscription/en attente, 2=running/en cours) — distingue, pour un duel d\'échecs, une partie à rejoindre d\'une partie en cours à rouvrir' })
  gameState?: number;

  @ApiProperty({ example: false, required: false, description: 'true si une partie d\'échecs privée est AJOURNÉE (mise en pause, ligne chessadjournedgame présente) → carte lobby « reprendre » au lieu de « rejoindre »' })
  adjourned?: boolean;

  @ApiProperty({ example: 'Alice', required: false, description: 'playerinfos.screenname de l\'ADVERSAIRE assis (duel d\'échecs) — la carte lobby d\'un duel en cours affiche « ♟️ <adversaire> ». NULL tant que l\'invité n\'est pas assis (duel en attente).' })
  opponentName?: string;

  @ApiProperty({ example: 123, required: false, description: 'playerid de l\'ADVERSAIRE assis (duel d\'échecs) — permet de rattacher un duel ajourné à un ami précis (menu Amis → « Reprendre une partie d\'échecs »). NULL tant que l\'invité n\'est pas assis.' })
  opponentId?: number;
}
