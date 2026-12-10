import { BadRequestException, ConflictException, Injectable, MessageEvent, NotFoundException } from '@nestjs/common';
import { Observable, of } from 'rxjs';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { DespachoService } from '../despacho.service';
import { CerrarDto } from '../dto';
import { enlacesNavegacion, haversineM, kmDeRecorrido, rutaConPasos, rutaPorCalles } from '../geo.util';
import { MovilesService, PREFIJO_SIN_RADIO } from '../moviles.service';
import { AppEventosService } from './app-eventos.service';
import { GpsDto, IniciarTurnoDto, PedirApoyoDto, RechazarDespachoDto, RegistrarMovilDto, ReportarIncidenciaDto, ReportarParadaDto, TripulacionDto } from './dto';
import { MOTIVOS_RECHAZO, MotivoRechazo, TIPOS_NOVEDAD, TIPOS_REPORTE, TipoNovedad, TipoReporte } from '../novedades';
import { despachoParaApp } from './formato';
import { FotosDespachoService } from '../fotos.service';
import { RADIO_VISITA_M } from '../patrullaje.service';
import { turnoActual } from '../turnos.util';

// Recorrido: se guarda un punto cada 10 s o cada 25 m (lo que pase primero), no cada lectura del GPS.
const GUARDAR_CADA_MS = 10_000;
const GUARDAR_CADA_M = 25;
// Lecturas con peor precisión que esto no mueven la móvil en el mapa ni se guardan
const PRECISION_MAX_M = 150;
// Llegada automática con el GPS del celular: solo con lecturas de esta precisión o mejor (evita falsas llegadas)
const PRECISION_LLEGADA_M = 50;
// Parada de la ruta: si se aleja más que esto antes de cumplir la permanencia, la cuenta empieza de nuevo
const SALIDA_PARADA_M = 250;
// Margen al validar "área despejada" (el reloj del celular y la latencia)
const MARGEN_PERMANENCIA_S = 15;
// Se aceptan puntos guardados sin señal de hasta 24 h atrás; un reloj adelantado hasta 2 min
const ANTIGUEDAD_MAX_MS = 24 * 3600 * 1000;
const FUTURO_MAX_MS = 2 * 60 * 1000;

type Usuario = { user_id: string; username: string };

/**
 * App de la móvil (APP_DESPACHO). El celular o la pantalla no es otra unidad: el sereno la vincula a la móvil
 * que maneja este turno, su GPS se suma al de la radio y recibe los despachos de esa móvil.
 */
@Injectable()
export class AppMovilService {
  // id del vínculo -> último punto guardado (para no guardar cada lectura)
  private ultimoGuardado = new Map<string, { t: number; lat: number; lng: number }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly moviles: MovilesService,
    private readonly despacho: DespachoService,
    private readonly canal: AppEventosService,
    private readonly fotos: FotosDespachoService,
  ) {}

  // ─── Turno: vínculo celular -> móvil ──────────────────────────────────────
  /** Móviles que el sereno puede elegir al empezar el turno. */
  async movilesParaElegir() {
    const lista = await this.moviles.listar();
    return lista
      .map((m) => ({
        issi: m.issi,
        codigo: m.codigo,
        subtipo: m.subtipo,
        jurisdiccion: m.jurisdiccion?.nombre ?? null,
        en_linea: m.en_linea,
        fuera_servicio: m.fuera_servicio,
        // Otro celular ya está vinculado a esta móvil
        app_usuario: m.app?.usuario ?? null,
      }))
      .sort((a, b) => a.codigo.localeCompare(b.codigo, 'es', { numeric: true }));
  }

  /**
   * Móvil que no aparece en la lista porque no tiene radio TETRA: se registra como "APP-<código>" en las
   * asignaciones locales y desde ahí es una móvil más (mapa, sugerencias y despachos con el GPS del celular).
   * Si ya existe una móvil con ese código (con o sin radio) se devuelve esa, para no duplicarla.
   */
  async registrarMovil(user: Usuario, dto: RegistrarMovilDto) {
    const codigo = dto.codigo.trim().toUpperCase().replace(/\s+/g, ' ');
    const clave = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!clave(codigo)) throw new BadRequestException('Escribe el código de la móvil');
    const existente = (await this.movilesParaElegir()).find((m) => clave(m.codigo) === clave(codigo));
    if (existente) return { movil: existente, creada: false };

    const issi = (PREFIJO_SIN_RADIO + codigo.replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '')).slice(0, 40);
    const previa = await this.prisma.radioAssignment.findUnique({ where: { issi } });
    if (previa && previa.unit_kind === 'A_PIE') throw new ConflictException('Ese código ya está usado por personal a pie');
    await this.prisma.radioAssignment.upsert({
      where: { issi },
      create: {
        issi,
        unit_code: codigo,
        unit_kind: dto.tipo,
        plate: dto.placa?.trim().toUpperCase() || null,
        notes: `Registrada desde la app por ${user.username}`,
        updated_by: user.username,
      },
      update: { unit_code: codigo, unit_kind: dto.tipo, plate: dto.placa?.trim().toUpperCase() || undefined, updated_by: user.username },
    });
    await this.audit.log({
      action: 'APP_REGISTRAR_MOVIL',
      entity: 'RadioAssignment',
      entity_id: issi,
      changes: { codigo, tipo: dto.tipo, placa: dto.placa ?? null },
      performed_by: user.username,
    });
    const movil = (await this.movilesParaElegir()).find((m) => m.issi === issi);
    if (!movil) throw new NotFoundException('No se pudo registrar la móvil');
    return { movil, creada: true };
  }

  private turnoDe(userId: string) {
    return this.prisma.unitAppLink.findFirst({ where: { user_id: userId, ended_at: null }, orderBy: { started_at: 'desc' } });
  }

  private async exigirTurno(userId: string) {
    const t = await this.turnoDe(userId);
    if (!t) throw new ConflictException({ statusCode: 409, code: 'SIN_TURNO', message: 'Primero elige la móvil de este turno' });
    return t;
  }

  private formatoTurno(t: { id: string; unit_issi: string; unit_code: string | null; started_at: Date; username?: string; companion?: string | null }) {
    return {
      id: t.id,
      movil: { issi: t.unit_issi, codigo: t.unit_code ?? t.unit_issi },
      inicio: t.started_at,
      conductor: t.username ?? null,
      acompanante: t.companion ?? null,
      motivos_rechazo: MOTIVOS_RECHAZO,
      tipos_reporte: TIPOS_REPORTE,
    };
  }

  /** El conductor escribe (o cambia) el sereno que lo acompaña en este turno. */
  async tripulacion(user: Usuario, dto: TripulacionDto) {
    const t = await this.exigirTurno(user.user_id);
    const r = await this.prisma.unitAppLink.update({ where: { id: t.id }, data: { companion: dto.acompanante?.trim() || null } });
    await this.audit.log({ action: 'APP_TRIPULACION', entity: 'UnitAppLink', entity_id: t.id, changes: { movil: t.unit_code, acompanante: r.companion }, performed_by: user.username });
    return { turno: this.formatoTurno(r) };
  }

  /** Lo que la app muestra en la pantalla de patrullaje: km, despachos y tiempo del turno. */
  async resumenTurno(user: Usuario) {
    const t = await this.exigirTurno(user.user_id);
    const ahora = new Date();
    const [puntos, despachos] = await Promise.all([
      this.prisma.unitAppPosition.findMany({
        where: { link_id: t.id },
        orderBy: { recorded_at: 'asc' },
        select: { lat: true, lng: true, recorded_at: true },
      }),
      this.prisma.dispatch.count({ where: { unit_issi: t.unit_issi, resource_type: 'MOVIL', assigned_at: { gte: t.started_at }, status: { not: 'CANCELADO' } } }),
    ]);
    return {
      km: kmDeRecorrido(puntos.map((p) => ({ lat: p.lat, lng: p.lng, t: p.recorded_at }))),
      incidencias: despachos,
      en_turno_min: Math.round((ahora.getTime() - t.started_at.getTime()) / 60000),
    };
  }

  async turnoActual(user: Usuario) {
    const t = await this.turnoDe(user.user_id);
    return { turno: t ? this.formatoTurno(t) : null };
  }

  async iniciarTurno(user: Usuario, dto: IniciarTurnoDto) {
    const movil = await this.moviles.buscar(dto.issi);
    if (!movil) throw new NotFoundException('No se encontró esa móvil');
    await this.cerrarTurnos(user, 'Se inició otro turno');
    const t = await this.prisma.unitAppLink.create({
      data: {
        unit_issi: movil.issi,
        unit_code: movil.codigo,
        user_id: user.user_id,
        username: user.username,
        device: dto.dispositivo?.trim() || null,
        companion: dto.acompanante?.trim() || null,
      },
    });
    await this.audit.log({
      action: 'APP_INICIAR_TURNO',
      entity: 'UnitAppLink',
      entity_id: t.id,
      changes: { movil: movil.codigo, issi: movil.issi, dispositivo: t.device },
      performed_by: user.username,
    });
    return { turno: this.formatoTurno(t) };
  }

  async terminarTurno(user: Usuario) {
    const n = await this.cerrarTurnos(user, 'Terminaste el turno');
    return { cerrados: n };
  }

  private async cerrarTurnos(user: Usuario, motivo: string) {
    const abiertos = await this.prisma.unitAppLink.findMany({ where: { user_id: user.user_id, ended_at: null } });
    if (!abiertos.length) return 0;
    await this.prisma.unitAppLink.updateMany({ where: { id: { in: abiertos.map((l) => l.id) } }, data: { ended_at: new Date() } });
    for (const l of abiertos) {
      this.ultimoGuardado.delete(l.id);
      this.canal.cerrar(l.id, 'turno-terminado', { motivo });
      await this.audit.log({ action: 'APP_TERMINAR_TURNO', entity: 'UnitAppLink', entity_id: l.id, changes: { movil: l.unit_code, motivo }, performed_by: user.username });
    }
    return abiertos.length;
  }

  // ─── GPS ──────────────────────────────────────────────────────────────────
  /** Posiciones del celular (una o varias acumuladas sin señal). Actualiza el mapa y guarda el recorrido. */
  async gps(user: Usuario, dto: GpsDto) {
    const t = await this.exigirTurno(user.user_id);
    const ahora = Date.now();
    const puntos = dto.puntos
      .map((p) => ({ ...p, fecha: new Date(p.t) }))
      .filter((p) => {
        const ms = p.fecha.getTime();
        return Number.isFinite(ms) && ms >= ahora - ANTIGUEDAD_MAX_MS && ms <= ahora + FUTURO_MAX_MS && !(p.lat === 0 && p.lng === 0);
      })
      .sort((a, b) => a.fecha.getTime() - b.fecha.getTime());
    const buenos = puntos.filter((p) => (p.precision_m ?? 0) <= PRECISION_MAX_M);

    let ref = this.ultimoGuardado.get(t.id);
    const guardar: typeof buenos = [];
    for (const p of buenos) {
      const ms = p.fecha.getTime();
      if (!ref || ms - ref.t >= GUARDAR_CADA_MS || haversineM(ref, p) >= GUARDAR_CADA_M) {
        guardar.push(p);
        ref = { t: ms, lat: p.lat, lng: p.lng };
      }
    }
    if (ref) this.ultimoGuardado.set(t.id, ref);
    if (guardar.length) {
      await this.prisma.unitAppPosition.createMany({
        data: guardar.map((p) => ({
          unit_issi: t.unit_issi,
          link_id: t.id,
          lat: p.lat,
          lng: p.lng,
          speed_kmh: p.velocidad_kmh ?? null,
          heading: p.rumbo ?? null,
          accuracy_m: p.precision_m ?? null,
          recorded_at: p.fecha,
        })),
      });
    }

    // Posición en vivo: la lectura buena más reciente (con la hora acotada a "ahora" si el reloj está adelantado)
    const ultimo = buenos[buenos.length - 1];
    const fix = ultimo ? new Date(Math.min(ultimo.fecha.getTime(), ahora)) : null;
    await this.prisma.unitAppLink.update({
      where: { id: t.id },
      data: {
        last_seen_at: new Date(),
        ...(ultimo && fix && (!t.fix_at || fix > t.fix_at)
          ? {
              lat: ultimo.lat,
              lng: ultimo.lng,
              speed_kmh: ultimo.velocidad_kmh ?? null,
              heading: ultimo.rumbo ?? null,
              accuracy_m: ultimo.precision_m ?? null,
              fix_at: fix,
            }
          : {}),
      },
    });
    // Llegada automática al instante con la lectura más reciente (precisa) del celular
    if (ultimo && (ultimo.precision_m ?? 0) <= PRECISION_LLEGADA_M) {
      await this.despacho.revisarLlegadaApp(t.unit_issi, { lat: ultimo.lat, lng: ultimo.lng, fecha: fix! });
      await this.marcarParadas(t.unit_issi, buenos.filter((p) => (p.precision_m ?? 0) <= PRECISION_LLEGADA_M));
    }
    return { recibidos: dto.puntos.length, validos: buenos.length, guardados: guardar.length };
  }

  // ─── Despachos de la móvil ────────────────────────────────────────────────
  /** Despacho abierto de la móvil del turno (al abrir la app o al reconectarse). */
  async despachoActivo(user: Usuario) {
    const t = await this.exigirTurno(user.user_id);
    const d = await this.prisma.dispatch.findFirst({
      where: { unit_issi: t.unit_issi, resource_type: 'MOVIL', status: { in: ['ASIGNADO', 'EN_LUGAR'] } },
      orderBy: { assigned_at: 'desc' },
    });
    return { despacho: d ? despachoParaApp(d) : null };
  }

  private async despachoDeMiMovil(user: Usuario, id: string) {
    const t = await this.exigirTurno(user.user_id);
    const d = await this.prisma.dispatch.findUnique({ where: { id } });
    if (!d || d.resource_type !== 'MOVIL' || d.unit_issi !== t.unit_issi) throw new NotFoundException('Este despacho no es de tu móvil');
    return d;
  }

  /**
   * Ruta por calles desde la móvil hasta el punto del despacho, para dibujarla en el mapa de la app.
   * Usa el OSRM del servidor (OSRM_URL), así la app no depende de servicios públicos de demostración.
   * Origen: la posición que manda el celular, o la última conocida de su turno.
   */
  async ruta(user: Usuario, id: string, lat?: number, lng?: number) {
    const d = await this.despachoDeMiMovil(user, id);
    const t = await this.exigirTurno(user.user_id);
    const valido = (a?: number, b?: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a!) <= 90 && Math.abs(b!) <= 180 && !(a === 0 && b === 0);
    const origen = valido(lat, lng) ? { lat: lat!, lng: lng! } : valido(t.lat ?? undefined, t.lng ?? undefined) ? { lat: t.lat!, lng: t.lng! } : null;
    const camara = await this.camaraCercana(d);
    if (!origen) return { ruta: null, camara };
    const destino = { lat: d.lat, lng: d.lng };
    const p = await rutaConPasos([origen, destino]);
    if (p) return { ruta: { fuente: 'osrm', geometria: p.geometry, distancia_m: p.distance_m, duracion_s: p.duration_s, pasos: p.pasos }, camara };
    const r = await rutaPorCalles([origen, destino]);
    return { ruta: { fuente: r.fuente, geometria: r.geometry, distancia_m: r.distance_m, duracion_s: r.duration_s, pasos: [] }, camara };
  }

  /** Cámara municipal más cercana al punto (a 300 m o menos): solo nombre y distancia, para avisar al sereno. */
  private async camaraCercana(p: { lat: number; lng: number }) {
    const d = 0.004; // ~440 m: prefiltro
    const cams = await this.prisma.municipal.findMany({
      where: { deleted_at: null, latitude: { gte: p.lat - d, lte: p.lat + d }, longitude: { gte: p.lng - d, lte: p.lng + d } },
      select: { name: true, latitude: true, longitude: true },
    });
    const c = cams
      .map((x) => ({ nombre: x.name, distancia_m: Math.round(haversineM(p, { lat: x.latitude, lng: x.longitude })) }))
      .filter((x) => x.distancia_m <= 300)
      .sort((a, b) => a.distancia_m - b.distancia_m)[0];
    return c ?? null;
  }

  /** Indicaciones paso a paso hasta la siguiente parada de la ruta de patrullaje. */
  async pasosPatrullaje(user: Usuario, lat?: number, lng?: number) {
    const t = await this.exigirTurno(user.user_id);
    const p = await this.planActivo(t.unit_issi);
    const sig = p?.stops.find((s) => s.arrived_at && !(s.completed_at || s.visited_at)) ?? p?.stops.find((s) => !(s.completed_at || s.visited_at));
    const origen = Number.isFinite(lat) && Number.isFinite(lng) ? { lat: lat!, lng: lng! } : t.lat != null && t.lng != null ? { lat: t.lat, lng: t.lng } : null;
    if (!sig || !origen) return { pasos: [] };
    const r = await rutaConPasos([origen, { lat: sig.lat, lng: sig.lng }]);
    return { parada_id: sig.id, pasos: r?.pasos ?? [], distancia_m: r?.distance_m ?? null, duracion_s: r?.duration_s ?? null };
  }

  /** Foto del despacho tomada por la unidad. Se acepta con el despacho abierto o hasta 2 h después de cerrarlo. */
  async subirFoto(user: Usuario, id: string, archivo: Express.Multer.File | undefined, meta: { lat?: number; lng?: number; tomada?: string }) {
    const d = await this.despachoDeMiMovil(user, id);
    if (d.closed_at && Date.now() - d.closed_at.getTime() > 2 * 3600 * 1000) {
      throw new ConflictException('Este despacho se cerró hace más de 2 horas, ya no se le pueden agregar fotos');
    }
    return { foto: await this.fotos.guardar(id, archivo, user.username, meta) };
  }

  async enCamino(user: Usuario, id: string) {
    await this.despachoDeMiMovil(user, id);
    return { despacho: despachoParaApp(await this.despacho.confirmarEnCamino(id, user.username)) };
  }

  async aceptar(user: Usuario, id: string) {
    await this.despachoDeMiMovil(user, id);
    return { despacho: despachoParaApp(await this.despacho.aceptar(id, user.username)) };
  }

  async rechazar(user: Usuario, id: string, dto: RechazarDespachoDto) {
    await this.despachoDeMiMovil(user, id);
    return { despacho: despachoParaApp(await this.despacho.rechazar(id, dto.motivo as MotivoRechazo, dto.nota, user.username)) };
  }

  /** "Pedir apoyo": alerta urgente en la central con la posición de la móvil (y su despacho, si tiene). */
  async pedirApoyo(user: Usuario, dto: PedirApoyoDto) {
    const t = await this.exigirTurno(user.user_id);
    const d = await this.prisma.dispatch.findFirst({
      where: { unit_issi: t.unit_issi, resource_type: 'MOVIL', status: { in: ['ASIGNADO', 'EN_LUGAR'] } },
      orderBy: { assigned_at: 'desc' },
    });
    const nota = dto.nota?.trim();
    const lat = t.lat ?? d?.lat ?? null;
    const lng = t.lng ?? d?.lng ?? null;
    const a = await this.prisma.patrolAlert.create({
      data: {
        type: 'APOYO',
        resource_type: 'MOVIL',
        unit_issi: t.unit_issi,
        unit_code: t.unit_code,
        lat,
        lng,
        message: `${t.unit_code ?? 'La móvil'} pide apoyo${d ? ` en ${d.incident_code ?? d.incident_type ?? 'su despacho'}` : ''}${nota ? `: ${nota}` : ''}`,
      },
    });
    await this.audit.log({ action: 'APP_PEDIR_APOYO', entity: 'PatrolAlert', entity_id: a.id, changes: { movil: t.unit_code, despacho: d?.id ?? null, ...(nota ? { nota } : {}) }, performed_by: user.username });
    return { alerta: { id: a.id, mensaje: a.message } };
  }

  /** "Reportar incidencia": la móvil encontró un hecho patrullando. Llega a la central como alerta para despachar. */
  async reportarIncidencia(user: Usuario, dto: ReportarIncidenciaDto) {
    const t = await this.exigirTurno(user.user_id);
    const lat = dto.lat ?? t.lat;
    const lng = dto.lng ?? t.lng;
    if (lat == null || lng == null) throw new BadRequestException('Todavía no tenemos tu ubicación: espera la señal GPS');
    const nota = dto.nota?.trim() || null;
    if (dto.tipo === 'OTRO' && !nota) throw new BadRequestException('Escribe qué encontraste');
    const etiqueta = TIPOS_REPORTE[dto.tipo as TipoReporte] ?? dto.tipo;
    const a = await this.prisma.patrolAlert.create({
      data: {
        type: 'REPORTE_MOVIL',
        resource_type: 'MOVIL',
        unit_issi: t.unit_issi,
        unit_code: t.unit_code,
        lat,
        lng,
        message: `${t.unit_code ?? 'La móvil'} reporta: ${etiqueta}${nota ? ` (${nota})` : ''}`,
      },
    });
    await this.audit.log({ action: 'APP_REPORTAR_INCIDENCIA', entity: 'PatrolAlert', entity_id: a.id, changes: { movil: t.unit_code, tipo: etiqueta, ...(nota ? { nota } : {}) }, performed_by: user.username });
    return { alerta: { id: a.id, mensaje: a.message } };
  }

  /** Mensajes de la central de las últimas 12 h (los no leídos primero). */
  async mensajes(user: Usuario) {
    const t = await this.exigirTurno(user.user_id);
    const rows = await this.prisma.unitMessage.findMany({
      where: { unit_issi: t.unit_issi, from_unit: false, created_at: { gte: new Date(Date.now() - 12 * 3600 * 1000) } },
      orderBy: { created_at: 'desc' },
      take: 30,
    });
    return { mensajes: rows.map((m) => ({ id: m.id, texto: m.text, de: m.sent_by, enviado: m.created_at, leido: !!m.read_at })) };
  }

  async leerMensaje(user: Usuario, id: string) {
    const t = await this.exigirTurno(user.user_id);
    const m = await this.prisma.unitMessage.findUnique({ where: { id } });
    if (!m || m.unit_issi !== t.unit_issi) throw new NotFoundException('Mensaje no encontrado');
    if (!m.read_at) await this.prisma.unitMessage.update({ where: { id }, data: { read_at: new Date() } });
    return { ok: true };
  }

  async llegada(user: Usuario, id: string) {
    await this.despachoDeMiMovil(user, id);
    return { despacho: despachoParaApp(await this.despacho.marcarLlegada(id, user.username, 'LLEGADA_APP')) };
  }

  async cerrar(user: Usuario, id: string, dto: CerrarDto) {
    await this.despachoDeMiMovil(user, id);
    return { despacho: despachoParaApp(await this.despacho.cerrar(id, false, dto, user.username, 'APP')) };
  }

  // ─── Ruta de patrullaje (inteligente o manual) ────────────────────────────
  private async planActivo(issi: string) {
    const t = turnoActual();
    const planes = await this.prisma.patrolPlan.findMany({
      where: { unit_issi: issi, date: new Date(t.fecha), shift: t.shift, status: 'ACTIVO' },
      include: { stops: { orderBy: { order: 'asc' } } },
      orderBy: { created_at: 'desc' },
    });
    // Si hubiera dos, manda la manual (la orden tiene prioridad)
    return planes.find((p) => p.source === 'MANUAL') ?? planes[0] ?? null;
  }

  /** Ruta del turno para la app: el recorrido por calles, las paradas (hechas, en curso o pendientes) y la siguiente. */
  async rutaPatrullaje(user: Usuario) {
    const t = await this.exigirTurno(user.user_id);
    const p = await this.planActivo(t.unit_issi);
    if (!p) return { ruta: null };
    const ahora = Date.now();
    const paradas = p.stops.map((s) => {
      const hecha = s.completed_at ?? s.visited_at;
      const estado = hecha ? 'HECHA' : s.arrived_at ? 'EN_PARADA' : 'PENDIENTE';
      return {
        id: s.id,
        orden: s.order,
        lat: s.lat,
        lng: s.lng,
        motivo: s.reason,
        nivel: s.level,
        permanencia_min: s.dwell_min,
        estado,
        llegada_en: s.arrived_at,
        // Segundos que le faltan para cumplir la permanencia (calculado aquí: no depende del reloj del celular)
        restante_s:
          estado === 'EN_PARADA' ? Math.max(0, Math.round(s.dwell_min * 60 - (ahora - s.arrived_at!.getTime()) / 1000)) : null,
        hecha_en: hecha,
        reporte: s.report_status ? { estado: s.report_status, tipo: s.report_type, nota: s.report_note } : null,
        enlaces: enlacesNavegacion(s),
      };
    });
    // La siguiente: la parada donde está ahora; si no, la primera pendiente
    const siguiente = paradas.find((s) => s.estado === 'EN_PARADA') ?? paradas.find((s) => s.estado === 'PENDIENTE') ?? null;
    return {
      ruta: {
        id: p.id,
        tipo: p.source === 'MANUAL' ? 'MANUAL' : 'INTELIGENTE',
        titulo: p.title,
        ordenado_por: p.ordered_by,
        notas: p.notes,
        geometria: p.route,
        distancia_m: p.distance_m,
        duracion_s: p.duration_s,
        paradas,
        hechas: paradas.filter((s) => s.estado === 'HECHA').length,
        siguiente_id: siguiente?.id ?? null,
        tipos_novedad: TIPOS_NOVEDAD,
        revision: p.revision,
        recalculada_en: p.recalculated_at,
        fijada: p.locked,
        bloqueos: (
          await this.prisma.blockedPoint.findMany({ where: { removed_at: null, OR: [{ until: null }, { until: { gt: new Date() } }] } })
        ).map((b) => ({ id: b.id, lat: b.lat, lng: b.lng, radio_m: b.radius_m, motivo: b.reason })),
      },
    };
  }

  /**
   * Con cada envío de GPS: llegada a una parada (a RADIO_VISITA_M o menos: empieza la permanencia) o salida antes
   * de cumplirla (a más de SALIDA_PARADA_M: la cuenta se reinicia). La parada se da por hecha solo con el reporte.
   */
  private async marcarParadas(issi: string, puntos: { lat: number; lng: number; fecha: Date }[]) {
    if (!puntos.length) return;
    try {
      const p = await this.planActivo(issi);
      if (!p) return;
      const ultimo = puntos[puntos.length - 1];
      const cambios: string[] = [];
      for (const s of p.stops) {
        if (s.completed_at || s.visited_at) continue;
        if (!s.arrived_at) {
          const llego = puntos.find((x) => haversineM(x, s) <= RADIO_VISITA_M);
          if (!llego) continue;
          await this.prisma.patrolStop.update({ where: { id: s.id }, data: { arrived_at: llego.fecha } });
          cambios.push('llegada_parada');
        } else if (haversineM(ultimo, s) > SALIDA_PARADA_M) {
          await this.prisma.patrolStop.update({ where: { id: s.id }, data: { arrived_at: null } });
          cambios.push('salio_parada');
        }
      }
      if (cambios.length) this.canal.emitir(issi, 'ruta', { motivo: cambios[cambios.length - 1] });
    } catch {
      // No frena el envío del GPS; la verificación de la central lo recalcula con el histórico
    }
  }

  /** El sereno cierra la parada: "área despejada" (cumplida la permanencia) o una novedad (en cualquier momento). */
  async reportarParada(user: Usuario, stopId: string, dto: ReportarParadaDto) {
    const t = await this.exigirTurno(user.user_id);
    const s = await this.prisma.patrolStop.findUnique({ where: { id: stopId }, include: { plan: true } });
    if (!s || s.plan.unit_issi !== t.unit_issi || s.plan.status !== 'ACTIVO') throw new NotFoundException('Esta parada no es de tu ruta');
    if (s.completed_at) return this.rutaPatrullaje(user); // ya reportada (doble toque o reintento)
    if (!s.arrived_at) throw new ConflictException(`Todavía no llegas a la parada ${s.order}: acércate a menos de ${RADIO_VISITA_M} m`);
    const permanencia_s = Math.round((Date.now() - s.arrived_at.getTime()) / 1000);
    const falta_s = s.dwell_min * 60 - permanencia_s;
    if (dto.estado === 'DESPEJADO' && falta_s > MARGEN_PERMANENCIA_S) {
      throw new ConflictException(`Faltan ${Math.ceil(falta_s / 60)} min de permanencia en la parada ${s.order}`);
    }
    const tipo = dto.estado === 'NOVEDAD' ? ((dto.tipo as TipoNovedad) ?? 'OTRO') : null;
    const nota = dto.nota?.trim() || null;
    if (tipo === 'OTRO' && !nota) throw new BadRequestException('Escribe qué novedad encontraste');
    const ahora = new Date();
    await this.prisma.patrolStop.update({
      where: { id: s.id },
      data: {
        completed_at: ahora,
        visited_at: s.arrived_at,
        dwell_s: permanencia_s,
        report_status: dto.estado,
        report_type: tipo,
        report_note: nota,
        reported_by: user.username,
      },
    });
    const etiqueta = tipo ? TIPOS_NOVEDAD[tipo] : 'Área despejada';
    await this.audit.log({
      action: dto.estado === 'NOVEDAD' ? 'PARADA_NOVEDAD' : 'PARADA_DESPEJADA',
      entity: 'PatrolStop',
      entity_id: s.id,
      changes: { movil: s.plan.unit_code, parada: s.order, permanencia_min: Math.round(permanencia_s / 60), reporte: etiqueta, ...(nota ? { nota } : {}) },
      performed_by: user.username,
    });
    // La novedad llega a la central como alerta (la cierra el operador al atenderla)
    if (dto.estado === 'NOVEDAD') {
      await this.prisma.patrolAlert.create({
        data: {
          type: 'NOVEDAD_PARADA',
          resource_type: 'MOVIL',
          unit_issi: t.unit_issi,
          unit_code: s.plan.unit_code,
          jurisdiction: s.plan.jurisdiction,
          lat: s.lat,
          lng: s.lng,
          message: `${s.plan.unit_code ?? 'La móvil'} reportó en la parada ${s.order}: ${etiqueta}${nota ? ` (${nota})` : ''}`,
        },
      });
    }
    this.canal.emitir(t.unit_issi, 'ruta', { motivo: 'parada' });
    return this.rutaPatrullaje(user);
  }

  // ─── Canal en vivo ───────────────────────────────────────────────────────
  async eventos(user: Usuario): Promise<Observable<MessageEvent>> {
    const t = await this.turnoDe(user.user_id);
    if (!t) return of({ type: 'sin-turno', data: { message: 'Primero elige la móvil de este turno' } });
    return this.canal.suscribir(t.id, t.unit_issi);
  }
}
