import { Controller, Post, Body, Req, UseGuards, Sse, Query, HttpCode } from '@nestjs/common';
import { AuthService } from './auth.service';
import { DeviceChallengeDto, LoginDto, RefreshTokenDto } from './dto';
import { JwtAuthGuard } from './guard';
import { SuccessMessage } from './decorators';
import { getClientIp } from '../../common/network/client-ip';

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('login')
  @SuccessMessage('Login exitoso')
  login(@Body() dto: LoginDto, @Req() req: any) {
    return this.authService.login(dto, {
      user_agent: req.headers['user-agent'],
      ip: getClientIp(req) ?? undefined,
    });
  }

  // Reto que la app móvil firma con la llave del dispositivo antes del login o refresh
  @Post('device/challenge')
  @HttpCode(200)
  @SuccessMessage('Reto generado')
  deviceChallenge(@Body() dto: DeviceChallengeDto) {
    return this.authService.createChallenge(dto);
  }

  // Renueva el access token de una sesión móvil (refresh token + firma del dispositivo)
  @Post('refresh')
  @HttpCode(200)
  @SuccessMessage('Token renovado')
  refresh(@Body() dto: RefreshTokenDto, @Req() req: any) {
    return this.authService.refresh(dto, getClientIp(req));
  }

  @Sse('session-events')
  sessionEvents(@Query('token') token: string, @Req() req: any) {
    return this.authService.sessionEvents(token, getClientIp(req));
  }

  @UseGuards(JwtAuthGuard)
  @Post('logout')
  @SuccessMessage('Logout exitoso')
  logout(@Req() req: any) {
    return this.authService.logout(req.user);
  }
}
