import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';

// Límites por foto y por despacho
export const FOTO_MAX_BYTES = 8 * 1024 * 1024;
const FOTOS_POR_DESPACHO = 6;

const carpetaBase = () => path.resolve(process.env.DESPACHO_FOTOS_DIR || path.join(process.cwd(), 'uploads', 'despachos'));

/** Tipo real por los primeros bytes (no se confía en el nombre ni en el Content-Type que manda el celular). */
function tipoImagen(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  return null;
}

/**
 * Fotos de los despachos: las toma la unidad desde la app al atender o liberar, y la central las ve en Despacho.
 * Los archivos quedan en el disco del servidor y solo se entregan con sesión (no hay URL pública).
 */
@Injectable()
export class FotosDespachoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async guardar(
    dispatchId: string,
    archivo: Express.Multer.File | undefined,
    usuario: string,
    meta: { lat?: number; lng?: number; tomada?: string },
  ) {
    if (!archivo?.buffer?.length) throw new BadRequestException('Falta la foto');
    if (archivo.size > FOTO_MAX_BYTES) throw new BadRequestException('La foto pesa más de 8 MB');
    const tipo = tipoImagen(archivo.buffer);
    if (!tipo) throw new BadRequestException('Solo se aceptan fotos JPG o PNG');
    const ya = await this.prisma.dispatchPhoto.count({ where: { dispatch_id: dispatchId } });
    if (ya >= FOTOS_POR_DESPACHO) throw new BadRequestException(`Máximo ${FOTOS_POR_DESPACHO} fotos por despacho`);

    const id = randomUUID();
    const relativa = path.join(dispatchId, `${id}.${tipo.ext}`);
    const destino = path.join(carpetaBase(), relativa);
    await fs.mkdir(path.dirname(destino), { recursive: true });
    await fs.writeFile(destino, archivo.buffer);

    const valido = (n?: number, max = 90) => (Number.isFinite(n) && Math.abs(n!) <= max ? n! : null);
    const tomada = meta.tomada ? new Date(meta.tomada) : null;
    try {
      const foto = await this.prisma.dispatchPhoto.create({
        data: {
          id,
          dispatch_id: dispatchId,
          file: relativa.split(path.sep).join('/'),
          mime: tipo.mime,
          size_bytes: archivo.size,
          lat: valido(meta.lat),
          lng: valido(meta.lng, 180),
          taken_at: tomada && !isNaN(tomada.getTime()) ? tomada : null,
          uploaded_by: usuario,
        },
      });
      await this.audit.log({ action: 'FOTO_DESPACHO', entity: 'Dispatch', entity_id: dispatchId, changes: { foto: id }, performed_by: usuario });
      return this.formato(foto);
    } catch (e) {
      await fs.unlink(destino).catch(() => undefined);
      throw e;
    }
  }

  async listar(dispatchId: string) {
    const fotos = await this.prisma.dispatchPhoto.findMany({ where: { dispatch_id: dispatchId }, orderBy: { created_at: 'asc' } });
    return fotos.map((f) => this.formato(f));
  }

  /** Cantidad de fotos por despacho (para mostrar el contador en la lista sin pedir cada una). */
  async contar(ids: string[]): Promise<Map<string, number>> {
    if (!ids.length) return new Map();
    const filas = await this.prisma.dispatchPhoto.groupBy({ by: ['dispatch_id'], where: { dispatch_id: { in: ids } }, _count: { _all: true } });
    return new Map(filas.map((f) => [f.dispatch_id, f._count._all]));
  }

  async archivo(fotoId: string) {
    const f = await this.prisma.dispatchPhoto.findUnique({ where: { id: fotoId } });
    if (!f) throw new NotFoundException('Foto no encontrada');
    const base = carpetaBase();
    const ruta = path.resolve(base, f.file);
    if (!ruta.startsWith(base + path.sep)) throw new NotFoundException('Foto no encontrada');
    try {
      return { buffer: await fs.readFile(ruta), mime: f.mime };
    } catch {
      throw new NotFoundException('El archivo de la foto ya no está en el servidor');
    }
  }

  private formato(f: { id: string; mime: string; size_bytes: number; lat: number | null; lng: number | null; taken_at: Date | null; uploaded_by: string; created_at: Date }) {
    return { id: f.id, mime: f.mime, tamano: f.size_bytes, lat: f.lat, lng: f.lng, tomada_en: f.taken_at, subida_por: f.uploaded_by, subida_en: f.created_at };
  }
}
