import {
  Body, Controller, DefaultValuePipe, Get, Param, ParseIntPipe, Put, Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SocialAdminService } from './social-admin.service';
import { SocialService } from './social.service';
import { CampokeListDto, FriendRelationListDto } from './dto/campoke.dto';
import { GameSettingsDto } from './dto/game-settings.dto';
import { Auth, Roles } from '../auth/auth.decorator';

const intOpt = (v?: string): number | undefined => {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isInteger(n) ? n : undefined;
};

@ApiTags('Social (backoffice)')
@Auth('admin')
@ApiBearerAuth()
@Controller('admin')
export class SocialAdminController {
  constructor(
    private readonly socialAdmin: SocialAdminService,
    private readonly social: SocialService,
  ) {}

  // ── Réglages de jeu d'un joueur (familles + verrou échecs) ──────────────────────────────────────

  @Get('game-settings/:playerId')
  @Roles('admin')
  @ApiOperation({ summary: 'Familles de jeux activées + verrou « échecs uniquement » d\'un joueur' })
  @ApiResponse({ status: 200, type: GameSettingsDto })
  getGameSettings(@Param('playerId', ParseIntPipe) playerId: number) {
    return this.social.getGameSettings(playerId);
  }

  @Put('game-families/:playerId')
  @Roles('admin')
  @ApiOperation({ summary: 'Activer/désactiver poker & échecs (refusé pour le poker si verrouillé)' })
  @ApiResponse({ status: 200, type: GameSettingsDto })
  setGameFamilies(
    @Param('playerId', ParseIntPipe) playerId: number,
    @Body() body: { poker?: boolean; chess?: boolean },
  ) {
    return this.social.adminSetGameFamilies(playerId, !!body?.poker, !!body?.chess);
  }

  @Put('chess-lock/:playerId')
  @Roles('admin')
  @ApiOperation({
    summary: 'Verrou « échecs uniquement » : le backend ignore toute activation poker du client',
  })
  @ApiResponse({ status: 200, type: GameSettingsDto })
  setChessLock(
    @Param('playerId', ParseIntPipe) playerId: number,
    @Body() body: { locked?: boolean },
  ) {
    return this.social.setChessOnlyLock(playerId, !!body?.locked);
  }

  @Get('campokes')
  @ApiOperation({ summary: 'Campokes envoyés entre joueurs' })
  @ApiQuery({ name: 'search', required: false, description: 'pseudo ou playerId (émetteur ou destinataire)' })
  @ApiQuery({ name: 'type', required: false, description: 'CampokeInvitationType' })
  @ApiResponse({ status: 200, type: CampokeListDto })
  campokes(
    @Query('search', new DefaultValuePipe('')) search: string,
    @Query('type') type: string,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @Query('offset', new DefaultValuePipe(0), ParseIntPipe) offset: number,
  ) {
    return this.socialAdmin.campokes(search.trim(), intOpt(type), Math.min(limit, 200), offset);
  }

  @Get('friend-relations')
  @ApiOperation({ summary: 'Relations d\'amitié entre joueurs' })
  @ApiQuery({ name: 'search', required: false, description: 'pseudo ou playerId (invitant ou invité)' })
  @ApiQuery({ name: 'state', required: false, description: 'FriendRelationState' })
  @ApiResponse({ status: 200, type: FriendRelationListDto })
  friendRelations(
    @Query('search', new DefaultValuePipe('')) search: string,
    @Query('state') state: string,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @Query('offset', new DefaultValuePipe(0), ParseIntPipe) offset: number,
  ) {
    return this.socialAdmin.friendRelations(search.trim(), intOpt(state), Math.min(limit, 200), offset);
  }
}
