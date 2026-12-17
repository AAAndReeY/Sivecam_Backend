# Acceso por red

Cada cuenta tiene `network_access`:

- `PUBLIC`: puede iniciar sesión desde cualquier IP.
- `INTERNAL`: solo puede iniciar sesión y usar la API desde una de las IP configuradas en `INTERNAL_ACCESS_IPS`.

Las cuentas existentes y las nuevas usan `PUBLIC` por defecto.

## Configuración inicial de sede

Configurar en el entorno del backend:

```env
INTERNAL_ACCESS_IPS=164.163.184.19,164.163.184.21
```

En el bloque HTTPS de Nginx que contiene `location /`, agregar encabezados que Nginx reemplace con los valores observados por el propio proxy:

```nginx
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header X-Forwarded-Proto $scheme;
```

El backend confía en `X-Real-IP` solo cuando la conexión TCP proviene de loopback, que coincide con el `proxy_pass http://localhost:3005` mostrado en la configuración revisada. No se debe usar `X-Forwarded-For` como fuente de autorización. Si hay un CDN, balanceador u otro proxy delante de Nginx, configurar primero en Nginx sus proxies confiables para obtener correctamente `$remote_addr`.

Mantener el puerto 3005 accesible solo desde el servidor/proxy local y no exponerlo a Internet. Si se habilita otro proxy o se mueve el backend a otro servidor, revisar el vínculo de confianza antes de activar cuentas `INTERNAL`.

## Base de datos

Desde la carpeta del backend, con el `.env` que apunta a la base de datos deseada, el script permite revisar la IP registrada y aplicar el cambio sin abrir pgAdmin:

```bash
npm run db:network-access -- check USUARIO_DE_PRUEBA
npm run db:network-access -- migrate
```

`migrate` muestra el host y nombre de la base antes de continuar, y pide escribir `APLICAR`. Crea el enum y la columna si faltan; las cuentas existentes quedan con acceso público. El comando se puede repetir si se interrumpe, y no reemplaza valores existentes. Luego ejecutar `npx prisma generate` y compilar el backend.

Después de desplegar ambos cambios, editar una cuenta en Gestión de Usuarios y seleccionar `Solo red de la sede`. Probar que inicia sesión desde la sede (Nginx debe observar `.19` o `.21`), que esa misma cuenta es rechazada desde otra red, y que una cuenta `Público` funciona desde ambas.
