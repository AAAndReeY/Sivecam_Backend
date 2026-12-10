import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { kmDeRecorrido } from './geo.util';
import { MovilesService } from './moviles.service';
import { VehiculoDto } from './dto';
import { ahoraLima } from './turnos.util';

const DIA_MS = 24 * 3600 * 1000;
const DIAS_HISTORIAL = 14;
// El odómetro se calcula sumando el GPS de los días desde la última lectura; más allá de esto hay que volver a leerlo
const DIAS_ODOMETRO_MAX = 31;
const PUNTOS_MAPA_MAX = 1500;

/** Inicio (UTC) del día de Lima. */
const inicioDia = (fecha: string) => new Date(`${fecha}T00:00:00-05:00`);
const sumarDias = (fecha: string, n: number) => new Date(inicioDia(fecha).getTime() + n * DIA_MS + 6 * 3600 * 1000).toISOString().slice(0, 10);

/**
 * Ficha del móvil: cómo rindió en un día (km, incidencias, tiempos de llegada, cumplimiento de su ruta), su
 * recorrido, los últimos 14 días, la tripulación y el vehículo (odómetro y mantenimiento).
 */
@Injectable()
export class FichaMovilService {
  private readonly logger = new Logger(FichaMovilService.name);
  // km por día ya cerrado (no cambia): "issi:fecha" -> km
  private kmDias = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly moviles: MovilesService,
  ) {}

  /** Km recorridos en un rango (radio + app). Los días ya cerrados se guardan en memoria. */
  private async km(issi: string, desde: Date, hasta: Date, clave?: string) {
    if (clave && this.kmDias.has(clave)) return this.kmDias.get(clave)!;
    try {
      const pts = await this.moviles.recorrido('MOVIL', issi, desde, hasta);
      const km = kmDeRecorrido(pts.filter((p) => p.t >= desde && p.t <= hasta));
      if (clave) this.kmDias.set(clave, km);
      return km;
    } catch (e: any) {
      this.logger.warn(`Km de ${issi} no disponibles: ${e?.message}`);
      return null;
    }
  }

  private async kmDia(issi: string, fecha: string) {
    const hoy = ahoraLima().fecha;
    const desde = inicioDia(fecha);
    const hasta = fecha >= hoy ? new Date() : new Date(desde.getTime() + DIA_MS);
    return this.km(issi, desde, hasta, fecha < hoy ? `${issi}:${fecha}` : undefined);
  }

  /** `ligera`: para el panel del mapa en vivo (sin km de los 14 días ni odómetro calculado: responde rápido). */
  async ficha(issi: string, fecha?: string, ligera = false) {
    const hoy = ahoraLima().fecha;
    const dia = fecha ?? hoy;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || dia > hoy) throw new BadRequestException('Fecha inválida');
    const movil = await this.moviles.buscar(issi);
    if (!movil) throw new NotFoundException('Móvil no encontrada');
    const desde = inicioDia(dia);
    const hasta = new Date(Math.min(desde.getTime() + DIA_MS, Date.now()));
    const desde14 = inicioDia(sumarDias(dia, -(DIAS_HISTORIAL - 1)));

    const [vehiculo, asignacion, despachos, reportes, planes, links, despachos14, puntos] = await Promise.all([
      this.prisma.unitVehicle.findUnique({ where: { unit_issi: issi } }),
      this.prisma.radioAssignment.findUnique({ where: { issi } }),
      this.prisma.dispatch.findMany({ where: { unit_issi: issi, resource_type: 'MOVIL', assigned_at: { gte: desde, lt: hasta } }, orderBy: { assigned_at: 'asc' } }),
      this.prisma.patrolAlert.findMany({
        where: { unit_issi: issi, type: { in: ['REPORTE_MOVIL', 'NOVEDAD_PARADA', 'APOYO'] }, started_at: { gte: desde, lt: hasta } },
        orderBy: { started_at: 'asc' },
      }),
      this.prisma.patrolPlan.findMany({
        where: { unit_issi: issi, date: { gte: new Date(sumarDias(dia, -1)), lte: new Date(dia) }, status: { in: ['ACTIVO', 'CERRADO', 'REEMPLAZADO'] } },
        include: { stops: { orderBy: { order: 'asc' } } },
        orderBy: { created_at: 'asc' },
      }),
      this.prisma.unitAppLink.findMany({ where: { unit_issi: issi, started_at: { lt: hasta }, OR: [{ ended_at: null }, { ended_at: { gte: desde } }] }, orderBy: { started_at: 'desc' } }),
      this.prisma.dispatch.findMany({
        where: { unit_issi: issi, resource_type: 'MOVIL', assigned_at: { gte: desde14, lt: hasta }, status: { not: 'CANCELADO' } },
        select: { assigned_at: true },
      }),
      this.moviles.recorrido('MOVIL', issi, desde, hasta).catch(() => [] as { lat: number; lng: number; t: Date; velocidad: number | null }[]),
    ]);

    // Rutas que tocan este día (la de la noche anterior que termina hoy también)
    const rutas = planes.filter((p) => p.created_at < hasta && (p.date.toISOString().slice(0, 10) === dia || p.created_at >= desde));
    const paradas = rutas.filter((p) => p.status !== 'REEMPLAZADO').flatMap((p) => p.stops);
    const hechas = paradas.filter((s) => s.completed_at || s.visited_at).length;

    const dentro = puntos.filter((p) => p.t >= desde && p.t <= hasta);
    const kmHoy = kmDeRecorrido(dentro);
    const llegadas = despachos.filter((d) => d.arrived_at).map((d) => (d.arrived_at!.getTime() - d.assigned_at.getTime()) / 1000);
    const atendidos = despachos.filter((d) => d.status !== 'CANCELADO');

    const usuarios = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(links.map((l) => l.user_id))] } },
      select: { id: true, name: true, lastname: true, username: true },
    });
    const nombre = (id: string) => {
      const u = usuarios.find((x) => x.id === id);
      return u ? `${u.name} ${u.lastname}`.trim() : null;
    };
    const turno = links[0];

    // Últimos 14 días: incidencias (despachos) y km por GPS
    const dias = Array.from({ length: DIAS_HISTORIAL }, (_, i) => sumarDias(dia, i - (DIAS_HISTORIAL - 1)));
    const kms: (number | null)[] = [];
    if (ligera) kms.push(...dias.map((f) => (f === dia ? kmHoy : (this.kmDias.get(`${issi}:${f}`) ?? null))));
    else for (let i = 0; i < dias.length; i += 4) {
      kms.push(...(await Promise.all(dias.slice(i, i + 4).map((f) => (f === dia ? Promise.resolve(kmHoy) : this.kmDia(issi, f))))));
    }
    const ultimos = dias.map((f, i) => ({
      fecha: f,
      incidencias: despachos14.filter((d) => ahoraLima(d.assigned_at).fecha === f).length,
      km: kms[i],
    }));

    // Odómetro: última lectura + km del GPS desde entonces
    let odometro: number | null = null;
    if (vehiculo?.odometer_km != null) {
      odometro = vehiculo.odometer_km;
      const at = vehiculo.odometer_at ?? vehiculo.updated_at;
      if (!ligera && Date.now() - at.getTime() <= DIAS_ODOMETRO_MAX * DIA_MS) {
        let f = ahoraLima(at).fecha;
        const primero = await this.km(issi, at, new Date(Math.min(inicioDia(f).getTime() + DIA_MS, Date.now())));
        odometro += primero ?? 0;
        f = sumarDias(f, 1);
        while (f <= hoy) {
          odometro += (await this.kmDia(issi, f)) ?? 0;
          f = sumarDias(f, 1);
        }
      }
      odometro = Math.round(odometro);
    }

    const paso = Math.max(1, Math.ceil(dentro.length / PUNTOS_MAPA_MAX));
    const estado = movil.despacho_abierto ? 'EN_INCIDENCIA' : movil.fuera_servicio ? 'FUERA_SERVICIO' : !movil.en_linea ? 'SIN_SENAL' : 'PATRULLANDO';

    return {
      fecha: dia,
      movil: {
        issi: movil.issi,
        codigo: movil.codigo,
        subtipo: movil.subtipo,
        estado,
        jurisdiccion: movil.jurisdiccion?.nombre ?? null,
        lat: movil.lat,
        lng: movil.lng,
        velocidad: movil.velocidad,
        minutos_sin_reporte: movil.minutos_sin_reporte,
        fuente_gps: movil.fuente_gps,
        app: movil.app,
        ruta: movil.ruta,
      },
      vehiculo: {
        placa: vehiculo?.plate ?? asignacion?.plate ?? null,
        modelo: vehiculo?.model ?? null,
        odometro_km: odometro,
        odometro_leido_en: vehiculo?.odometer_at ?? null,
        proximo_mantenimiento_km: vehiculo?.next_service_km ?? null,
        faltan_km: vehiculo?.next_service_km != null && odometro != null ? Math.round(vehiculo.next_service_km - odometro) : null,
        bodycam: vehiculo?.bodycam ?? null,
      },
      tripulacion: turno
        ? {
            conductor: nombre(turno.user_id) ?? turno.username,
            usuario: turno.username,
            acompanante: turno.companion,
            inicio: turno.started_at,
            fin: turno.ended_at,
            dispositivo: turno.device,
          }
        : null,
      indicadores: {
        km: kmHoy,
        incidencias: atendidos.length + reportes.filter((r) => r.type === 'REPORTE_MOVIL').length,
        cerradas: atendidos.filter((d) => d.status === 'CERRADO' && !String(d.result ?? '').startsWith('DERIVADO')).length,
        derivadas: atendidos.filter((d) => String(d.result ?? '').startsWith('DERIVADO')).length,
        en_curso: atendidos.filter((d) => d.status === 'ASIGNADO' || d.status === 'EN_LUGAR').length,
        rechazadas: despachos.filter((d) => d.result === 'RECHAZADO').length,
        llegada_promedio_s: llegadas.length ? Math.round(llegadas.reduce((a, b) => a + b, 0) / llegadas.length) : null,
        cumplimiento_ruta_pct: paradas.length ? Math.round((100 * hechas) / paradas.length) : null,
        paradas: paradas.length,
        paradas_hechas: hechas,
      },
      incidencias: [
        ...despachos.map((d) => ({
          id: d.id,
          hora: d.assigned_at,
          codigo: d.incident_code,
          tipo: d.incident_type ?? 'Punto marcado en el mapa',
          ubicacion: d.reference,
          origen: 'Central',
          prioridad: d.priority,
          llegada_s: d.arrived_at ? Math.round((d.arrived_at.getTime() - d.assigned_at.getTime()) / 1000) : null,
          estado: d.status,
          resultado: d.result,
          lat: d.lat,
          lng: d.lng,
        })),
        ...reportes.map((a) => ({
          id: a.id,
          hora: a.started_at,
          codigo: null,
          tipo: a.message.replace(/^.*?(reporta: |reportó en la parada \d+: |pide apoyo)/, a.type === 'APOYO' ? 'Pidió apoyo' : ''),
          ubicacion: null,
          origen: a.type === 'APOYO' ? 'Pedido de apoyo' : 'Patrullaje (lo reportó la móvil)',
          prioridad: null,
          llegada_s: null,
          estado: a.acknowledged_at ? 'ATENDIDA' : 'REPORTADA',
          resultado: null,
          lat: a.lat,
          lng: a.lng,
        })),
      ].sort((a, b) => a.hora.getTime() - b.hora.getTime()),
      recorrido: ligera ? [] : dentro.filter((_, i) => i % paso === 0 || i === dentro.length - 1).map((p) => ({ lat: p.lat, lng: p.lng, t: p.t, velocidad: p.velocidad })),
      rutas: rutas.map((p) => ({
        id: p.id,
        tipo: p.source === 'MANUAL' ? 'MANUAL' : 'INTELIGENTE',
        estado: p.status,
        geometria: p.route,
        paradas: p.stops.map((s) => ({ orden: s.order, lat: s.lat, lng: s.lng, hecha: !!(s.completed_at || s.visited_at), reporte: s.report_status, motivo: s.reason })),
      })),
      ultimos_14: ultimos,
    };
  }

  async guardarVehiculo(issi: string, dto: VehiculoDto, usuario?: string) {
    const movil = await this.moviles.buscar(issi);
    if (!movil) throw new NotFoundException('Móvil no encontrada');
    const data: any = { updated_by: usuario };
    if (dto.placa !== undefined) data.plate = dto.placa.trim().toUpperCase() || null;
    if (dto.modelo !== undefined) data.model = dto.modelo.trim() || null;
    if (dto.odometro_km !== undefined) {
      data.odometer_km = dto.odometro_km;
      data.odometer_at = new Date();
    }
    if (dto.proximo_mantenimiento_km !== undefined) data.next_service_km = dto.proximo_mantenimiento_km;
    if (dto.bodycam !== undefined) data.bodycam = dto.bodycam.trim() || null;
    const r = await this.prisma.unitVehicle.upsert({ where: { unit_issi: issi }, create: { unit_issi: issi, ...data }, update: data });
    await this.audit.log({ action: 'DATOS_VEHICULO', entity: 'UnitVehicle', entity_id: issi, changes: { movil: movil.codigo, ...dto }, performed_by: usuario });
    return r;
  }
}
