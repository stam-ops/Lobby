import { ApiProperty } from '@nestjs/swagger';

/**
 * Détails d'un DÉFI d'échecs privé (par tableId), pour la popup de confirmation côté invité AVANT
 * d'accepter : adversaire (= propriétaire du défi), buy-in, cadence et Elo de l'adversaire.
 * Renvoyé par GET /lobby/chess-challenge/:tableId (null si la table n'existe pas).
 */
export class ChessChallengeInfoDto {
  @ApiProperty({ example: 42, description: 'gametable.gametableid' })
  tableId: number;

  @ApiProperty({ example: 1001, description: 'Propriétaire du défi = adversaire de l\'invité (gametable.ownerplayerid)' })
  ownerId: number;

  @ApiProperty({ example: 'Alice', description: 'Pseudo de l\'adversaire (playerinfos.screenname)' })
  ownerName: string;

  @ApiProperty({ example: 3, description: 'Avatar de l\'adversaire (playerinfos.avatarid ; 100 = photo FB)' })
  ownerAvatar: number;

  @ApiProperty({ example: 0, description: 'Sexe de l\'adversaire (0=homme, 1=femme)' })
  ownerSex: number;

  @ApiProperty({ example: 1240, description: 'Note Elo échecs de l\'adversaire (playeraccount.chesselo ; 0 si inconnue)' })
  ownerElo: number;

  @ApiProperty({ example: 500, description: 'Mise à engager par l\'invité (gametablearchetype.buyin)' })
  buyIn: number;

  @ApiProperty({ example: 180, description: 'Budget horloge par camp en secondes (gametablearchetype.chessclocksec ; 0 = sans horloge)' })
  chessClockSec: number;

  @ApiProperty({ example: false, description: 'true = partie AJOURNÉE (reprise, déjà payée) → pas de popup buy-in' })
  adjourned: boolean;

  @ApiProperty({ example: true, description: 'true = défi joignable 1re fois (chess, non lancé, en souscription, non ajourné) → popup de validation du buy-in' })
  joinable: boolean;
}
