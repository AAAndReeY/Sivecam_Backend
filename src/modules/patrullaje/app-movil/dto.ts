import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/** La móvil del sereno no está en la lista (no tiene radio TETRA): la registra desde la app. */
export class RegistrarMovilDto {
  // Código con el que la central conoce la móvil, p. ej. "ORION 91" o "HERMES 12"
  @IsString()
  @IsNotEmpty()
  @MaxLength(30)
  codigo: string;

  @IsIn(['CAMIONETA', 'MOTO'])
  tipo: 'CAMIONETA' | 'MOTO';

  @IsOptional()
  @IsString()
  @MaxLength(15)
  placa?: string;
}

/** El sereno elige la móvil que maneja este turno (ISSI de su radio o código APP-xx). */
export class IniciarTurnoDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  issi: string;

  // Nombre del equipo (modelo del celular o pantalla), solo para mostrarlo en la central
  @IsOptional()
  @IsString()
  @MaxLength(120)
  dispositivo?: string;
}

export class PuntoGpsDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  lng: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(400)
  velocidad_kmh?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(360)
  rumbo?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  precision_m?: number;

  // Hora del celular en que se tomó la posición (ISO). Permite mandar lo acumulado sin señal.
  @IsDateString()
  t: string;
}

/** Posiciones del celular: una o varias (las que juntó mientras no tenía señal). */
export class GpsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => PuntoGpsDto)
  puntos: PuntoGpsDto[];
}
