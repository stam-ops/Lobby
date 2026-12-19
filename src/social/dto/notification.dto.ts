import { ApiProperty } from '@nestjs/swagger';

export class NotificationDto {
  @ApiProperty({ example: 301, description: 'notification.notificationid' })
  notificationId: number;

  @ApiProperty({ example: 5, description: 'notification.notificationtype' })
  notificationType: number;

  @ApiProperty({ example: 0, description: '0=non lu, 1=lu' })
  isRead: number;

  @ApiProperty({ example: 0, description: '0=non consommé, 1=consommé' })
  isConsumed: number;

  @ApiProperty({ required: false, description: "Autre joueur de la relation (demandes d'ami) — null sinon" })
  fromPlayerId?: number;

  @ApiProperty({ required: false, description: "Pseudo de l'autre joueur (demandes d'ami / campoke)" })
  fromScreenName?: string;

  @ApiProperty({ required: false, description: 'Texte du campoke (notif campokeReceived)' })
  campokeMessage?: string;

  @ApiProperty({ required: false, description: 'Type d\'invitation campoke (CampokeInvitationType)' })
  inviteType?: number;

  @ApiProperty({ required: false, description: 'Table à rejoindre (campoke invitePrivateCash/inviteCash)' })
  gameTableId?: number;

  @ApiProperty({ required: false, description: 'Type de la table invitée (gametable.tabletype ; 10 = échecs) — null si pas une invitation table' })
  tableType?: number;

  @ApiProperty({ required: false, description: '1 = la table échecs invitée est ajournée (reprise) → RESUME ; 0 = invitation normale → ACCEPT' })
  adjourned?: number;

  @ApiProperty({ required: false, description: 'Type de bonus réclamable (bonus.bonustype, cf. BonusType) — null si pas un bonus' })
  bonusType?: number;

  // Notifs de résultat de tournoi (type 13) / SNG (type 14) — null sinon.
  @ApiProperty({ required: false, description: 'Libellé du tournoi/SNG (notif résultat 13/14)' })
  resultLabel?: string;

  @ApiProperty({ required: false, description: 'Rang final du joueur (notif résultat 13/14)' })
  resultRank?: number;

  @ApiProperty({ required: false, description: 'Gain remporté (notif résultat 13/14)' })
  resultPrize?: number;

  @ApiProperty({ required: false, description: 'Nombre de joueurs (notif résultat 13/14)' })
  resultNbPlayers?: number;

  // Notif chanceLink (type 23) — rendus seulement au joueur lui-même (session = :playerId), null sinon.
  @ApiProperty({ required: false, example: '123456', description: 'Code de liaison au Chance-o-mètre (notif 23)' })
  chanceCode?: string;

  @ApiProperty({ required: false, description: 'Fin de validité du code, ISO 8601 (notif 23)' })
  chanceExpiresTs?: string;
}
