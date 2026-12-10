import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { FACTOR_VIAL, LatLng, enlacesNavegacion, haversineM, matrizHaciaDestino, rutaPorCalles } from './geo.util';
import { CamarasService } from './camaras.service';
import { MovilesService, Recurso, TipoRecurso } from './moviles.service';
import { PrediccionClient } from './prediccion.client';
import { AsignarDto, CerrarDto, TipoIncidenciaDto } from './dto';
import { ORDEN_PRIORIDAD, clasePorDefecto, clasificar, normalizarTipo } from './tipos-incidencia';
import { AppEventosService } from './app-movil/app-eventos.service';
import { despachoParaApp } from './app-movil/formato';
import { MOTIVOS_RECHAZO, MotivoRechazo } from './novedades';

// Llegada automática: la radio de la móvil asignada reporta a esta distancia o menos del punto.
export const RADIO_LLEGADA_M = 75;
const REVISION_MS = 20_000;
const CANDIDATAS = 8;
// Personal a pie: se buscan radios portátiles y bodycams a esta distancia (en línea recta) del punto.
export const RADIO_A_PIE_M = 800;
const VELOCIDAD_A_PIE_MS = 1.3; // ~4.7 km/h
// Ruta por calles de un despacho abierto: se recalcula cuando pasa este tiempo o la móvil se movió más de esta distancia.
const RUTA_TTL_MS = 90_000;
const RUTA_MOVIMIENTO_M = 60;
// GPS "viejo" al sugerir: la posición tiene más de estos minutos (la móvil sigue en línea, pero puede no estar ahí).
const MINUTOS_GPS_VIEJO = 5;
// Despacho atrasado: sin llegada después de 1.5 veces el tiempo estimado, y nunca antes de este mínimo.
const ATRASO_MIN_S = 10 * 60;
const TIPOS_TTL_MS = 60_000;
// Móvil haciendo una ruta de patrullaje: se le suma este tiempo al ordenar (se prefiere una libre sin ruta si
// llega casi igual de rápido). Si es la única o la más cercana por mucho, igual se sugiere: el despacho manda.
const PENALIDAD_RUTA_S = 180;
// La unidad tiene estos segundos para aceptar en la app; si no responde, se avisa a la central.
export const SEGUNDOS_ACEPTAR = 15;

type RutaCalles = Awaited<ReturnType<typeof rutaPorCalles>>;
type ConfigTipos = Map<string, { corto: string; prioridad: string; categoria: string | null }>;

/** Estado de una incidencia según sus despachos: PENDIENTE (ninguno), DESPACHADA, EN_ATENCION, CERRADA. */
const estadoIncidencia = (ds: { status: string }[]) => {
  if (!ds.length) return 'PENDIENTE';
  if (ds.some((d) => d.status === 'EN_LUGAR')) return 'EN_ATENCION';
  if (ds.some((d) => d.status === 'ASIGNADO')) return 'DESPACHADA';
  return ds.some((d) => d.status === 'CERRADO') ? 'CERRADA' : 'PENDIENTE'; // solo cancelados: vuelve a pendiente
};

@Injectable()
export class DespachoService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DespachoService.name);
  private timer: NodeJS.Timeout | null = null;
  private revisando = false;
  // id del despacho -> última ruta calculada y desde dónde
  private rutas = new Map<string, { at: number; desde: LatLng; ruta: RutaCalles }>();
  private tiposCache: { at: number; map: ConfigTipos } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly moviles: MovilesService,
    private readonly prediccion: PrediccionClient,
    private readonly camaras: CamarasService,
    private readonly appEventos: AppEventosService,
  ) {}

  /** Avisa al instante a la app de la móvil (si tiene una conectada) que su despacho cambió. */
  private avisarApp(d: { resource_type: string; unit_issi: string }) {
    if (d.resource_type === 'MOVIL') this.appEventos.emitir(d.unit_issi, 'despacho', despachoParaApp(d));
  }

  onModuleInit() {
    this.timer = setInterval(() => void this.revisarLlegadas(), REVISION_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // ─── Tipos de incidencia: prioridad y nombre corto ─────────────────────────
  private async configTipos(): Promise<ConfigTipos> {
    if (this.tiposCache && Date.now() - this.tiposCache.at < TIPOS_TTL_MS) return this.tiposCache.map;
    const rows = await this.prisma.incidentTypeConfig.findMany();
    const map: ConfigTipos = new Map(rows.map((r) => [normalizarTipo(r.tipo), r]));
    this.tiposCache = { at: Date.now(), map };
    return map;
  }

  /** Tipos conocidos (configurados + vistos en los últimos 3 días) con su prioridad y nombre corto. */
  async tipos() {
    const [config, recientes] = await Promise.all([
      this.prisma.incidentTypeConfig.findMany({ orderBy: { tipo: 'asc' } }),
      this.prediccion.incidenciasRecientes(72, 2000).catch(() => ({ rows: [] as any[] })),
    ]);
    const porTipo = new Map<string, { tipo: string; grupo: string | null; vistos: number }>();
    for (const r of recientes.rows ?? []) {
      const k = normalizarTipo(r.tipo);
      if (!k) continue;
      const e = porTipo.get(k) ?? { tipo: String(r.tipo).replace(/\s+/g, ' ').trim(), grupo: r.grupo ?? null, vistos: 0 };
      e.vistos++;
      porTipo.set(k, e);
    }
    const map: ConfigTipos = new Map(config.map((c) => [normalizarTipo(c.tipo), c]));
    for (const c of config) {
      const k = normalizarTipo(c.tipo);
      if (!porTipo.has(k)) porTipo.set(k, { tipo: c.tipo, grupo: null, vistos: 0 });
    }
    return [...porTipo.values()]
      .map((e) => {
        const def = clasePorDefecto(e.tipo, e.grupo);
        const fin = clasificar(e.tipo, e.grupo, map);
        return { ...e, ...fin, por_defecto: def, configurado: map.has(normalizarTipo(e.tipo)) };
      })
      .sort((a, b) => ORDEN_PRIORIDAD[a.prioridad] - ORDEN_PRIORIDAD[b.prioridad] || b.vistos - a.vistos || a.tipo.localeCompare(b.tipo));
  }

  async guardarTipo(dto: TipoIncidenciaDto, usuario?: string) {
    const tipo = String(dto.tipo).replace(/\s+/g, ' ').trim();
    const def = clasePorDefecto(tipo);
    const data = { corto: (dto.corto ?? '').trim() || def.corto, prioridad: dto.prioridad, categoria: dto.categoria ?? def.categoria, updated_by: usuario };
    const r = await this.prisma.incidentTypeConfig.upsert({ where: { tipo }, create: { tipo, ...data }, update: data });
    this.tiposCache = null;
    await this.audit.log({ action: 'CONFIGURAR_TIPO_INCIDENCIA', entity: 'IncidentTypeConfig', entity_id: tipo, changes: data, performed_by: usuario });
    return r;
  }

  /**
   * Incidencias recientes del Sistema de Incidencias con prioridad, nombre corto y estado de atención
   * (según los despachos de SIVECAM). Pendientes primero, por prioridad y luego las más nuevas.
   */
  async incidenciasRecientes(horas = 12) {
    const [res, config] = await Promise.all([this.prediccion.incidenciasRecientes(horas), this.configTipos()]);
    const rows: any[] = res.rows ?? [];
    const ids = rows.map((r) => String(r.id));
    const despachos = ids.length
      ? await this.prisma.dispatch.findMany({
          where: { incident_id: { in: ids } },
          select: { id: true, incident_id: true, status: true, unit_code: true, group_id: true, assigned_at: true },
          orderBy: { assigned_at: 'asc' },
        })
      : [];
    const porInc = new Map<string, typeof despachos>();
    for (const d of despachos) {
      const l = porInc.get(d.incident_id!) ?? [];
      l.push(d);
      porInc.set(d.incident_id!, l);
    }
    const ORDEN_ESTADO: Record<string, number> = { PENDIENTE: 0, DESPACHADA: 1, EN_ATENCION: 1, CERRADA: 2 };
    const out = rows.map((r) => {
      const ds = porInc.get(String(r.id)) ?? [];
      const abiertos = ds.filter((d) => d.status === 'ASIGNADO' || d.status === 'EN_LUGAR');
      return {
        ...r,
        ...clasificar(r.tipo, r.grupo, config),
        estado: estadoIncidencia(ds),
        unidades: abiertos.map((d) => d.unit_code).filter(Boolean),
        group_id: abiertos[0]?.group_id ?? ds[ds.length - 1]?.group_id ?? null,
      };
    });
    out.sort(
      (a, b) =>
        ORDEN_ESTADO[a.estado] - ORDEN_ESTADO[b.estado] ||
        ORDEN_PRIORIDAD[a.prioridad] - ORDEN_PRIORIDAD[b.prioridad] ||
        String(b.registrado).localeCompare(String(a.registrado)),
    );
    return { horas, rows: out };
  }

  /** Puntos de incidencias DELICTIVAS recientes (solo lat, lng y tipo de delito) para el mapa de calor. Si el motor no acepta más de 72 h, usa 72. */
  async calorIncidencias(horas = 72, turno?: 'MANANA' | 'TARDE' | 'NOCHE') {
    let r: { rows: any[] };
    let usadas = horas;
    try {
      r = await this.prediccion.incidenciasRecientes(horas, 20000, 'DELICTIVA', turno);
    } catch (e) {
      if (!(e instanceof BadRequestException)) throw e;
      // Motor sin reiniciar: acepta hasta 7 días y no filtra por turno
      usadas = Math.min(168, horas);
      r = await this.prediccion.incidenciasRecientes(usadas, 5000, 'DELICTIVA');
    }
    return { horas: usadas, pedidas: horas, turno: turno ?? null, rows: (r.rows ?? []).map((x: any) => ({ lat: x.lat, lng: x.lon, grupo: x.grupo })) };
  }

  /** Ranking de móviles para un punto: prefiltro en línea recta y luego tiempo por calles (una sola consulta). */
  async sugerir(lat: number, lng: number, user?: any) {
    const destino = { lat, lng };
    const [enLinea, jurPunto] = await Promise.all([this.moviles.enLinea(), this.prediccion.jurisdiccionDe(destino).catch(() => null)]);
    const pre = enLinea
      .map((m) => ({ m, recta: haversineM(m, destino) }))
      .sort((a, b) => a.recta - b.recta)
      .slice(0, CANDIDATAS);
    const matriz = await matrizHaciaDestino(pre.map((p) => p.m), destino);
    const ranking = pre
      .map((p, i) => ({
        issi: p.m.issi,
        codigo: p.m.codigo,
        tipo: p.m.subtipo,
        jurisdiccion: p.m.jurisdiccion?.nombre ?? null,
        lat: p.m.lat,
        lng: p.m.lng,
        minutos_sin_reporte: p.m.minutos_sin_reporte,
        gps_viejo: (p.m.minutos_sin_reporte ?? 0) > MINUTOS_GPS_VIEJO,
        ocupada: !!p.m.despacho_abierto,
        despacho_abierto: p.m.despacho_abierto,
        ruta: p.m.ruta,
        otra_jurisdiccion: !!(jurPunto && p.m.jurisdiccion && p.m.jurisdiccion.id !== jurPunto.id),
        recta_m: Math.round(p.recta),
        distance_m: matriz[i].distance_m,
        duration_s: matriz[i].duration_s,
        fuente: matriz[i].fuente,
      }))
      // Libres primero; entre libres, las de GPS fresco antes que las de posición vieja; luego por tiempo por calles
      .sort(
        (a, b) =>
          Number(a.ocupada) - Number(b.ocupada) ||
          Number(a.gps_viejo) - Number(b.gps_viejo) ||
          a.duration_s + (a.ruta ? PENALIDAD_RUTA_S : 0) - (b.duration_s + (b.ruta ? PENALIDAD_RUTA_S : 0)),
      )
      .map((r, i) => ({ ...r, rank: i + 1, razon: this.razonSugerencia(r, i) }));
    const aPie = (await this.moviles.aPieCerca(destino, RADIO_A_PIE_M)).slice(0, 8).map((g, i) => {
      const r = g.principal;
      const calle = Math.round(r.recta_m * FACTOR_VIAL);
      return {
        rank: i + 1,
        tipo: r.tipo,
        id: r.id,
        codigo: r.codigo,
        lat: r.lat,
        lng: r.lng,
        minutos_sin_reporte: r.minutos_sin_reporte,
        ocupada: !!r.despacho_abierto,
        recta_m: r.recta_m,
        distance_m: calle,
        duration_s: Math.round(calle / VELOCIDAD_A_PIE_MS),
        // Radio + bodycam juntas = mismo sereno
        acompanante: g.acompanantes[0]
          ? { tipo: g.acompanantes[0].tipo, id: g.acompanantes[0].id, codigo: g.acompanantes[0].codigo }
          : null,
      };
    });
    // Recorrido por calles de la mejor sugerencia (una sola consulta extra), para dibujarlo en el mapa
    const mejor = ranking[0];
    const rutaMejor = mejor ? { issi: mejor.issi, ...(await rutaPorCalles([{ lat: mejor.lat, lng: mejor.lng }, destino])) } : null;
    return {
      destino,
      jurisdiccion: jurPunto ? { id: jurPunto.id, nombre: jurPunto.nombre } : null,
      enlaces: enlacesNavegacion(destino),
      moviles_en_linea: enLinea.length,
      ranking,
      ruta_mejor: rutaMejor,
      a_pie: aPie,
      radio_a_pie_m: RADIO_A_PIE_M,
      camaras: await this.camaras.cerca(destino, user),
    };
  }

  /** Una línea que explica el lugar de cada móvil en el ranking. */
  private razonSugerencia(
    r: {
      ocupada: boolean;
      gps_viejo: boolean;
      otra_jurisdiccion: boolean;
      minutos_sin_reporte: number | null;
      duration_s: number;
      fuente: string;
      jurisdiccion: string | null;
      ruta: { tipo: string; paradas: number; hechas: number } | null;
    },
    i: number,
  ) {
    if (r.ocupada) return 'Ya atiende otro despacho';
    const partes: string[] = [];
    if (i === 0) partes.push('La más rápida por calles');
    else partes.push(`${Math.round(r.duration_s / 60)} min por calles`);
    if (r.gps_viejo) partes.push(`posición de hace ${r.minutos_sin_reporte} min`);
    if (r.otra_jurisdiccion) partes.push(`viene de ${r.jurisdiccion}`);
    if (r.ruta) partes.push(`deja su ruta ${r.ruta.tipo === 'MANUAL' ? 'manual' : 'inteligente'} (${r.ruta.hechas}/${r.ruta.paradas}) y la retoma al cerrar`);
    if (r.fuente !== 'osrm') partes.push('tiempo estimado');
    return partes.join(', ');
  }

  async asignar(dto: AsignarDto, usuario?: string) {
    const tipo: TipoRecurso = dto.tipo ?? 'MOVIL';
    const movil = await this.moviles.buscarRecurso(tipo, dto.issi);
    if (!movil) throw new NotFoundException(`No se encontró el recurso ${tipo} ${dto.issi}`);
    if (movil.despacho_abierto && !dto.forzar) {
      throw new ConflictException(`${movil.codigo} ya tiene un despacho abierto`);
    }
    // Grupo: todas las unidades enviadas a la misma emergencia comparten group_id (refuerzos incluidos)
    const groupId = dto.group_id?.trim() || (dto.incident_id ? `inc-${dto.incident_id}` : randomUUID());
    const prioridad = dto.prioridad ?? (dto.incident_type ? clasificar(dto.incident_type, null, await this.configTipos()).prioridad : null);
    const d = await this.prisma.dispatch.create({
      data: {
        incident_id: dto.incident_id,
        incident_code: dto.incident_code,
        incident_type: dto.incident_type,
        incident_registered_at: dto.incident_registered_at ? new Date(dto.incident_registered_at) : null,
        priority: prioridad,
        group_id: groupId,
        reference: dto.referencia,
        lat: dto.lat,
        lng: dto.lng,
        resource_type: tipo,
        unit_issi: movil.id,
        unit_code: movil.codigo,
        rank: dto.rank,
        eta_s: dto.eta_s,
        distance_m: dto.distance_m,
        notes: dto.notas,
        assigned_by: usuario,
      },
    });
    const refuerzo = await this.prisma.dispatch.count({ where: { group_id: groupId, id: { not: d.id } } });
    await this.audit.log({
      action: refuerzo ? 'DESPACHAR_REFUERZO' : 'DESPACHAR',
      entity: 'Dispatch',
      entity_id: d.id,
      changes: { recurso: tipo, codigo: movil.codigo, incidencia: dto.incident_code, prioridad, grupo: groupId, rank: dto.rank, eta_s: dto.eta_s },
      performed_by: usuario,
    });
    this.avisarApp(d);
    // Con la app conectada: si no acepta ni rechaza en 15 s, la central recibe el aviso
    if (tipo === 'MOVIL' && (movil as any).app) {
      setTimeout(() => void this.revisarSinRespuesta(d.id), (SEGUNDOS_ACEPTAR + 1) * 1000);
    }
    return this.conTiempos(d, movil);
  }

  async listar(horas = 24) {
    const desde = new Date(Date.now() - horas * 3600 * 1000);
    const lista = await this.prisma.dispatch.findMany({
      where: { OR: [{ assigned_at: { gte: desde } }, { status: { in: ['ASIGNADO', 'EN_LUGAR'] } }] },
      orderBy: { assigned_at: 'desc' },
    });
    const [recursos, config] = await Promise.all([this.recursosDe(lista), this.configTipos()]);
    // Rutas por calles solo de los despachos en camino (en paralelo; cada una usa su caché)
    const rutas = await Promise.all(lista.map((d) => this.rutaDespacho(d, recursos.get(`${d.resource_type}:${d.unit_issi}`))));
    for (const id of this.rutas.keys()) if (!lista.some((d) => d.id === id && d.status === 'ASIGNADO')) this.rutas.delete(id);
    return lista.map((d, i) => ({
      ...this.conTiempos(d, recursos.get(`${d.resource_type}:${d.unit_issi}`), rutas[i]),
      // Nombre corto del tipo (para la tarjeta); la prioridad guardada es la del momento del despacho
      incident_corto: d.incident_type ? clasificar(d.incident_type, null, config).corto : null,
    }));
  }

  /**
   * Recorrido por calles desde la posición actual de la móvil hasta el punto, con tiempo y distancia que se
   * actualizan mientras avanza. Solo para móviles en camino; se reutiliza hasta RUTA_TTL_MS o RUTA_MOVIMIENTO_M.
   */
  private async rutaDespacho(d: any, movil?: Recurso): Promise<RutaCalles | null> {
    if (d.status !== 'ASIGNADO' || d.resource_type !== 'MOVIL' || movil?.lat == null || movil?.lng == null) return null;
    const desde = { lat: movil.lat, lng: movil.lng };
    const c = this.rutas.get(d.id);
    if (c && Date.now() - c.at < RUTA_TTL_MS && haversineM(c.desde, desde) < RUTA_MOVIMIENTO_M) return c.ruta;
    try {
      const ruta = await rutaPorCalles([desde, { lat: d.lat, lng: d.lng }]);
      this.rutas.set(d.id, { at: Date.now(), desde, ruta });
      return ruta;
    } catch {
      return c?.ruta ?? null;
    }
  }

  private conTiempos(d: any, movil?: any, ruta: RutaCalles | null = null) {
    const seg = (a?: Date | null, b?: Date | null) => (a && b ? Math.round((b.getTime() - a.getTime()) / 1000) : null);
    const ahora = new Date();
    const respuesta_s = seg(d.assigned_at, d.arrived_at);
    const distancia_actual_m =
      movil?.lat != null && movil?.lng != null ? Math.round(haversineM(movil, d)) : null;
    // Límite para avisar atraso: 1.5 veces el tiempo estimado, nunca menos de 10 min
    const limite_s = Math.max(ATRASO_MIN_S, Math.round((d.eta_s ?? 0) * 1.5));
    const transcurrido_s = seg(d.assigned_at, d.closed_at ?? ahora)!;
    return {
      ...d,
      respuesta_s,
      transcurrido_s,
      limite_s,
      atrasado: d.status === 'ASIGNADO' && transcurrido_s > limite_s,
      // Cronómetros por tramo (segundos): recepción de la incidencia -> despacho -> llegada -> cierre
      tramos: {
        recepcion_a_despacho_s: seg(d.incident_registered_at, d.assigned_at),
        despacho_a_llegada_s: respuesta_s,
        llegada_a_cierre_s: seg(d.arrived_at, d.closed_at ?? (d.status === 'EN_LUGAR' ? ahora : null)),
      },
      movil_actual: movil
        ? { lat: movil.lat, lng: movil.lng, minutos_sin_reporte: movil.minutos_sin_reporte, en_linea: movil.en_linea, con_app: !!movil.app }
        : null,
      distancia_actual_m,
      ruta,
      enlaces: enlacesNavegacion(d),
    };
  }

  /** Posición actual de los recursos de esos despachos (solo consulta a pie si hace falta). */
  private async recursosDe(lista: { resource_type: string }[]) {
    const out = new Map<string, Recurso>();
    const moviles = await this.moviles.listar();
    for (const m of moviles) out.set(`MOVIL:${m.id}`, m);
    if (lista.some((d) => d.resource_type !== 'MOVIL')) {
      for (const r of await this.moviles.listarAPie()) out.set(`${r.tipo}:${r.id}`, r);
    }
    return out;
  }

  /** Marca la llegada cuando la radio asignada reporta dentro del radio del punto. */
  async revisarLlegadas() {
    if (this.revisando) return;
    this.revisando = true;
    try {
      const abiertos = await this.prisma.dispatch.findMany({ where: { status: 'ASIGNADO' } });
      if (!abiertos.length) return;
      const limite = Date.now() - (SEGUNDOS_ACEPTAR + 5) * 1000;
      for (const d of abiertos) {
        if (d.resource_type === 'MOVIL' && !d.accepted_at && !d.en_route_at && !d.no_response_at && d.assigned_at.getTime() < limite && d.assigned_at.getTime() > limite - 10 * 60_000) {
          const conApp = await this.prisma.unitAppLink.count({ where: { unit_issi: d.unit_issi, ended_at: null } });
          if (conApp) await this.revisarSinRespuesta(d.id);
        }
      }
      const recursos = await this.recursosDe(abiertos);
      for (const d of abiertos) {
        const m = recursos.get(`${d.resource_type}:${d.unit_issi}`);
        if (!m?.lat || !m.lng || !m.ultimo_reporte) continue;
        const reporte = new Date(m.ultimo_reporte);
        if (reporte <= d.assigned_at) continue;
        if (haversineM(m as any, d) <= RADIO_LLEGADA_M) {
          await this.llegadaAutomatica(d, reporte);
        }
      }
    } catch (e: any) {
      this.logger.warn(`Revisión de llegadas falló: ${e?.message}`);
    } finally {
      this.revisando = false;
    }
  }

  /** Marca EN_LUGAR por GPS (solo si sigue ASIGNADO, por si la central o la app lo marcaron a la vez). */
  private async llegadaAutomatica(d: { id: string; unit_code: string | null; assigned_at: Date }, reporte: Date) {
    const n = await this.prisma.dispatch.updateMany({
      where: { id: d.id, status: 'ASIGNADO' },
      data: { status: 'EN_LUGAR', arrived_at: reporte, arrival_source: 'GPS' },
    });
    if (!n.count) return;
    const act = await this.prisma.dispatch.findUnique({ where: { id: d.id } });
    if (act) this.avisarApp(act);
    await this.audit.log({
      action: 'LLEGADA_AUTOMATICA',
      entity: 'Dispatch',
      entity_id: d.id,
      changes: { movil: d.unit_code, respuesta_s: Math.round((reporte.getTime() - d.assigned_at.getTime()) / 1000) },
      performed_by: 'SISTEMA',
    });
  }

  /**
   * Llegada al instante con el GPS del celular: se revisa cada vez que la app manda su posición,
   * sin esperar la revisión periódica. El sereno no tiene que tocar "Llegué".
   */
  async revisarLlegadaApp(issi: string, p: { lat: number; lng: number; fecha: Date }) {
    try {
      const abiertos = await this.prisma.dispatch.findMany({
        where: { unit_issi: issi, resource_type: 'MOVIL', status: 'ASIGNADO', assigned_at: { lt: p.fecha } },
      });
      for (const d of abiertos) {
        if (haversineM(p, d) <= RADIO_LLEGADA_M) await this.llegadaAutomatica(d, p.fecha);
      }
    } catch (e: any) {
      this.logger.warn(`Revisión de llegada de la app falló: ${e?.message}`);
    }
  }

  /** Llegada marcada a mano: desde la central (LLEGADA_MANUAL) o por la unidad desde la app (LLEGADA_APP). */
  async marcarLlegada(id: string, usuario?: string, accion: 'LLEGADA_MANUAL' | 'LLEGADA_APP' = 'LLEGADA_MANUAL') {
    const d = await this.prisma.dispatch.findUnique({ where: { id } });
    if (!d) throw new NotFoundException('Despacho no encontrado');
    if (d.status === 'CERRADO' || d.status === 'CANCELADO') throw new ConflictException('Este despacho ya está cerrado');
    if (d.status === 'EN_LUGAR') return d;
    const r = await this.prisma.dispatch.update({
      where: { id },
      data: { status: 'EN_LUGAR', arrived_at: d.arrived_at ?? new Date(), arrival_source: accion === 'LLEGADA_APP' ? 'APP' : 'CENTRAL' },
    });
    await this.audit.log({ action: accion, entity: 'Dispatch', entity_id: id, changes: { movil: d.unit_code }, performed_by: usuario });
    this.avisarApp(r);
    return r;
  }

  /** Pasaron los 15 s y la unidad no aceptó ni rechazó en la app: alerta para la central (una sola vez). */
  async revisarSinRespuesta(id: string) {
    try {
      const n = await this.prisma.dispatch.updateMany({
        where: { id, status: 'ASIGNADO', accepted_at: null, rejected_at: null, en_route_at: null, no_response_at: null },
        data: { no_response_at: new Date() },
      });
      if (!n.count) return;
      const d = await this.prisma.dispatch.findUnique({ where: { id } });
      if (!d) return;
      await this.prisma.patrolAlert.create({
        data: {
          type: 'SIN_RESPUESTA',
          resource_type: 'MOVIL',
          unit_issi: d.unit_issi,
          unit_code: d.unit_code,
          lat: d.lat,
          lng: d.lng,
          message: `${d.unit_code ?? 'La móvil'} no respondió en ${SEGUNDOS_ACEPTAR} s al despacho ${d.incident_code ?? d.incident_type ?? ''}`.trim(),
        },
      });
      await this.audit.log({ action: 'DESPACHO_SIN_RESPUESTA', entity: 'Dispatch', entity_id: id, changes: { movil: d.unit_code }, performed_by: 'SISTEMA' });
    } catch (e: any) {
      this.logger.warn(`Revisión de respuesta falló: ${e?.message}`);
    }
  }

  /** La unidad aceptó en la app ("Aceptar e ir"): queda en camino. */
  async aceptar(id: string, usuario?: string) {
    const d = await this.prisma.dispatch.findUnique({ where: { id } });
    if (!d) throw new NotFoundException('Despacho no encontrado');
    if (d.status !== 'ASIGNADO') throw new ConflictException('El despacho ya no está pendiente');
    if (d.accepted_at) return d;
    const ahora = new Date();
    const r = await this.prisma.dispatch.update({ where: { id }, data: { accepted_at: ahora, en_route_at: d.en_route_at ?? ahora } });
    // Si ya había saltado "sin respuesta", se cierra sola al aceptar
    await this.prisma.patrolAlert.updateMany({
      where: { type: 'SIN_RESPUESTA', unit_issi: d.unit_issi, ended_at: null },
      data: { ended_at: ahora },
    });
    await this.audit.log({
      action: 'ACEPTAR_DESPACHO',
      entity: 'Dispatch',
      entity_id: id,
      changes: { movil: d.unit_code, segundos: Math.round((ahora.getTime() - d.assigned_at.getTime()) / 1000) },
      performed_by: usuario,
    });
    this.avisarApp(r);
    return r;
  }

  /** "No puedo atender" desde la app: el despacho se cancela con el motivo y la central debe reasignar. */
  async rechazar(id: string, motivo: MotivoRechazo, nota: string | undefined, usuario?: string) {
    const d = await this.prisma.dispatch.findUnique({ where: { id } });
    if (!d) throw new NotFoundException('Despacho no encontrado');
    if (d.status !== 'ASIGNADO') throw new ConflictException('Ya no puedes rechazar este despacho');
    const texto = nota?.trim() || null;
    if (motivo === 'OTRO' && !texto) throw new ConflictException('Escribe por qué no puedes atender');
    const ahora = new Date();
    const etiqueta = MOTIVOS_RECHAZO[motivo] ?? motivo;
    const r = await this.prisma.dispatch.update({
      where: { id },
      data: {
        status: 'CANCELADO',
        closed_at: ahora,
        rejected_at: ahora,
        reject_reason: motivo,
        reject_note: texto,
        result: 'RECHAZADO',
        closed_source: 'APP',
        closed_by: usuario ?? null,
        notes: [d.notes, `No puede atender: ${etiqueta}${texto ? ` (${texto})` : ''}`].filter(Boolean).join(' | '),
      },
    });
    await this.prisma.patrolAlert.updateMany({ where: { type: 'SIN_RESPUESTA', unit_issi: d.unit_issi, ended_at: null }, data: { ended_at: ahora } });
    await this.prisma.patrolAlert.create({
      data: {
        type: 'RECHAZO_DESPACHO',
        resource_type: 'MOVIL',
        unit_issi: d.unit_issi,
        unit_code: d.unit_code,
        lat: d.lat,
        lng: d.lng,
        message: `${d.unit_code ?? 'La móvil'} no puede atender ${d.incident_code ?? d.incident_type ?? 'el despacho'}: ${etiqueta}${texto ? ` (${texto})` : ''}. Reasigna la emergencia.`,
      },
    });
    await this.audit.log({ action: 'RECHAZAR_DESPACHO', entity: 'Dispatch', entity_id: id, changes: { movil: d.unit_code, motivo: etiqueta, ...(texto ? { nota: texto } : {}) }, performed_by: usuario });
    this.avisarApp(r);
    return r;
  }

  /** La unidad confirmó desde la app que va en camino (antes solo se suponía al asignar). */
  async confirmarEnCamino(id: string, usuario?: string) {
    const d = await this.prisma.dispatch.findUnique({ where: { id } });
    if (!d) throw new NotFoundException('Despacho no encontrado');
    if (d.status !== 'ASIGNADO') throw new ConflictException('El despacho ya no está pendiente de llegada');
    if (d.en_route_at) return d;
    const r = await this.prisma.dispatch.update({ where: { id }, data: { en_route_at: new Date(), accepted_at: d.accepted_at ?? new Date() } });
    await this.audit.log({
      action: 'EN_CAMINO_APP',
      entity: 'Dispatch',
      entity_id: id,
      changes: { movil: d.unit_code, segundos_desde_asignacion: Math.round((r.en_route_at!.getTime() - d.assigned_at.getTime()) / 1000) },
      performed_by: usuario,
    });
    this.avisarApp(r);
    return r;
  }

  async cerrar(id: string, cancelado: boolean, dto: CerrarDto = {}, usuario?: string, origen: 'APP' | 'CENTRAL' = 'CENTRAL') {
    const d = await this.prisma.dispatch.findUnique({ where: { id } });
    if (!d) throw new NotFoundException('Despacho no encontrado');
    if (d.status === 'CERRADO' || d.status === 'CANCELADO') throw new ConflictException('Este despacho ya está cerrado');
    const notas = dto.notas?.trim();
    const r = await this.prisma.dispatch.update({
      where: { id },
      data: {
        status: cancelado ? 'CANCELADO' : 'CERRADO',
        closed_at: new Date(),
        result: dto.resultado ?? (cancelado ? 'OTRO' : 'ATENDIDO'),
        closed_source: origen,
        closed_by: usuario ?? null,
        notes: notas ? [d.notes, notas].filter(Boolean).join(' | ') : d.notes,
      },
    });
    await this.audit.log({
      action: cancelado ? 'CANCELAR_DESPACHO' : 'CERRAR_DESPACHO',
      entity: 'Dispatch',
      entity_id: id,
      changes: { movil: d.unit_code, resultado: r.result, origen, ...(notas ? { notas } : {}) },
      performed_by: usuario,
    });
    this.avisarApp(r);
    return r;
  }

  /** Indicadores para la presentación: lo que hoy no se mide. */
  async metricas(horas = 24 * 7) {
    const desde = new Date(Date.now() - horas * 3600 * 1000);
    const lista = await this.prisma.dispatch.findMany({ where: { assigned_at: { gte: desde } } });
    const tiempos = lista
      .filter((d) => d.arrived_at)
      .map((d) => (d.arrived_at!.getTime() - d.assigned_at.getTime()) / 1000)
      .sort((a, b) => a - b);
    const q = (p: number) => (tiempos.length ? Math.round(tiempos[Math.min(tiempos.length - 1, Math.floor(p * tiempos.length))]) : null);
    const contar = (clave: (d: (typeof lista)[number]) => string | null | undefined) => {
      const out: Record<string, number> = {};
      for (const d of lista) {
        const k = clave(d);
        if (k) out[k] = (out[k] ?? 0) + 1;
      }
      return out;
    };
    const recepcion = lista
      .filter((d) => d.incident_registered_at)
      .map((d) => (d.assigned_at.getTime() - d.incident_registered_at!.getTime()) / 1000)
      .filter((s) => s >= 0)
      .sort((a, b) => a - b);
    return {
      horas,
      despachos: lista.length,
      emergencias: new Set(lista.map((d) => d.group_id ?? d.id)).size,
      con_llegada: tiempos.length,
      abiertos: lista.filter((d) => d.status === 'ASIGNADO' || d.status === 'EN_LUGAR').length,
      cancelados: lista.filter((d) => d.status === 'CANCELADO').length,
      respuesta_mediana_s: q(0.5),
      respuesta_p90_s: q(0.9),
      recepcion_a_despacho_mediana_s: recepcion.length ? Math.round(recepcion[Math.floor(recepcion.length / 2)]) : null,
      eligieron_primera_sugerencia: lista.filter((d) => d.rank === 1).length,
      por_resultado: contar((d) => d.result),
      por_prioridad: contar((d) => d.priority),
      radio_llegada_m: RADIO_LLEGADA_M,
    };
  }
}
