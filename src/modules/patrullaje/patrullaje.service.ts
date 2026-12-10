import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, Shift } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { GpsRadioService } from '../gps-radio/gps-radio.service';
import { LatLng, haversineM, ordenarParadas, rutaPorCalles } from './geo.util';
import { MovilesService } from './moviles.service';
import { PrediccionClient } from './prediccion.client';
import { TURNOS, turnoActual, ventanaTurno } from './turnos.util';
import { GenerarRutasDto, RutaManualDto } from './dto';
import { AppEventosService } from './app-movil/app-eventos.service';
import { GRUPOS_PESO, bonoZona, pesos } from './motor-rutas';
import { AgregarParadaDto, BloqueoDto, ConfigRutasDto } from './dto';

// Una parada cuenta como visitada si la radio estuvo a esta distancia o menos.
// Dolphin reporta cada ~60 s: a 30 km/h eso son ~500 m, por eso el radio no puede ser muy chico.
export const RADIO_VISITA_M = 120;
// Brecha máxima entre dos reportes para sumar tiempo de permanencia.
const BRECHA_MAX_S = 180;

const incluirParadas = { stops: { orderBy: { order: 'asc' as const } } };
// Revisión del recálculo automático de las rutas inteligentes
const RECALCULO_REVISION_MS = 60_000;
// Una zona a esta distancia de otra ya elegida (o de una parada hecha hace poco) se considera la misma
const MISMA_ZONA_M = 200;

type Candidato = { id: string; lat: number; lng: number; lon?: number; nivel: string; mensaje: string; esperadas: number; prioridad: number; motivo: string };

@Injectable()
export class PatrullajeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PatrullajeService.name);
  private timer: NodeJS.Timeout | null = null;
  private recalculando = false;

  onModuleInit() {
    this.timer = setInterval(() => void this.recalculoAutomatico(), RECALCULO_REVISION_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly gps: GpsRadioService,
    private readonly moviles: MovilesService,
    private readonly prediccion: PrediccionClient,
    private readonly appEventos: AppEventosService,
  ) {}

  /** La app de esa móvil vuelve a pedir su ruta (nueva, reemplazada o anulada). */
  private avisarRutaApp(issi: string, motivo: 'nueva' | 'anulada' | 'recalculada' | 'cambiada') {
    this.appEventos.emitir(issi, 'ruta', { motivo });
  }

  private resolverTurno(turno?: Shift, fecha?: string) {
    const actual = turnoActual();
    return { shift: turno ?? actual.shift, fecha: fecha ?? actual.fecha };
  }

  async estado() {
    const actual = turnoActual();
    const [motor, moviles] = await Promise.all([
      this.prediccion.estado().catch(() => null),
      this.moviles.resumen(),
    ]);
    return {
      turno_actual: { ...actual, ...TURNOS[actual.shift] },
      turnos: TURNOS,
      motor_predictivo: motor,
      moviles,
      radio_visita_m: RADIO_VISITA_M,
    };
  }

  /** Zonas de riesgo del turno repartidas por jurisdicción (`porJurisdiccion` zonas en cada una), para el mapa. */
  async hotspots(turno?: Shift, porJurisdiccion = 5) {
    const shift = turno ?? turnoActual().shift;
    const jurs = await this.prediccion.listaJurisdicciones();
    const partes = await Promise.all(
      jurs.map((j) =>
        this.prediccion
          .hotspots({ turno: TURNOS[shift].clave, top: porJurisdiccion, jurisdiccionId: j.id })
          .then((r) => r.rows)
          .catch(() => []),
      ),
    );
    return { turno: shift, por_jurisdiccion: porJurisdiccion, rows: partes.flat() };
  }

  jurisdicciones() {
    return this.prediccion.jurisdiccionesGeojson();
  }

  async listarPlanes(fecha?: string, turno?: Shift, todos = false) {
    const t = this.resolverTurno(turno, fecha);
    return this.prisma.patrolPlan.findMany({
      where: {
        date: new Date(t.fecha),
        shift: t.shift,
        ...(todos ? {} : { status: 'ACTIVO' as const }),
      },
      include: incluirParadas,
      orderBy: [{ jurisdiction: 'asc' }, { source: 'desc' }, { unit_code: 'asc' }],
    });
  }

  // ─── Ruta inteligente ──────────────────────────────────────────────────────
  async generar(dto: GenerarRutasDto, usuario?: string) {
    const { shift, fecha } = this.resolverTurno(dto.turno, dto.fecha);
    const paradas = dto.paradas_por_movil ?? 6;
    const permanencia = dto.permanencia_min ?? 10;

    // Las móviles con ruta MANUAL activa en este turno la conservan (la orden tiene prioridad).
    const conManual = new Set(
      (
        await this.prisma.patrolPlan.findMany({
          where: { date: new Date(fecha), shift, source: 'MANUAL', status: 'ACTIVO' },
          select: { unit_issi: true },
        })
      ).map((p) => p.unit_issi),
    );
    const moviles = (await this.moviles.enLinea()).filter(
      (m) => !conManual.has(m.issi) && (!dto.issis?.length || dto.issis.includes(m.issi)),
    );
    if (!moviles.length) {
      throw new BadRequestException('No hay móviles con GPS en línea (o todas tienen ruta manual) para generar rutas');
    }

    // Cada móvil patrulla SU jurisdicción: la del polígono (GeoJSON) donde está ahora.
    const porJur = new Map<number, typeof moviles>();
    for (const m of moviles) {
      if (!m.jurisdiccion) continue;
      porJur.set(m.jurisdiccion.id, [...(porJur.get(m.jurisdiccion.id) ?? []), m]);
    }
    if (!porJur.size) throw new BadRequestException('No se pudo ubicar a las móviles en una jurisdicción (motor predictivo sin conexión)');

    // Zonas de riesgo del turno, pedidas por jurisdicción (el nivel alto/medio/bajo es relativo a esa jurisdicción),
    // con el peso por tipo de los hechos recientes, las alertas de cámaras y sin las calles bloqueadas.
    const asignadas = new Map<string, any[]>(moviles.map((m) => [m.issi, []]));
    let hs: { version: number; origen: string } = { version: 0, origen: '' };
    let zonasMotor = 0;
    const ctx = await this.contextoMotor();
    for (const [jurId, ms] of porJur) {
      const r = await this.candidatos(jurId, shift, Math.ceil(ms.length * paradas * 1.5), ctx);
      hs = r;
      zonasMotor += r.rows.length;
      const candidatos = r.rows;
      // Dentro de la jurisdicción: cada zona (de mayor a menor riesgo) va a la móvil más cercana con cupo.
      for (const z of candidatos) {
        let mejor: (typeof moviles)[number] | null = null;
        let dMin = Infinity;
        for (const m of ms) {
          if (asignadas.get(m.issi)!.length >= paradas) continue;
          const d = haversineM(m, z);
          if (d < dMin) {
            dMin = d;
            mejor = m;
          }
        }
        if (!mejor) break;
        asignadas.get(mejor.issi)!.push(z);
      }
    }
    const todas = await this.prediccion.listaJurisdicciones().catch((): { id: number; nombre: string }[] => []);
    // Jurisdicciones sin ninguna móvil con GPS (las que solo tienen móviles con ruta manual no cuentan como vacías).
    const conMovil = new Set((await this.moviles.enLinea()).map((m) => m.jurisdiccion?.id));
    const sinMovil = todas.filter((j) => !conMovil.has(j.id)).map((j) => j.nombre);

    const creados: any[] = [];
    for (const m of moviles) {
      const zonas = asignadas.get(m.issi)!;
      if (!zonas.length) continue;
      const orden = ordenarParadas<LatLng & any>({ lat: m.lat, lng: m.lng }, zonas);
      const ruta = await rutaPorCalles([{ lat: m.lat, lng: m.lng }, ...orden]);
      const plan = await this.prisma.$transaction(async (tx) => {
        await tx.patrolPlan.updateMany({
          where: { date: new Date(fecha), shift, unit_issi: m.issi, source: 'AUTO', status: 'ACTIVO' },
          data: { status: 'REEMPLAZADO' },
        });
        return tx.patrolPlan.create({
          data: {
            date: new Date(fecha),
            shift,
            source: 'AUTO',
            unit_issi: m.issi,
            unit_code: m.codigo,
            unit_type: m.subtipo,
            jurisdiction_id: m.jurisdiccion?.id,
            jurisdiction: m.jurisdiccion?.nombre,
            title: `Ruta inteligente ${TURNOS[shift].clave.toLowerCase()} – ${m.codigo}`,
            route: ruta.geometry as Prisma.InputJsonValue,
            distance_m: ruta.distance_m,
            duration_s: ruta.duration_s,
            model_version: `motor v${hs.version} · datos al ${hs.origen}`,
            created_by: usuario,
            recalculated_at: new Date(),
            stops: {
              create: orden.map((z, i) => ({
                order: i + 1,
                lat: z.lat,
                lng: z.lng,
                cell_id: z.id,
                level: z.nivel,
                reason: z.motivo,
                dwell_min: permanencia,
              })),
            },
          },
          include: incluirParadas,
        });
      });
      creados.push({ ...plan, ruta_fuente: ruta.fuente });
      this.avisarRutaApp(m.issi, 'nueva');
    }

    await this.audit.log({
      action: 'GENERAR_RUTAS',
      entity: 'PatrolPlan',
      entity_id: `${fecha}/${shift}`,
      changes: { moviles: creados.length, paradas_por_movil: paradas, zonas_motor: zonasMotor, jurisdicciones_sin_movil: sinMovil },
      performed_by: usuario,
    });
    return {
      fecha,
      turno: shift,
      moviles_en_linea: moviles.length,
      moviles_con_ruta_manual: conManual.size,
      jurisdicciones_sin_movil: sinMovil,
      planes: creados,
    };
  }

  // ─── Ruta manual (orden de subgerencia / alcaldía) ─────────────────────────
  async crearManual(dto: RutaManualDto, usuario?: string) {
    const { shift, fecha } = this.resolverTurno(dto.turno, dto.fecha);
    const movil = await this.moviles.buscar(dto.issi);
    if (!movil) throw new NotFoundException(`No existe una radio de vehículo con ISSI ${dto.issi}`);

    let paradas = dto.paradas.map((p) => ({ ...p }));
    const inicio = movil.lat != null && movil.lng != null ? { lat: movil.lat, lng: movil.lng } : null;
    if (dto.optimizar_orden) paradas = ordenarParadas(inicio ?? paradas[0], paradas);
    const ruta = await rutaPorCalles(inicio ? [inicio, ...paradas] : paradas);

    const plan = await this.prisma.$transaction(async (tx) => {
      // La orden manda: reemplaza cualquier ruta activa de esa móvil en ese turno.
      await tx.patrolPlan.updateMany({
        where: { date: new Date(fecha), shift, unit_issi: movil.issi, status: 'ACTIVO' },
        data: { status: 'REEMPLAZADO' },
      });
      return tx.patrolPlan.create({
        data: {
          date: new Date(fecha),
          shift,
          source: 'MANUAL',
          unit_issi: movil.issi,
          unit_code: movil.codigo,
          unit_type: movil.subtipo,
          jurisdiction_id: movil.jurisdiccion?.id,
          jurisdiction: movil.jurisdiccion?.nombre,
          title: dto.titulo,
          ordered_by: dto.ordenado_por,
          order_ref: dto.documento,
          notes: dto.notas,
          route: ruta.geometry as Prisma.InputJsonValue,
          distance_m: ruta.distance_m,
          duration_s: ruta.duration_s,
          created_by: usuario,
          stops: {
            create: paradas.map((p, i) => ({
              order: i + 1,
              lat: p.lat,
              lng: p.lng,
              reason: p.motivo,
              dwell_min: p.permanencia_min ?? 10,
            })),
          },
        },
        include: incluirParadas,
      });
    });

    await this.audit.log({
      action: 'CREAR_RUTA_MANUAL',
      entity: 'PatrolPlan',
      entity_id: plan.id,
      changes: { movil: movil.codigo, ordenado_por: dto.ordenado_por, documento: dto.documento, paradas: paradas.length },
      performed_by: usuario,
    });
    this.avisarRutaApp(movil.issi, 'nueva');
    return { ...plan, ruta_fuente: ruta.fuente, movil_en_linea: movil.en_linea };
  }

  async anular(id: string, usuario?: string) {
    const plan = await this.prisma.patrolPlan.findUnique({ where: { id } });
    if (!plan) throw new NotFoundException('Ruta no encontrada');
    const r = await this.prisma.patrolPlan.update({ where: { id }, data: { status: 'ANULADO' } });
    await this.audit.log({ action: 'ANULAR_RUTA', entity: 'PatrolPlan', entity_id: id, performed_by: usuario });
    this.avisarRutaApp(plan.unit_issi, 'anulada');
    return r;
  }

  // ─── Cumplimiento con el histórico GPS de la radio ─────────────────────────
  /** `desdeInicioTurno`: cuenta también lo recorrido antes de crear la ruta (¿ya pasaron hoy por esas zonas?). */
  async verificar(id: string, desdeInicioTurno = false) {
    const plan = await this.prisma.patrolPlan.findUnique({ where: { id }, include: incluirParadas });
    if (!plan) throw new NotFoundException('Ruta no encontrada');
    const fecha = plan.date.toISOString().slice(0, 10);
    const v = ventanaTurno(fecha, plan.shift);
    const desde = desdeInicioTurno ? v.inicio : new Date(Math.max(v.inicio.getTime(), plan.created_at.getTime()));
    const hasta = new Date(Math.min(v.fin.getTime(), Date.now()));
    if (hasta <= desde) return this.resumenCumplimiento(plan, 0, 'El turno aún no empieza');

    // Radio (Dolphin) y/o GPS del celular de la app; las móviles sin radio (APP-…) solo tienen el del celular
    const puntos = (await this.moviles.recorrido('MOVIL', plan.unit_issi, desde, hasta))
      .filter((p) => p.t >= desde && p.t <= hasta);

    const ahora = new Date();
    for (const s of plan.stops) {
      let minDist = Infinity;
      let visita: Date | null = null;
      let permanencia = 0;
      let previo: Date | null = null;
      for (const p of puntos) {
        const d = haversineM(s, p);
        if (d < minDist) minDist = d;
        if (d <= RADIO_VISITA_M) {
          visita ??= p.t;
          if (previo) {
            const gap = (p.t.getTime() - previo.getTime()) / 1000;
            if (gap > 0 && gap <= BRECHA_MAX_S) permanencia += gap;
          }
          previo = p.t;
        } else {
          previo = null;
        }
      }
      // Cuenta como visitada si permaneció lo planificado (con 20 % de tolerancia). La que cerró la app con su
      // reporte (área despejada o novedad) se respeta tal cual.
      const cumplio = visita && permanencia >= s.dwell_min * 60 * 0.8;
      await this.prisma.patrolStop.update({
        where: { id: s.id },
        data: {
          visited_at: s.completed_at ? (s.visited_at ?? s.completed_at) : cumplio ? visita : null,
          dwell_s: Math.round(permanencia),
          min_dist_m: Number.isFinite(minDist) ? Math.round(minDist) : null,
          checked_at: ahora,
        },
      });
    }
    const actualizado = await this.prisma.patrolPlan.findUnique({ where: { id }, include: incluirParadas });
    return this.resumenCumplimiento(actualizado!, puntos.length, undefined, desde);
  }

  async verificarTurno(fecha?: string, turno?: Shift, desdeInicioTurno = false) {
    const planes = await this.listarPlanes(fecha, turno);
    const out: any[] = [];
    for (const p of planes) {
      try {
        out.push(await this.verificar(p.id, desdeInicioTurno));
      } catch (e: any) {
        this.logger.warn(`No se pudo verificar ${p.unit_code}: ${e?.message}`);
        out.push({ plan: p, error: 'No se pudo consultar el histórico GPS' });
      }
    }
    const total = out.reduce((s, r) => s + (r.paradas ?? 0), 0);
    const visitadas = out.reduce((s, r) => s + (r.visitadas ?? 0), 0);
    // Porcentaje por jurisdicción (para ver qué zona quedó descubierta) y por móvil
    const porJur = new Map<string, { jurisdiccion: string; moviles: number; paradas: number; visitadas: number }>();
    for (const r of out) {
      const k = r.plan?.jurisdiction ?? 'Sin jurisdicción';
      const e = porJur.get(k) ?? { jurisdiccion: k, moviles: 0, paradas: 0, visitadas: 0 };
      e.moviles++;
      e.paradas += r.paradas ?? 0;
      e.visitadas += r.visitadas ?? 0;
      porJur.set(k, e);
    }
    return {
      planes: out,
      paradas: total,
      visitadas,
      pct: total ? Math.round((100 * visitadas) / total) : null,
      por_jurisdiccion: [...porJur.values()].map((e) => ({ ...e, pct: e.paradas ? Math.round((100 * e.visitadas) / e.paradas) : null })).sort((a, b) => a.jurisdiccion.localeCompare(b.jurisdiccion)),
      por_movil: out.map((r) => ({ unidad: r.plan?.unit_code, jurisdiccion: r.plan?.jurisdiction, paradas: r.paradas ?? 0, visitadas: r.visitadas ?? 0, pct: r.pct ?? null, error: r.error ?? null })),
    };
  }

  private resumenCumplimiento(plan: any, puntosGps: number, nota?: string, desde?: Date) {
    const visitadas = plan.stops.filter((s: any) => s.visited_at).length;
    return {
      plan,
      puntos_gps: puntosGps,
      paradas: plan.stops.length,
      visitadas,
      pct: plan.stops.length ? Math.round((100 * visitadas) / plan.stops.length) : null,
      nota,
      medido_desde: desde ?? null,
    };
  }

  // ─── Motor de rutas: configuración, recálculo, fijar, puntos, bloqueos ────
  async config() {
    const c = (await this.prisma.patrolConfig.findUnique({ where: { id: 1 } })) ?? (await this.prisma.patrolConfig.create({ data: { id: 1 } }));
    const p = pesos(c.weights as any);
    return {
      ...c,
      pesos: (Object.keys(GRUPOS_PESO) as (keyof typeof GRUPOS_PESO)[]).map((k) => ({ grupo: k, etiqueta: GRUPOS_PESO[k].etiqueta, peso: p[k], defecto: GRUPOS_PESO[k].defecto })),
    };
  }

  async guardarConfig(dto: ConfigRutasDto, usuario?: string) {
    const actual = await this.config();
    const data = {
      weights: dto.pesos ? { ...pesos(actual.weights as any), ...dto.pesos } : (actual.weights ?? undefined),
      recalc_min: dto.recalcular_min === undefined ? actual.recalc_min : dto.recalcular_min,
      heat_hours: dto.horas_calor ?? actual.heat_hours,
      no_repeat_min: dto.no_repetir_min ?? actual.no_repeat_min,
      use_camera_alerts: dto.alertas_camaras ?? actual.use_camera_alerts,
      allow_shared: dto.repetir_zonas ?? actual.allow_shared,
      updated_by: usuario,
    };
    await this.prisma.patrolConfig.update({ where: { id: 1 }, data: data as any });
    await this.audit.log({ action: 'CONFIGURAR_MOTOR_RUTAS', entity: 'PatrolConfig', entity_id: '1', changes: dto as any, performed_by: usuario });
    return this.config();
  }

  /** Lo que el motor necesita una vez por generación: pesos, hechos recientes, alertas de cámaras y bloqueos. */
  private async contextoMotor() {
    const cfg = await this.config();
    const horas = cfg.heat_hours;
    const [hechos, camaras, bloqueos] = await Promise.all([
      this.prediccion
        .incidenciasRecientes(horas, 20000)
        .catch(() => this.prediccion.incidenciasRecientes(Math.min(72, horas), 2000))
        .then((r) => (r.rows ?? []).map((h: any) => ({ lat: h.lat, lng: h.lon ?? h.lng, grupo: h.grupo })))
        .catch(() => [] as { lat: number; lng: number; grupo: string }[]),
      cfg.use_camera_alerts
        ? // Las alertas de cámara son de ahora: como mucho las de las últimas 72 h aunque la ventana de delitos sea de un mes
          this.prisma.patrolAlert.findMany({ where: { type: 'ALERTA_CAMARA', started_at: { gte: new Date(Date.now() - Math.min(72, horas) * 3600 * 1000) }, lat: { not: null } } })
        : Promise.resolve([]),
      this.bloqueosActivos(),
    ]);
    return { cfg, pesos: pesos(cfg.weights as any), hechos, camaras, bloqueos };
  }

  /**
   * Zonas candidatas de una jurisdicción, ya ordenadas por prioridad: riesgo delictivo del motor × peso de los hechos
   * recientes cercanos (±15 % al azar para que la ruta no sea predecible), más las alertas de cámaras como punto
   * caliente; sin las que caen en un bloqueo.
   */
  private async candidatos(jurId: number, shift: Shift, top: number, ctx: Awaited<ReturnType<PatrullajeService['contextoMotor']>>) {
    const r = await this.prediccion.hotspots({ turno: TURNOS[shift].clave, top: Math.min(200, Math.max(10, top)), minDistM: 350, jurisdiccionId: jurId });
    const bloqueada = (p: LatLng) => ctx.bloqueos.some((b) => haversineM(b, p) <= b.radius_m);
    const rows: Candidato[] = r.rows
      .map((h: any) => {
        const z = { lat: h.lat, lng: h.lon };
        const b = bonoZona(z, ctx.hechos, ctx.pesos);
        return {
          ...h,
          ...z,
          prioridad: h.esperadas * b.factor * (0.85 + 0.3 * Math.random()),
          motivo: `${h.mensaje} (≈${h.esperadas} incidencias esperadas en el turno${b.detalle.length ? `; recientes: ${b.detalle.join(', ')}` : ''})`,
        };
      })
      .filter((z: Candidato) => !bloqueada(z));
    // Alertas de cámaras (MIT) dentro de esta jurisdicción: van primero
    const tope = rows.reduce((m, z) => Math.max(m, z.prioridad), 1);
    for (const a of ctx.camaras) {
      const p = { lat: a.lat!, lng: a.lng! };
      if (bloqueada(p)) continue;
      const j = await this.prediccion.jurisdiccionDe(p).catch(() => null);
      if (j?.id !== jurId) continue;
      if (rows.some((z) => z.id.startsWith('cam-') && haversineM(z, p) < MISMA_ZONA_M)) continue;
      rows.push({ id: `cam-${a.id}`, ...p, nivel: 'ALTO', mensaje: a.message, esperadas: 0, prioridad: tope * 1.2, motivo: a.message });
    }
    rows.sort((a, b) => b.prioridad - a.prioridad);
    return { version: r.version, origen: r.origen, rows };
  }

  private bloqueosActivos() {
    return this.prisma.blockedPoint.findMany({ where: { removed_at: null, OR: [{ until: null }, { until: { gt: new Date() } }] }, orderBy: { created_at: 'desc' } });
  }

  private hecha(s: { completed_at: Date | null; visited_at: Date | null }) {
    return !!(s.completed_at || s.visited_at);
  }

  /**
   * Recalcula las paradas pendientes de una ruta inteligente: conserva las hechas y la parada donde está ahora,
   * elige zonas nuevas (sin repetir lo visitado hace menos de `no_repeat_min` ni las zonas de otras móviles de la
   * jurisdicción) y vuelve a trazar el recorrido desde donde está la móvil. La ruta sigue siendo la misma (mismo id).
   */
  async recalcular(id: string, usuario = 'SISTEMA') {
    const plan = await this.prisma.patrolPlan.findUnique({ where: { id }, include: incluirParadas });
    if (!plan) throw new NotFoundException('Ruta no encontrada');
    if (plan.status !== 'ACTIVO') throw new ConflictException('La ruta no está activa');
    if (plan.source !== 'AUTO') throw new ConflictException('Las rutas manuales no se recalculan: son una orden');
    if (!plan.jurisdiction_id) throw new ConflictException('La ruta no tiene jurisdicción');
    const movil = await this.moviles.buscar(plan.unit_issi);
    const ctx = await this.contextoMotor();
    const conservar = plan.stops.filter((s) => this.hecha(s) || (s.arrived_at && !this.hecha(s)));
    const pendientes = plan.stops.filter((s) => !conservar.includes(s));
    const objetivo = Math.max(pendientes.length, 1);
    const limiteRepetir = Date.now() - ctx.cfg.no_repeat_min * 60_000;
    const recientes = conservar.filter((s) => (s.completed_at ?? s.visited_at ?? s.arrived_at)!.getTime() >= limiteRepetir || !this.hecha(s));
    // Zonas de las otras móviles de la jurisdicción (para no mandar dos a lo mismo)
    const otras = ctx.cfg.allow_shared
      ? []
      : await this.prisma.patrolStop.findMany({
          where: { plan: { id: { not: plan.id }, status: 'ACTIVO', date: plan.date, shift: plan.shift, jurisdiction_id: plan.jurisdiction_id }, completed_at: null, visited_at: null },
        });
    const r = await this.candidatos(plan.jurisdiction_id, plan.shift, objetivo * 4, ctx);
    const elegidas: Candidato[] = [];
    for (const z of r.rows) {
      if (elegidas.length >= objetivo) break;
      const cerca = (l: LatLng[]) => l.some((x) => haversineM(x, z) < MISMA_ZONA_M);
      if (cerca(recientes) || cerca(otras) || cerca(elegidas)) continue;
      elegidas.push(z);
    }
    if (!elegidas.length) throw new ConflictException('El motor no encontró zonas nuevas para esta móvil');
    const inicio = movil?.lat != null && movil?.lng != null ? { lat: movil.lat, lng: movil.lng } : (conservar[conservar.length - 1] ?? plan.stops[0]);
    const enParada = conservar.find((s) => !this.hecha(s));
    const orden = ordenarParadas<Candidato>(enParada ?? inicio, elegidas);
    const ruta = await rutaPorCalles([inicio, ...(enParada ? [enParada] : []), ...orden]);
    const dwell = plan.stops[0]?.dwell_min ?? 10;
    const base = conservar.length;
    const nuevo = await this.prisma.$transaction(async (tx) => {
      await tx.patrolStop.deleteMany({ where: { id: { in: pendientes.map((s) => s.id) } } });
      // Las que se conservan quedan primero, en el orden en que se hicieron
      const ordenadas = [...conservar].sort((a, b) => Number(!this.hecha(a)) - Number(!this.hecha(b)) || a.order - b.order);
      for (const [i, s] of ordenadas.entries()) await tx.patrolStop.update({ where: { id: s.id }, data: { order: i + 1 } });
      await tx.patrolStop.createMany({
        data: orden.map((z, i) => ({ plan_id: plan.id, order: base + i + 1, lat: z.lat, lng: z.lng, cell_id: z.id, level: z.nivel, reason: z.motivo, dwell_min: dwell })),
      });
      return tx.patrolPlan.update({
        where: { id: plan.id },
        data: {
          route: ruta.geometry as Prisma.InputJsonValue,
          distance_m: ruta.distance_m,
          duration_s: ruta.duration_s,
          revision: { increment: 1 },
          recalculated_at: new Date(),
          model_version: `motor v${r.version} · datos al ${r.origen}`,
        },
        include: incluirParadas,
      });
    });
    await this.audit.log({
      action: usuario === 'SISTEMA' ? 'RECALCULO_AUTOMATICO_RUTA' : 'RECALCULAR_RUTA',
      entity: 'PatrolPlan',
      entity_id: plan.id,
      changes: { movil: plan.unit_code, revision: nuevo.revision, conservadas: base, nuevas: orden.length },
      performed_by: usuario,
    });
    this.avisarRutaApp(plan.unit_issi, 'recalculada');
    return nuevo;
  }

  /** Cada minuto: recalcula las rutas inteligentes activas que cumplieron el intervalo (si está configurado). */
  async recalculoAutomatico() {
    if (this.recalculando) return;
    this.recalculando = true;
    try {
      const cfg = await this.prisma.patrolConfig.findUnique({ where: { id: 1 } });
      if (!cfg?.recalc_min) return;
      const t = turnoActual();
      const limite = new Date(Date.now() - cfg.recalc_min * 60_000);
      const planes = await this.prisma.patrolPlan.findMany({
        where: { date: new Date(t.fecha), shift: t.shift, status: 'ACTIVO', source: 'AUTO', locked: false, OR: [{ recalculated_at: null, created_at: { lt: limite } }, { recalculated_at: { lt: limite } }] },
        select: { id: true, unit_issi: true, unit_code: true },
      });
      if (!planes.length) return;
      const moviles = new Map((await this.moviles.listar()).map((m) => [m.issi, m]));
      for (const p of planes) {
        const m = moviles.get(p.unit_issi);
        // En despacho la ruta está en pausa; sin GPS no hay desde dónde trazar
        if (!m?.en_linea || m.despacho_abierto) continue;
        try {
          await this.recalcular(p.id);
        } catch (e: any) {
          this.logger.warn(`Recálculo automático de ${p.unit_code} falló: ${e?.message}`);
        }
      }
    } catch (e: any) {
      this.logger.warn(`Recálculo automático falló: ${e?.message}`);
    } finally {
      this.recalculando = false;
    }
  }

  /** Fijar: el recálculo automático no toca esta ruta (o la vuelve a liberar). */
  async fijar(id: string, fijar: boolean, usuario?: string) {
    const plan = await this.prisma.patrolPlan.findUnique({ where: { id } });
    if (!plan) throw new NotFoundException('Ruta no encontrada');
    const r = await this.prisma.patrolPlan.update({ where: { id }, data: { locked: fijar, locked_by: fijar ? usuario : null }, include: incluirParadas });
    await this.audit.log({ action: fijar ? 'FIJAR_RUTA' : 'LIBERAR_RUTA', entity: 'PatrolPlan', entity_id: id, changes: { movil: plan.unit_code }, performed_by: usuario });
    return r;
  }

  /** Vuelve a trazar la ruta desde la móvil por las paradas pendientes (tras agregar o quitar una). */
  private async retrazar(planId: string, motivoAudit: string, cambios: Record<string, any>, usuario?: string) {
    const plan = await this.prisma.patrolPlan.findUnique({ where: { id: planId }, include: incluirParadas });
    if (!plan) throw new NotFoundException('Ruta no encontrada');
    const movil = await this.moviles.buscar(plan.unit_issi);
    const hechas = plan.stops.filter((s) => this.hecha(s));
    const enParada = plan.stops.find((s) => s.arrived_at && !this.hecha(s));
    const pendientes = plan.stops.filter((s) => !this.hecha(s) && s !== enParada);
    const inicio = movil?.lat != null && movil?.lng != null ? { lat: movil.lat, lng: movil.lng } : (enParada ?? pendientes[0] ?? plan.stops[0]);
    const orden = ordenarParadas(enParada ?? inicio, pendientes);
    const todas = [...hechas, ...(enParada ? [enParada] : []), ...orden];
    const ruta = await rutaPorCalles([inicio, ...(enParada ? [enParada] : []), ...orden]);
    const r = await this.prisma.$transaction(async (tx) => {
      for (const [i, s] of todas.entries()) await tx.patrolStop.update({ where: { id: s.id }, data: { order: i + 1 } });
      return tx.patrolPlan.update({
        where: { id: planId },
        data: { route: ruta.geometry as Prisma.InputJsonValue, distance_m: ruta.distance_m, duration_s: ruta.duration_s, revision: { increment: 1 }, recalculated_at: new Date() },
        include: incluirParadas,
      });
    });
    await this.audit.log({ action: motivoAudit, entity: 'PatrolPlan', entity_id: planId, changes: { movil: plan.unit_code, ...cambios }, performed_by: usuario });
    this.avisarRutaApp(plan.unit_issi, 'cambiada');
    return r;
  }

  /** El operador agrega un punto a una ruta activa. La ruta queda fijada (el recálculo no se lo quita). */
  async agregarParada(planId: string, dto: AgregarParadaDto, usuario?: string) {
    const plan = await this.prisma.patrolPlan.findUnique({ where: { id: planId }, include: incluirParadas });
    if (!plan || plan.status !== 'ACTIVO') throw new NotFoundException('Ruta activa no encontrada');
    await this.prisma.patrolStop.create({
      data: { plan_id: planId, order: plan.stops.length + 1, lat: dto.lat, lng: dto.lng, reason: dto.motivo?.trim() || 'Punto agregado por la central', level: 'ALTO', dwell_min: dto.permanencia_min ?? plan.stops[0]?.dwell_min ?? 10 },
    });
    if (plan.source === 'AUTO' && !plan.locked) await this.prisma.patrolPlan.update({ where: { id: planId }, data: { locked: true, locked_by: usuario } });
    return this.retrazar(planId, 'AGREGAR_PARADA', { lat: dto.lat, lng: dto.lng, motivo: dto.motivo }, usuario);
  }

  /** Quita una parada pendiente de una ruta activa. */
  async quitarParada(stopId: string, usuario?: string) {
    const s = await this.prisma.patrolStop.findUnique({ where: { id: stopId }, include: { plan: { include: incluirParadas } } });
    if (!s || s.plan.status !== 'ACTIVO') throw new NotFoundException('Parada no encontrada en una ruta activa');
    if (this.hecha(s)) throw new ConflictException('Esa parada ya se hizo');
    if (s.plan.stops.filter((x) => !this.hecha(x)).length <= 1) throw new ConflictException('Es la última parada pendiente: mejor anula la ruta');
    await this.prisma.patrolStop.delete({ where: { id: stopId } });
    if (s.plan.source === 'AUTO' && !s.plan.locked) await this.prisma.patrolPlan.update({ where: { id: s.plan_id }, data: { locked: true, locked_by: usuario } });
    return this.retrazar(s.plan_id, 'QUITAR_PARADA', { parada: s.order, motivo: s.reason }, usuario);
  }

  /** Vuelve a mandar la ruta a la app de la móvil (la app la vuelve a pedir y avisa al sereno). */
  async enviarRuta(id: string, usuario?: string) {
    const plan = await this.prisma.patrolPlan.findUnique({ where: { id } });
    if (!plan || plan.status !== 'ACTIVO') throw new NotFoundException('Ruta activa no encontrada');
    const conectados = this.appEventos.conectados(plan.unit_issi);
    this.avisarRutaApp(plan.unit_issi, 'nueva');
    await this.audit.log({ action: 'ENVIAR_RUTA_APP', entity: 'PatrolPlan', entity_id: id, changes: { movil: plan.unit_code, celulares: conectados }, performed_by: usuario });
    return { enviada: conectados > 0, celulares: conectados };
  }

  // ─── Calles bloqueadas ──────────────────────────────────────────────────
  async bloqueos() {
    return this.bloqueosActivos();
  }

  /** Bloquea una calle o punto: las rutas activas pierden las paradas que caen ahí y se vuelven a trazar. */
  async bloquear(dto: BloqueoDto, usuario?: string) {
    const b = await this.prisma.blockedPoint.create({
      data: {
        lat: dto.lat,
        lng: dto.lng,
        radius_m: dto.radio_m ?? 150,
        reason: dto.motivo.trim(),
        until: dto.horas ? new Date(Date.now() + dto.horas * 3600 * 1000) : null,
        created_by: usuario,
      },
    });
    await this.audit.log({ action: 'BLOQUEAR_CALLE', entity: 'BlockedPoint', entity_id: b.id, changes: { motivo: b.reason, radio_m: b.radius_m, horas: dto.horas ?? null }, performed_by: usuario });
    const t = turnoActual();
    const planes = await this.prisma.patrolPlan.findMany({ where: { date: new Date(t.fecha), shift: t.shift, status: 'ACTIVO' }, include: incluirParadas });
    const afectadas: string[] = [];
    for (const p of planes) {
      const caen = p.stops.filter((s) => !this.hecha(s) && !s.arrived_at && haversineM(s, b) <= b.radius_m);
      if (!caen.length) {
        if (p.route && Array.isArray(p.route) && (p.route as [number, number][]).some(([la, ln]) => haversineM({ lat: la, lng: ln }, b) <= b.radius_m)) {
          this.avisarRutaApp(p.unit_issi, 'cambiada'); // pasa por ahí: la app muestra el bloqueo
        }
        continue;
      }
      if (p.stops.filter((s) => !this.hecha(s)).length - caen.length < 1) continue; // no dejar la ruta vacía
      await this.prisma.patrolStop.deleteMany({ where: { id: { in: caen.map((s) => s.id) } } });
      await this.retrazar(p.id, 'QUITAR_PARADA_BLOQUEO', { bloqueo: b.reason, paradas: caen.map((s) => s.order) }, usuario);
      afectadas.push(p.unit_code ?? p.unit_issi);
    }
    return { bloqueo: b, rutas_afectadas: afectadas };
  }

  async desbloquear(id: string, usuario?: string) {
    const b = await this.prisma.blockedPoint.update({ where: { id }, data: { removed_at: new Date() } });
    await this.audit.log({ action: 'DESBLOQUEAR_CALLE', entity: 'BlockedPoint', entity_id: id, changes: { motivo: b.reason }, performed_by: usuario });
    return b;
  }

  // ─── Alertas de cámaras (MIT) ───────────────────────────────────────────
  /** El monitor de cámaras marca un hecho visto en cámara: alerta en la central y punto caliente para las rutas. */
  async alertaCamara(dto: { lat: number; lng: number; camara?: string; nota: string }, usuario?: string) {
    const a = await this.prisma.patrolAlert.create({
      data: {
        type: 'ALERTA_CAMARA',
        lat: dto.lat,
        lng: dto.lng,
        jurisdiction: (await this.prediccion.jurisdiccionDe(dto).catch(() => null))?.nombre ?? null,
        message: `Alerta de cámara${dto.camara ? ` ${dto.camara}` : ''}: ${dto.nota.trim()}`,
      },
    });
    await this.audit.log({ action: 'ALERTA_CAMARA', entity: 'PatrolAlert', entity_id: a.id, changes: { camara: dto.camara ?? null, nota: dto.nota }, performed_by: usuario });
    return a;
  }

  // ─── Mensajes a la app de la móvil ──────────────────────────────────────
  async enviarMensaje(issi: string, texto: string, usuario?: string) {
    const m = await this.moviles.buscar(issi);
    if (!m) throw new NotFoundException('Móvil no encontrada');
    const msg = await this.prisma.unitMessage.create({ data: { unit_issi: issi, unit_code: m.codigo, text: texto.trim(), sent_by: usuario } });
    const celulares = this.appEventos.conectados(issi);
    this.appEventos.emitir(issi, 'mensaje', { id: msg.id, texto: msg.text, de: usuario ?? 'Central', enviado: msg.created_at });
    await this.audit.log({ action: 'MENSAJE_A_MOVIL', entity: 'UnitMessage', entity_id: msg.id, changes: { movil: m.codigo, texto: msg.text, celulares }, performed_by: usuario });
    return { ...msg, celulares };
  }

  mensajes(issi?: string, horas = 12) {
    return this.prisma.unitMessage.findMany({
      where: { ...(issi ? { unit_issi: issi } : {}), created_at: { gte: new Date(Date.now() - horas * 3600 * 1000) } },
      orderBy: { created_at: 'desc' },
      take: 100,
    });
  }
}
