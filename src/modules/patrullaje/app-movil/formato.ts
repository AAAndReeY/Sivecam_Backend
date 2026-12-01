import { enlacesNavegacion } from '../geo.util';

/** Despacho tal como lo recibe la app de la móvil (solo lo que el sereno necesita ver). */
export function despachoParaApp(d: any) {
  return {
    id: d.id,
    estado: d.status as 'ASIGNADO' | 'EN_LUGAR' | 'CERRADO' | 'CANCELADO',
    en_camino: !!d.en_route_at,
    incidencia: {
      codigo: d.incident_code ?? null,
      tipo: d.incident_type ?? null,
      referencia: d.reference ?? null,
      prioridad: d.priority ?? null,
      lat: d.lat,
      lng: d.lng,
    },
    notas: d.notes ?? null,
    asignado_en: d.assigned_at,
    en_camino_en: d.en_route_at ?? null,
    llegada_en: d.arrived_at ?? null,
    cerrado_en: d.closed_at ?? null,
    resultado: d.result ?? null,
    eta_s: d.eta_s ?? null,
    distancia_m: d.distance_m ?? null,
    enlaces: enlacesNavegacion(d),
  };
}
