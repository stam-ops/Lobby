import { ApiProperty } from '@nestjs/swagger';

/**
 * Familles de jeux activées par le joueur (filtre d'affichage des offres du lobby), persistées sur le
 * compte via le bitmask playeraccount.enabledgames (bit0=poker, bit1=échecs ; bit2=belote plus tard).
 * Au moins une famille doit rester active (garanti côté serveur par setGameFamilies).
 */
export class GameFamiliesDto {
  @ApiProperty({ example: true, description: 'Offres poker visibles dans le lobby' })
  poker: boolean;

  @ApiProperty({ example: true, description: 'Offres échecs visibles dans le lobby' })
  chess: boolean;

  @ApiProperty({
    example: false,
    description: 'Verrou admin « échecs uniquement » : si vrai, le client doit masquer les options '
      + "d'activation du poker (toute activation serait de toute façon ignorée par le serveur).",
  })
  chessOnlyLocked: boolean;
}
