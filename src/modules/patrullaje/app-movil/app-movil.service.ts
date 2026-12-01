import { BadRequestException, ConflictException, Injectable, MessageEvent, NotFoundException } from '@nestjs/common';
import { Observable, of } from 'rxjs';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { DespachoService } from '../despacho.service';
import { CerrarDto } from '../dto';
import { haversineM } from '../geo.util';
import { MovilesService, PREFIJO_SIN_RADIO } from '../moviles.service';
import { AppEventosService } from './app-eventos.service';
import { GpsDto, IniciarTurnoDto, RegistrarMovilDto } from './dto';
import { despachoParaApp } from './formato';

// Recorrido: se guarda un punto cada 10 s o cada 25 m (lo que pase primero), no cada lectura del GPS.
const GUARDAR_CADA_MS = 10_000;
const GUARDAR_CADA_M = 25;
// Lecturas con peor precisión que esto no mueven la móvil en el mapa ni se guardan
const PRECISION_MAX_M = 150;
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

  private formatoTurno(t: { id: string; unit_issi: string; unit_code: string | null; started_at: Date }) {
    return { id: t.id, movil: { issi: t.unit_issi, codigo: t.unit_code ?? t.unit_issi }, inicio: t.started_at };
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
      data: { unit_issi: movil.issi, unit_code: movil.codigo, user_id: user.user_id, username: user.username, device: dto.dispositivo?.trim() || null },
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

  async enCamino(user: Usuario, id: string) {
    await this.despachoDeMiMovil(user, id);
    return { despacho: despachoParaApp(await this.despacho.confirmarEnCamino(id, user.username)) };
  }

  async llegada(user: Usuario, id: string) {
    await this.despachoDeMiMovil(user, id);
    return { despacho: despachoParaApp(await this.despacho.marcarLlegada(id, user.username, 'LLEGADA_APP')) };
  }

  async cerrar(user: Usuario, id: string, dto: CerrarDto) {
    await this.despachoDeMiMovil(user, id);
    return { despacho: despachoParaApp(await this.despacho.cerrar(id, false, dto, user.username)) };
  }

  // ─── Canal en vivo ───────────────────────────────────────────────────────
  async eventos(user: Usuario): Promise<Observable<MessageEvent>> {
    const t = await this.turnoDe(user.user_id);
    if (!t) return of({ type: 'sin-turno', data: { message: 'Primero elige la móvil de este turno' } });
    return this.canal.suscribir(t.id, t.unit_issi);
  }
}
