# Variables de entorno — Backend Carnes

Copiá este bloque a un `.env` en la raíz del repo (y a Vercel → Settings →
Environment Variables cuando se despliegue).

> No pude crear el `.env.example` yo mismo: el entorno bloquea la escritura de
> archivos `.env*`. Este documento cumple la misma función.

## Lo que falta en el `.env` actual

El `.env` que ya existe tiene Supabase y SMTP. Faltan cinco, y sin las dos
primeras el módulo queda a medias:

| Variable | Qué pasa si falta |
|---|---|
| `CARNES_MAIL_ADMIN` | **el aviso al admin no sale**. Queda en el log del server y nada más. |
| `CARNES_MAIL_PROVEEDORES` | **el aviso de recepción de proveedor no sale** (no cae al admin). Queda en el log del server. |
| `CARNES_MAIL_SIESA_PROVEEDORES` | **la alerta de recepciones de proveedor que no llegan a SIESA no sale** (sin valor por defecto ni respaldo a otra lista). Se avisa una vez en el log. |
| `CARNES_MAIL_PRELIQUIDACION` | **las alertas de la preliquidación de talleres no salen** y quedan en cola (cae a `CARNES_MAIL_ADMIN` si esa está definida). Nunca va en el código. |
| `CARNES_ADMIN_KEY` | `GET /api/sedes/tokens` y `regenerar-token` responden 503. No se pueden imprimir los stickers de QR. |
| `CARNES_PANEL_URL` | el botón del correo apunta al default. |
| `CARNES_SANDBOX` | sin ella el sandbox queda **apagado** y los correos de prueba salen de verdad. |

```env
# ─── Supabase ────────────────────────────────────────────────────────────────
SUPABASE_URL=
# La SERVICE key, no la anon: este backend escribe con permisos plenos.
SUPABASE_SERVICE_KEY=

# ─── Correo (SMTP Office365) ─────────────────────────────────────────────────
# El host/puerto/TLS se leen como SMTP_* con respaldo a EMAIL_*, para que un
# .env copiado de traslados o inventarios (que usan el prefijo EMAIL_) funcione
# igual en vez de fallar por un nombre de variable.
SMTP_HOST=smtp.office365.com
SMTP_PORT=587
SMTP_SECURE=false
EMAIL_USER=
EMAIL_PASS=

# Quién recibe el aviso de "el recibidor ya terminó". Acepta varios separados
# por coma. Sin esto el correo no sale, y queda registrado en el log del server.
CARNES_MAIL_ADMIN=

# Quién recibe el aviso de cada recepción de proveedor finalizada (proveedor,
# factura, productos, devoluciones, totales y resultado de SIESA). Acepta varios
# separados por coma o punto y coma. SIN respaldo al admin: si está vacía ese
# correo no sale y queda registrado en el log del server.
CARNES_MAIL_PROVEEDORES=

# Quién recibe la ALERTA de recepciones de proveedor finalizadas que NO llegaron a SIESA
# (error, sin confirmar, envío trabado o sin ningún intento, p. ej. con SIESA apagado). Acepta
# varios separados por coma o punto y coma. SIN valor por defecto y SIN respaldo a otra lista:
# vacía = no sale ninguna alerta ni corre el barrido (se avisa una vez en el log). En producción:
# inventarios@merkahorrosas.com,logistica@merkahorrosas.com
CARNES_MAIL_SIESA_PROVEEDORES=

# Minutos que una recepción de proveedor puede estar Finalizada sin entrada ok en SIESA antes de
# que el barrido la avise (default 30). Solo aplica al barrido; el error de un envío avisa al instante.
CARNES_ALERTA_SIESA_MIN=30

# Piso de activación del BARRIDO de recepciones de proveedor sin SIESA: solo avisa de las finalizadas
# desde esta fecha (inclusive), además de la ventana de 14 días. Formato estricto: YYYY-MM-DD
# (00:00 Bogotá) o YYYY-MM-DDTHH:mm:ss con Z o ±HH:MM, p. ej. 2026-12-01T00:00:00-05:00.
# SIN definir o inválida el barrido NO hace nada (falla seguro, se avisa una vez en el log); la alerta
# inmediata de un envío fallido sigue saliendo.
CARNES_ALERTA_SIESA_DESDE=

# Quién recibe las alertas de la preliquidación de talleres (excede animales,
# utilidad negativa, error de envío, servicio tardío, cierre, etc.). Acepta varios
# separados por coma o punto y coma; si está vacía cae a CARNES_MAIL_ADMIN y, si
# tampoco existe, las alertas quedan en cola (tabla carnes_preliquidacion_alertas)
# y se registra un aviso en el log. Con CARNES_SANDBOX=true no sale ninguna.
CARNES_MAIL_PRELIQUIDACION=

# A dónde apunta el botón "Revisar y aprobar" del correo.
CARNES_PANEL_URL=https://merkahorro.com/carnes/admin

# ─── Llave de los endpoints de tokens de QR ──────────────────────────────────
# Protege GET /api/sedes/tokens y POST /api/sedes/:id/regenerar-token, que son
# los únicos que exponen el secreto del que depende la verificación de sede.
# NO se pone en el front: una variable VITE_* termina en el bundle.
CARNES_ADMIN_KEY=

# ─── Autenticación de la API (off | reportar | exigir) ───────────────────────
# Sin la variable, o con cualquier otro valor, es "off": la API se comporta como
# siempre. Ver la sección "Autenticación de la API" más abajo antes de cambiarla.
CARNES_AUTH=off

# ─── SIESA: Talleres ya no manda entrada inicial ─────────────────────────────
# Sin variable: no hay interruptor. Al cerrar una recepción de Talleres (res y
# cerdo) NO se envía la CEA inicial provisional; la recepción queda marcada con
# inicial_omitida_at / inicial_omitida_por = 'sistema' (se marca también con
# CARNES_SIESA_ACTIVO=false) y solo sale la oficial. POST /siesa/recepciones/:id/inicial
# responde 409. Las sedes que quedaron en motivo_pendiente='inicial_pendiente' se
# sanan solas en la siguiente corrida. Proveedores no cambia. Requiere sql/044.

# ─── SIESA: bonificación de chorizos (requiere sql/047_bonificacion_chorizos.sql) ───
# POST /api/bonificaciones manda al instante un CEI motivo 04 (ítem 17053) al conector
# 259946 TRANSFORMACIONES_CARNES_DEV, el mismo de las transformaciones de chicharrón. Respeta
# CARNES_SIESA_ACTIVO: apagado, la bonificación queda registrada como 'apagado' y NO se manda.
# Todas opcionales:
#   BONIFICACION_COSTO_UNITARIO     costo por unidad en COP (default 6500).
#   BONIFICACION_ID_DOCUMENTO       id del conector (default 259946).
#   BONIFICACION_NOMBRE_DOCUMENTO   nombre del conector (default TRANSFORMACIONES_CARNES_DEV).
# Un timeout o 502/503/504 deja el envío 'sin_confirmar' (nunca se reintenta solo); el aviso por
# correo sale a CARNES_MAIL_ADMIN. Frontend: VITE_CARNES_BONIFICACION (default activo; "false" lo oculta).
BONIFICACION_COSTO_UNITARIO=6500

# ─── SIESA: vísceras de res al cerrar la recepción ───────────────────────────
# En true, cerrar una recepción de res manda sus vísceras a SIESA (un CEI por
# recepción) en vez de esperar al ajuste de la liquidación. Necesita también
# CARNES_SIESA_ACTIVO=true y correr antes sql/025_visceras_recepcion.sql.
# El CEI se contabiliza al importarse: no se prende hasta que se decida.
# Sin esta variable (o en false) todo funciona como antes.
CARNES_SIESA_VISCERAS_AL_CIERRE=false

# ─── SIESA: vísceras de res que lleva la preliquidación (OBLIGATORIA al desplegar) ───
# Fecha de activación del CEI de vísceras de las recepciones de res de la preliquidación de talleres
# Formatos aceptados (estrictos, nada más): (a) YYYY-MM-DD, que se toma como 00:00 hora de Bogotá
# (UTC-05:00); (b) YYYY-MM-DDTHH:mm, :ss o :ss.fff CON zona explícita: Z o ±HH:MM.
# Ejemplo recomendado: CARNES_VISCERAS_PRELIQ_DESDE=2026-11-26T00:00:00-05:00
# Se rechazan (= inválida, no sale nada y se avisa): 01/12/2026, 12, 2026-11-26T00:00:00 (sin zona),
# 2026-11-26 00:00, y fechas imposibles como 2026-02-30. Si el piso queda a más de 1 día en el futuro o
# a más de 14 días en el pasado se acepta pero se deja un aviso en el log (una vez por proceso).
# Solo mandan su CEI las sedes cuya entrada
# OFICIAL quedó ok a partir de ese instante (inclusive; una oficial confirmada a mano cuenta desde que se
# confirmó). Las anteriores se omiten (`anterior_a_activacion`) y el barrido horario nunca las reintenta:
# es el freno contra reenviar a SIESA el historial de sedes ya enviadas al desplegar.
# FALLA SEGURO: sin esta variable, vacía o con una fecha inválida NO sale NINGÚN CEI por la
# preliquidación (ni el inmediato, ni el corte, ni el barrido, ni el reintento manual de una recepción
# vinculada) y se deja un aviso en el log, una vez por proceso. Operaciones debe definirla
# explícitamente en el despliegue, con la fecha desde la que se quieren mandar las vísceras. Se lee en
# cada llamada, pero en Vercel un cambio requiere redeploy. No afecta al CEI al cierre de las
# recepciones que no están en una preliquidación (ese lo gobierna CARNES_SIESA_VISCERAS_AL_CIERRE).
CARNES_VISCERAS_PRELIQ_DESDE=

# ─── Pruebas ─────────────────────────────────────────────────────────────────
# En true no sale ni un correo.
CARNES_SANDBOX=true
```

## Alerta: recepciones de proveedor sin subir a SIESA

Dos caminos mandan el mismo correo a `CARNES_MAIL_SIESA_PROVEEDORES`, una sola vez por recepción:

- **Inmediata:** un envío de proveedor (entrada o nota crédito) que termina en `error` o
  `sin_confirmar` avisa al momento. Nunca cambia el resultado del envío.
- **Barrido:** `POST /api/cron/proveedores-siesa` (mismo `Authorization: Bearer $CRON_SECRET` que
  `/api/cron/preliquidaciones`; 401 sin token válido, 503 sin `CRON_SECRET`). Lo llama
  `.github/workflows/proveedores-siesa.yml` cada 15 minutos con los secrets `PRELIQ_URL`,
  `CRON_SECRET` y `VERCEL_AUTOMATION_BYPASS_SECRET` (los del workflow de preliquidación). Avisa de las
  recepciones `Finalizada` hace más de `CARNES_ALERTA_SIESA_MIN` minutos, sin entrada `ok`, y solo de
  las finalizadas en los últimos 14 días **y desde `CARNES_ALERTA_SIESA_DESDE`** (sin esa variable, o
  con un formato inválido, el barrido no hace nada y responde `omitido: "sin_piso"`): sin envío,
  SIESA apagado (`siesa_apagado`), `error`, `sin_confirmar` o `enviando` abandonado (más de 6 min).
  Antes de reclamar cada una vuelve a leer la recepción (sigue `Finalizada`) y sus envíos de entrada
  (sigue sin `ok`); si cambió, la descarta. Máximo 25 correos por corrida y no empieza correos nuevos
  pasados ~90 s (`PRESUPUESTO_BARRIDO_MS`); el resto queda `pendientes` y sale en la siguiente. El
  `curl` del workflow espera hasta 240 s.
- **Correo:** la nota crédito sale como «Nota crédito de proveedor sin subir a SIESA»; un `sin_confirmar`
  pide *resolver* el envío (no reintentarlo) y con SIESA apagado indica que hay que activar
  `CARNES_SIESA_ACTIVO`.
- **En segundo plano:** la alerta inmediata no se espera (usa `waitUntil` en Vercel): no retrasa el
  cierre de la recepción ni la respuesta, y nunca cambia el resultado del envío.
- **Dedupe:** requiere `sql/045_alerta_siesa_proveedor.sql` (`alerta_siesa_at` = reclamada,
  `alerta_siesa_enviada_at` = el correo salió, `alerta_siesa_motivo`). Sin ella la alerta inmediata
  sale sin dedupe y el barrido se omite. Un reclamo sin correo enviado de más de 15 minutos (la
  función murió entre el reclamo y el correo) lo vuelve a reclamar el barrido. Cuando el admin
  reintenta la entrada o la nota crédito, o resuelve un envío, la marca se borra justo antes de
  reservar el nuevo envío (pasadas las guardas que pueden dar 409), así un nuevo fallo avisa otra vez.
- Con `CARNES_SANDBOX=true` no sale ningún correo y la marca se libera.

## Autenticación de la API (`CARNES_AUTH`)

El front manda el JWT de la sesión de Supabase (`Authorization: Bearer …`) y el
backend lo verifica contra el MISMO proyecto de Supabase de la app. No hay
secretos nuevos: usa el `SUPABASE_SERVICE_KEY` que ya está.

| Modo | Qué hace |
|---|---|
| `off` (por defecto) | Nada. Ni siquiera verifica el token. Idéntico a antes. |
| `reportar` | Verifica si viene token y NUNCA bloquea. Cuenta las anomalías y escribe logs `[carnes-auth]` (ver "Logs"). |
| `exigir` | 401 sin token / token inválido o vencido, 403 si el usuario no tiene fila en `profiles`, 503 si Supabase Auth no responde (o tarda más de 2,5 s), 403 en endpoints de admin si el usuario no puede abrir `/carnes/admin`. |

Siempre quedan afuera: `/api/health*`, las preflight CORS (`OPTIONS`) y los dos
endpoints de tokens de QR (esos siguen cerrados por `X-Admin-Key`).

**Cambiar el modo requiere redeploy.** `CARNES_AUTH` se lee de las variables de
entorno de Vercel: cambiarla no tiene efecto hasta que se vuelve a desplegar. El
rollback (`CARNES_AUTH=off` + redeploy) toma ~1-2 minutos.

**Solo personal.** Después de verificar el token se exige que exista una fila en
`profiles` para ese usuario (cualquiera puede registrarse en Supabase Auth, pero
solo el personal tiene perfil). Sin perfil: `reportar` registra `sin_perfil` y
deja pasar; `exigir` responde 403 `AUTH_SIN_PERFIL`.

**Quién es admin.** Es la misma regla de `RutaProtegida` del front: las rutas del
usuario son `profiles.personal_routes` si tiene alguna, y si no
`role_permissions.permissions` de su rol; puede administrar si alguna cubre
`/carnes/admin` (por segmento: `/carnes` sí, `/carnes/adm` no) o si el
`redirect` de su rol es `/carnes/admin`. Cambios de permisos se notan en ≤ 60 s
(un "no" se recuerda 15 s).

**Cachés (por instancia).** Token válido 60 s (nunca más allá de su `exp`), un
«sin perfil» o «sin permiso» 15 s, un token inválido 10 s. Viven en la memoria
de cada instancia de Vercel: no se comparten entre instancias, y se pierden al
reciclarse. Las verificaciones simultáneas del mismo token (o del mismo usuario
para permisos) se comparten en una sola consulta. Los fallos del proveedor no se
cachean.

**Códigos de error** (`codigo` en el JSON, estables; el front los mapea a
mensajes): `AUTH_REQUERIDA` (401), `AUTH_INVALIDA` (401), `AUTH_SIN_PERFIL`
(403), `AUTH_SIN_PERMISO` (403), `AUTH_NO_DISPONIBLE` (503).

**Auditoría.** En `exigir`, los campos `por`, `recibido_por`, `editado_por`,
`agregado_por`, `subido_por` y `enviado_por` salen del correo del token y el que
mande el cliente se ignora (si el usuario no tiene correo, 403). En `off` y
`reportar` se usa el del body como siempre; en `reportar` se cuenta
`identidad_distinta` si no coincide con el del token.

### Logs

Con `reportar` (o `exigir`) activo no hay una línea por pedido anómalo:

- **Resumen:** una línea `auth_resumen` por instancia cada 5 minutos o cada 1000
  eventos (lo que pase primero), con los contadores `ok`, `sin_token`,
  `token_invalido`, `sin_perfil`, `proveedor_no_disponible`, `admin_denegaria`,
  `admin_denegado` e `identidad_distinta`. Se escribe cuando llega el siguiente
  evento tras vencer la ventana: lo último de una instancia que se apaga puede
  perderse.
- **Detalle:** a lo sumo una línea por tipo por minuto y por instancia (método,
  ruta sin ids, origen, id del usuario). Nunca se loguean tokens ni correos: se
  usa el id del usuario o un hash corto.

### Plan de despliegue

1. **Backend** con `CARNES_AUTH` sin definir (= `off`). No cambia nada. El CORS ya
   acepta la cabecera `Authorization` (el paquete `cors` refleja las cabeceras de
   la preflight), así que esto tiene que estar desplegado ANTES del front.
2. **Front** (manda el token en cada llamada de `carnesApi`). Sin sesión manda la
   petición sin cabecera; no redirige ni falla.
3. `CARNES_AUTH=reportar` en Vercel y redeploy. Mirar los `auth_resumen` unos días:
   - `sin_token`: front viejo en caché u otro cliente que llama a la API.
   - `sin_perfil`: un usuario con sesión pero sin fila en `profiles`.
   - `admin_denegaria`: alguien que usa el panel sin tener el permiso en
     `profiles` / `role_permissions` — arreglar el dato antes de exigir.
   - `identidad_distinta`: el front manda un correo que no es el de la sesión.
   - `proveedor_no_disponible`: Supabase Auth no respondió a tiempo.
4. **Criterio de salida de `reportar` a `exigir`:** varios días seguidos (que
   incluyan días de operación normal en todas las sedes) con CERO en `sin_token`,
   `sin_perfil`, `admin_denegaria` e `identidad_distinta` en los `auth_resumen`.
   Mientras haya alguno, se investiga cada caso en las líneas de detalle.
5. **Checklist antes de `exigir`:**
   - [ ] Verificar que la RLS de `profiles` en Supabase NO deja a un usuario
     actualizar su propio `role` ni `personal_routes` (si lo permite, cualquiera
     con sesión se daría permiso de admin).
   - [ ] Verificar que el registro de usuarios (signups) está deshabilitado o
     restringido: la exigencia de perfil protege la API, pero no reemplaza esto.
6. `CARNES_AUTH=exigir` y redeploy.

**Rollback en cualquier paso:** `CARNES_AUTH=off` y redeploy (~1-2 min).

## Generar la llave de admin

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Comprobar que el correo funciona

Levantá el server y pegale a:

```bash
curl http://localhost:3002/api/health/email
```

Se conecta al SMTP y autentica **sin enviar nada**. Un `503` significa que las
credenciales están mal o que el tenant tiene SMTP AUTH apagado — cosas que
"las variables están cargadas" no alcanza para descartar.

## Por qué `CARNES_SANDBOX=true` mientras se prueba

Cada vez que un recibidor cierra una recepción le llega un correo al admin. Si
se prueba el flujo con el sandbox apagado, esa persona recibe avisos de
recepciones de mentira hasta que aprende a ignorarlos — y ese es exactamente el
día en que el correo que sí importa no lo va a leer.
