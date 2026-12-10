/** Novedades que el sereno puede reportar en una parada de su ruta (en vez de "área despejada"). */
export const TIPOS_NOVEDAD = {
  SOSPECHOSOS: 'Personas sospechosas',
  ALCOHOL_DROGAS: 'Consumo de alcohol o drogas',
  VEHICULO: 'Vehículo sospechoso o abandonado',
  RINA: 'Riña o desorden',
  DELITO: 'Delito en curso',
  ALUMBRADO: 'Zona oscura o sin alumbrado',
  OTRO: 'Otro',
} as const;

export type TipoNovedad = keyof typeof TIPOS_NOVEDAD;

/** Por qué la unidad no puede atender un despacho (botón "No puedo atender" de la app). */
export const MOTIVOS_RECHAZO = {
  OTRA_EMERGENCIA: 'Estoy atendiendo otra emergencia',
  AVERIA: 'Vehículo averiado',
  COMBUSTIBLE: 'Sin combustible',
  LEJOS: 'Estoy muy lejos',
  SIN_PERSONAL: 'Falta personal en la móvil',
  OTRO: 'Otro motivo',
} as const;
export type MotivoRechazo = keyof typeof MOTIVOS_RECHAZO;

/** Hechos que la móvil encuentra patrullando y reporta desde la app ("Reportar incidencia"). */
export const TIPOS_REPORTE = {
  ROBO: 'Robo / robo al paso',
  RINA: 'Riña o agresión',
  VIOLENCIA_FAMILIAR: 'Violencia familiar',
  ACCIDENTE: 'Accidente de tránsito',
  CONSUMO: 'Consumo de alcohol o drogas en vía pública',
  SOSPECHOSOS: 'Personas o vehículo sospechoso',
  EMERGENCIA_MEDICA: 'Emergencia médica',
  OTRO: 'Otro',
} as const;
export type TipoReporte = keyof typeof TIPOS_REPORTE;
