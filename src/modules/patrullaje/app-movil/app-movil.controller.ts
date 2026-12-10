import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, Sse, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { FOTO_MAX_BYTES } from '../fotos.service';
import { CustomRoleGuard, JwtAuthGuard, ModuleKey } from '../../auth/guard';
import { CerrarDto } from '../dto';
import { AppMovilService } from './app-movil.service';
import { GpsDto, IniciarTurnoDto, PedirApoyoDto, RechazarDespachoDto, RegistrarMovilDto, ReportarIncidenciaDto, ReportarParadaDto, TripulacionDto } from './dto';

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

  /** Ruta de patrullaje del turno (inteligente o manual) de la móvil, con sus paradas. */
  @Get('ruta-patrullaje')
  rutaPatrullaje(@Req() req: any) {
    return this.app.rutaPatrullaje(req.user);
  }

  /** Cierra una parada de la ruta: área despejada (cumplida la permanencia) o novedad. */
  @Post('paradas/:id/reporte')
  @HttpCode(200)
  reportarParada(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReportarParadaDto, @Req() req: any) {
    return this.app.reportarParada(req.user, id, dto);
  }

  /** Ruta por calles hasta el despacho (desde lat,lng del celular, o la última posición del turno). */
  @Get('despachos/:id/ruta')
  ruta(@Param('id', ParseUUIDPipe) id: string, @Query('lat') lat: string, @Query('lng') lng: string, @Req() req: any) {
    return this.app.ruta(req.user, id, lat ? Number(lat) : undefined, lng ? Number(lng) : undefined);
  }

  /** Foto del despacho (multipart: campo "foto"; opcionales lat, lng y tomada en ISO). */
  @Post('despachos/:id/fotos')
  @UseInterceptors(FileInterceptor('foto', { limits: { fileSize: FOTO_MAX_BYTES, files: 1 } }))
  subirFoto(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() foto: Express.Multer.File,
    @Body() body: { lat?: string; lng?: string; tomada?: string },
    @Req() req: any,
  ) {
    const n = (v?: string) => (v != null && v !== '' ? Number(v) : undefined);
    return this.app.subirFoto(req.user, id, foto, { lat: n(body?.lat), lng: n(body?.lng), tomada: body?.tomada });
  }

  /** "Aceptar e ir" (dentro de los 15 s o después). */
  @Post('despachos/:id/aceptar')
  @HttpCode(200)
  aceptar(@Param('id', ParseUUIDPipe) id: string, @Req() req: any) {
    return this.app.aceptar(req.user, id);
  }

  /** "No puedo atender" con el motivo: el despacho vuelve a la central para reasignarlo. */
  @Post('despachos/:id/rechazar')
  @HttpCode(200)
  rechazar(@Param('id', ParseUUIDPipe) id: string, @Body() dto: RechazarDespachoDto, @Req() req: any) {
    return this.app.rechazar(req.user, id, dto);
  }

  @Post('apoyo')
  @HttpCode(200)
  apoyo(@Body() dto: PedirApoyoDto, @Req() req: any) {
    return this.app.pedirApoyo(req.user, dto);
  }

  @Post('reportes')
  @HttpCode(200)
  reportar(@Body() dto: ReportarIncidenciaDto, @Req() req: any) {
    return this.app.reportarIncidencia(req.user, dto);
  }

  @Get('mensajes')
  mensajes(@Req() req: any) {
    return this.app.mensajes(req.user);
  }

  @Post('mensajes/:id/leido')
  @HttpCode(200)
  leerMensaje(@Param('id', ParseUUIDPipe) id: string, @Req() req: any) {
    return this.app.leerMensaje(req.user, id);
  }

  @Get('resumen')
  resumen(@Req() req: any) {
    return this.app.resumenTurno(req.user);
  }

  @Post('turno/tripulacion')
  @HttpCode(200)
  tripulacion(@Body() dto: TripulacionDto, @Req() req: any) {
    return this.app.tripulacion(req.user, dto);
  }

  /** Indicaciones paso a paso hasta la siguiente parada. */
  @Get('ruta-patrullaje/pasos')
  pasosPatrullaje(@Query('lat') lat: string, @Query('lng') lng: string, @Req() req: any) {
    return this.app.pasosPatrullaje(req.user, lat ? Number(lat) : undefined, lng ? Number(lng) : undefined);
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
