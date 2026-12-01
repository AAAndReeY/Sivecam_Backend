import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, Sse, UseGuards } from '@nestjs/common';
import { CustomRoleGuard, JwtAuthGuard, ModuleKey } from '../../auth/guard';
import { CerrarDto } from '../dto';
import { AppMovilService } from './app-movil.service';
import { GpsDto, IniciarTurnoDto, RegistrarMovilDto } from './dto';

/**
 * App de la móvil (APP_DESPACHO): turno, GPS, despachos y canal en vivo.
 * Permiso: módulo 'app-movil' (rol de los serenos que manejan la móvil). Todo va con el token en el encabezado.
 */
@UseGuards(JwtAuthGuard, CustomRoleGuard)
@ModuleKey('app-movil')
@Controller('app-movil')
export class AppMovilController {
  constructor(private readonly app: AppMovilService) {}

  @Get('moviles')
  moviles() {
    return this.app.movilesParaElegir();
  }

  /** La móvil no está en la lista (no tiene radio): el sereno la registra con su código para que la central la vea. */
  @Post('moviles')
  registrarMovil(@Body() dto: RegistrarMovilDto, @Req() req: any) {
    return this.app.registrarMovil(req.user, dto);
  }

  @Get('turno')
  turno(@Req() req: any) {
    return this.app.turnoActual(req.user);
  }

  @Post('turno')
  iniciarTurno(@Body() dto: IniciarTurnoDto, @Req() req: any) {
    return this.app.iniciarTurno(req.user, dto);
  }

  @Delete('turno')
  terminarTurno(@Req() req: any) {
    return this.app.terminarTurno(req.user);
  }

  @Post('gps')
  @HttpCode(200)
  gps(@Body() dto: GpsDto, @Req() req: any) {
    return this.app.gps(req.user, dto);
  }

  @Get('despacho')
  despacho(@Req() req: any) {
    return this.app.despachoActivo(req.user);
  }

  @Post('despachos/:id/en-camino')
  @HttpCode(200)
  enCamino(@Param('id', ParseUUIDPipe) id: string, @Req() req: any) {
    return this.app.enCamino(req.user, id);
  }

  @Post('despachos/:id/llegada')
  @HttpCode(200)
  llegada(@Param('id', ParseUUIDPipe) id: string, @Req() req: any) {
    return this.app.llegada(req.user, id);
  }

  @Post('despachos/:id/cerrar')
  @HttpCode(200)
  cerrar(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CerrarDto, @Req() req: any) {
    return this.app.cerrar(req.user, id, dto);
  }

  /** Canal en vivo: eventos "despacho" (nuevo o con cambio de estado), "turno-terminado", "sin-turno" y "ping". */
  @Sse('eventos')
  eventos(@Req() req: any) {
    return this.app.eventos(req.user);
  }
}
