import { haversineM, LatLng } from './geo.util';

/**
 * Peso por tipo de DELITO para el motor de rutas inteligentes. Solo cuentan las incidencias delictivas (los mismos
 * subtipos que la capa "Incidencias Delictivas" y que las zonas de riesgo); el grupo es el tipo de delito que da el
 * motor predictivo. Una zona de riesgo con delitos recientes de un tipo pesado cerca sube de prioridad.
 */
export const GRUPOS_PESO = {
  VIDA: { etiqueta: 'Homicidio y sicariato', defecto: 10 },
  SECUESTRO: { etiqueta: 'Secuestro y contra la libertad', defecto: 10 },
  ROBO: { etiqueta: 'Robos', defecto: 9 },
  EXTORSION: { etiqueta: 'Extorsión y estafa', defecto: 8 },
  BANDAS: { etiqueta: 'Bandas y barras', defecto: 8 },
  HURTO: { etiqueta: 'Hurtos', defecto: 7 },
  DROGAS: { etiqueta: 'Drogas', defecto: 6 },
  DANOS: { etiqueta: 'Daños a la propiedad', defecto: 5 },
} as const;
export type GrupoPeso = keyof typeof GRUPOS_PESO;

/** Hechos recientes a esta distancia de una zona suman a su prioridad. */
export const RADIO_PESO_M = 300;
/** Cuánto sube la prioridad por cada hecho de peso 10 cerca (+25 %). */
const FACTOR_PESO = 0.25;

export function pesos(guardados: Record<string, number> | null | undefined): Record<GrupoPeso, number> {
  const out = {} as Record<GrupoPeso, number>;
  for (const k of Object.keys(GRUPOS_PESO) as GrupoPeso[]) {
    const v = Number(guardados?.[k]);
    out[k] = Number.isFinite(v) ? Math.max(0, Math.min(10, Math.round(v))) : GRUPOS_PESO[k].defecto;
  }
  return out;
}

/** Multiplicador de prioridad de una zona según los hechos recientes cercanos y su peso, y el detalle para el motivo. */
export function bonoZona(z: LatLng, hechos: { lat: number; lng: number; grupo?: string | null }[], p: Record<GrupoPeso, number>) {
  let suma = 0;
  const porGrupo = new Map<string, number>();
  for (const h of hechos) {
    if (Math.abs(h.lat - z.lat) > 0.004 || Math.abs(h.lng - z.lng) > 0.004) continue;
    if (haversineM(z, h) > RADIO_PESO_M) continue;
    if (!h.grupo || !(h.grupo in GRUPOS_PESO)) continue; // solo delitos
    const g = h.grupo as GrupoPeso;
    suma += p[g] / 10;
    if (p[g] >= 5) porGrupo.set(g, (porGrupo.get(g) ?? 0) + 1);
  }
  const detalle = [...porGrupo.entries()]
    .sort((a, b) => p[b[0] as GrupoPeso] - p[a[0] as GrupoPeso] || b[1] - a[1])
    .slice(0, 2)
    .map(([g, n]) => `${n} de ${GRUPOS_PESO[g as GrupoPeso].etiqueta.toLowerCase()}`);
  return { factor: 1 + FACTOR_PESO * suma, detalle };
}
