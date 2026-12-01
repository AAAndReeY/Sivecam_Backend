import { Injectable, MessageEvent } from '@nestjs/common';
import { Observable, Subject, interval, map, merge } from 'rxjs';

type Canal = { unitIssi: string; subject: Subject<MessageEvent> };

/**
 * Canal en vivo (SSE) hacia la app de la móvil. Cada celular se suscribe con su vínculo (turno) y recibe los
 * despachos de la móvil a la que está vinculado. Vive en memoria del proceso: al reconectarse la app pide el
 * despacho activo por REST (GET app-movil/despacho), así que no se pierde nada si un aviso no llega.
 */
@Injectable()
export class AppEventosService {
  // id del vínculo (UnitAppLink) -> canal. Puede haber más de un celular en la misma móvil.
  private canales = new Map<string, Canal>();

  suscribir(linkId: string, unitIssi: string): Observable<MessageEvent> {
    this.canales.get(linkId)?.subject.complete(); // la misma app se reconectó: se reemplaza el canal anterior
    const subject = new Subject<MessageEvent>();
    this.canales.set(linkId, { unitIssi, subject });
    // Ping para que proxies y la red celular no corten la conexión ociosa
    const ping = interval(25_000).pipe(map((): MessageEvent => ({ type: 'ping', data: {} })));
    return new Observable<MessageEvent>((subscriber) => {
      subscriber.next({ type: 'conectado', data: { unit_issi: unitIssi } });
      const sub = merge(subject, ping).subscribe(subscriber);
      return () => {
        sub.unsubscribe();
        if (this.canales.get(linkId)?.subject === subject) this.canales.delete(linkId);
      };
    });
  }

  /** Celulares conectados ahora mismo a esa móvil. */
  conectados(unitIssi: string) {
    let n = 0;
    for (const c of this.canales.values()) if (c.unitIssi === unitIssi) n++;
    return n;
  }

  /** Envía un evento a todos los celulares vinculados a esa móvil. */
  emitir(unitIssi: string, type: string, data: any) {
    for (const c of this.canales.values()) if (c.unitIssi === unitIssi) c.subject.next({ type, data });
  }

  /** Avisa y cierra el canal de un vínculo (el turno terminó o se cerró desde la central). */
  cerrar(linkId: string, type: string, data: any) {
    const c = this.canales.get(linkId);
    if (!c) return;
    c.subject.next({ type, data });
    c.subject.complete();
    this.canales.delete(linkId);
  }
}
