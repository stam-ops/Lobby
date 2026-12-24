import { ApiProperty } from '@nestjs/swagger';

/**
 * Réglages de jeu d'un joueur côté backoffice : familles activées (bitmask enabledgames) + verrou
 * admin « échecs uniquement » (chessonlylocked).
 */
export class GameSettingsDto {
  @ApiProperty({ description: 'Offres poker visibles dans le lobby (bit0 de enabledgames)' })
  poker: boolean;

  @ApiProperty({ description: 'Offres échecs visibles dans le lobby (bit1 de enabledgames)' })
  chess: boolean;

  @ApiProperty({
    description: 'Verrou admin : si vrai, le backend ignore toute activation poker venue du client',
  })
  chessOnlyLocked: boolean;
}
