/**
 * Envíos a SIESA: cuándo se manda, qué se guarda, qué cambia de estado.
 *
 * Armar el documento es de `shared/siesaEntrada.js`. Hacer el POST es de
 * `services/siesa.service.js`. Acá está la política:
 *
 *   inicial  YA NO SE ENVÍA en Talleres. Al cerrar la recepción solo se marca
 *            omitida (`omitirInicialDeTalleres`); sale únicamente la oficial.
 *   oficial  la dispara el admin desde la liquidación costeada. Es UNA CEA POR
 *            FECHA DE INGRESO, cada una con los renglones de todas las sedes que
 *            recibieron ese día (sql/012 las juntó en una; sql/033 las parte por
 *            fecha para no postear carne en días en que no existía). Se validan
 *            todas antes de mandar la primera. Si TODAS entran, las recepciones
 *            pasan a Enviado_SIESA, la liquidación a Cerrada, y sale un correo
 *            con todas las iniciales a anular. Si alguna falla, no se cierra
 *            nada: las que entraron quedan y un nuevo envío manda solo las que
 *            faltan.
 *
 *            Antes era una CEA por sede. Esas filas quedan como historial, y
 *            si alguna sigue vigente bloquea la consolidada: mandar la
 *            consolidada encima de oficiales por sede duplicaría la carne.
 *
 *  ajuste_visceras
 *            las vísceras entran al inventario por un documento aparte (CEI,
 *            conector AJUSTE_INV_VISCERAS), UNO por liquidación con todas las
 *            sedes (sql/020; desde sql/033, uno por fecha de ingreso como la
 *            oficial), y SIESA lo CONTABILIZA al importarlo. Lo dispara
 *            el admin con la entrada oficial ya en SIESA. No cierra nada: la
 *            liquidación ya está cerrada. (Hasta sql/019 era uno por sede.)
 *
 *  ajuste_faltante
 *            si SIESA rechaza el ajuste de vísceras solo por "Item sin cantidad
 *            disponible", se manda un ajuste de inventario (CPE) por lo que
 *            falta, uno por bodega, y se reenvía el ajuste de vísceras (sql/021).
 *            Lo dispara el mismo botón de enviar el ajuste de vísceras.
 *
 * Todo intento —bueno o malo— deja una fila en `carnes_siesa_envios`.
 *
 * ─── El candado ───────────────────────────────────────────────────────────
 *
 * Un envío se RESERVA antes de mandarse: la fila entra en `enviando`, y un
 * índice único (sql/010) no deja que haya dos vigentes —enviando, ok o
 * sin_confirmar— para la misma recepción y tipo. Antes, "¿ya se mandó?" y el
 * POST eran dos pasos separados, y entre los dos cabía un segundo pedido: así
 * entraron R2O y R4O dos veces en la prueba de cerdo.
 */

import { supabase } from "../config/supabase.js";
import { createError } from "../middleware/errorHandler.js";
import { ESTADOS } from "../shared/estados.js";
import { COLUMNAS_RECEPCION } from "../shared/recepcionColumnas.js";
import { preliquidacionIdDeRecepcion } from "./PreliquidacionGuardas.model.js";
import { fallarSiFaltaMigracion, esMigracionFaltante } from "../shared/migraciones.js";
import { puedeEliminarEnvio } from "../shared/eliminacionAdmin.js";
import {
  armarEntradaDirecta,
  armarEntradaLiquidacion,
  fechaDocto,
  fechaSiesa,
  TIPO_ENVIO,
} from "../shared/siesaEntrada.js";
import { transicionSede } from "../shared/preliquidacionEstados.js";
import { intentarAutocierre } from "./PreliquidacionCierre.model.js";
import {
  planearDocumentosPorFecha,
  referenciasEnConflicto,
  oficialCompleta,
  decidirCierreOficial,
} from "../shared/siesaPorFecha.js";
import { alertaDeViscerasSede, MAX_INTENTOS_VISCERAS_AUTOMATICOS } from "../shared/viscerasPreliquidacion.js";
import {
  armarAjustesViscerasLiquidacion,
  guardaAjustesPorSede,
  consecutivoAjusteLiquidacion,
  coberturaOficial,
  viscerasEnCea,
  esperaParaSede,
  esperaParaEnvio,
  PRESUPUESTO_CIERRE_RECEPCION_MS,
  ESPERA_MINIMA_CIERRE_MS,
  MINIMO_CEI_PRELIQUIDACION_MS,
  ESPERA_MINIMA_AJUSTE_MS,
  ESPERA_MAXIMA_COMPENSACION_MS,
  TIPO_AJUSTE_VISCERAS,
  TIPO_VISCERAS_RECEPCION,
  ESTADO_VISCERAS,
  armarViscerasRecepcion,
  consecutivoViscerasRecepcion,
  decidirViscerasRecepcion,
  viscerasSinCambios,
} from "../shared/siesaAjusteVisceras.js";
import {
  parsearFaltantes,
  soloFaltantes,
  armarAjusteFaltante,
  subirCantidadPorFaltante,
  faltantesQueNoBajaron,
  MAX_REINTENTOS_AJUSTE,
  TIPO_AJUSTE_FALTANTE,
} from "../shared/siesaFaltantes.js";
import {
  armarEntradaProveedor,
  armarNotaCreditoProveedor,
  consecutivoEntradaProveedor,
  consecutivoNotaCreditoProveedor,
  TIPO_ENVIO_PROVEEDOR,
} from "../shared/siesaProveedor.js";
import {
  armarRefrescoSnapshots,
  decidirEntradaAlFinalizar,
  decidirNotaCredito,
  decidirReintentoEntrada,
  enriquecerMovimientosProveedor,
  ESTADOS_EN_CURSO,
  esTipoProveedor,
  motivoEnvioVigente,
  notaCreditoParaFront,
  planearAnulacionEnvios,
  rechazoDeNotaCredito,
  resumirEnvios,
  siesaDeEnvios,
  siesaDeFila,
} from "../shared/siesaProveedorEnvio.js";
import { configDeProveedor, tipoDoctoDeRecepcion } from "../shared/configProveedor.js";
import { ESTADOS as ESTADOS_PROVEEDOR, puedeEnviarASiesa } from "../shared/estadosProveedor.js";
import { marcarResolvibles } from "../shared/adminProveedor.js";
import {
  DOCUMENTO_AJUSTE_VISCERAS,
  DOCUMENTO_AJUSTE_FALTANTE,
  DOCUMENTO_CARNES,
  DOCUMENTO_NOTA_CREDITO_PROVEEDOR,
  bloqueoAjusteFaltante,
  documentoSiesa,
  siesaConfigurado,
  siesaActivo,
  viscerasAlCierre,
  viscerasPreliquidacionDesde,
  faltantesSiesa,
  terceroCarnes,
  TERCEROS_CARNES,
} from "../config/siesa.js";
import {
  enviarASiesa,
  TIMEOUT_INICIAL_MS,
  TIMEOUT_OFICIAL_MS,
} from "../services/siesa.service.js";
import {
  notificarAnularInicial,
  notificarAnularIniciales,
  notificarErrorEnvioSiesa,
} from "../services/notificaciones.service.js";
import {
  despacharAlertaEnvioProveedor,
  limpiarAlertaSiesa,
} from "../services/alertasSiesaProveedor.js";

const TABLA = "carnes_siesa_envios";

/** Estados que ocupan el lugar del envío de una recepción. Ver sql/010. */
const VIGENTES = ["enviando", "ok", "sin_confirmar"];

/**
 * Un `enviando` más viejo que esto es un envío cuya función murió en el medio.
 * Tiene que quedar POR ENCIMA de la espera más larga a SIESA
 * (TIMEOUT_OFICIAL_MS, 4 min) y del límite de la función en Vercel (300 s, el
 * default de Fluid compute; vercel.json no lleva bloque `functions`): un envío
 * vivo nunca puede verse abandonado, o alguien lo reenvía mientras corre.
 */
const ENVIANDO_ABANDONADO_MS = 6 * 60 * 1000;

const MIGRACIONES = [
  "sql/007_siesa.sql",
  "sql/008_pagos_y_tercero.sql",
  "sql/010_siesa_candado.sql",
  "sql/011_siesa_anulacion.sql",
  "sql/012_siesa_cea_liquidacion.sql",
  "sql/019_ajuste_visceras.sql",
  "sql/020_ajuste_visceras_liquidacion.sql",
  "sql/021_ajuste_faltante.sql",
  "sql/033_oficial_por_fecha.sql",
  "sql/035_novedad_envio_siesa.sql",
];

/**
 * Lo que necesitan los envíos de las recepciones de PROVEEDOR. Lista aparte de
 * `MIGRACIONES` a propósito: el mensaje de "falta una migración" de las rutas de
 * Talleres no tiene por qué nombrar archivos que ellas no usan.
 */
const ARCHIVO_SQL_PROVEEDOR = "sql/023_siesa_proveedor.sql";
const MIGRACIONES_PROVEEDOR = [
  ...MIGRACIONES,
  "sql/022_proveedores.sql",
  ARCHIVO_SQL_PROVEEDOR,
  "sql/028_proveedor_descuento_secciones.sql",
  "sql/052_proveedor_configuracion.sql",
];

/**
 * Consecutivo propio para enlazar cabecera y movimientos dentro de un envío.
 *
 * SIESA lo recalcula (`F_CONSEC_AUTO_REG = 1`), así que solo tiene que ser
 * consistente adentro del mismo JSON y caber en 8 dígitos. `id × 10 + tipo`
 * es único por recepción y tipo, y deja ver de un vistazo a qué recepción
 * pertenece.
 */
const consecutivoDe = (recepcionId, tipo) =>
  Number(recepcionId) * 10 + (tipo === TIPO_ENVIO.OFICIAL ? 2 : 1);

/**
 * Lo mismo para la oficial de la liquidación: `id × 10 + 3`, no choca con las de
 * sede. Los documentos por fecha (sql/033) comparten el MISMO consecutivo: son
 * payloads separados, SIESA lo recalcula y solo enlaza cabecera y movimientos
 * dentro de cada uno. La tabla no lo tiene único (sql/007: INTEGER a secas).
 */
const consecutivoLiquidacion = (liquidacionId) => Number(liquidacionId) * 10 + 3;

// ─── Lectura ───────────────────────────────────────────────────────────────

/** La recepción con su sede (incluida la bodega) y sus renglones. */
async function cargarRecepcion(recepcionId) {
  const { data, error } = await supabase
    .from("carnes_recepciones")
    .select(`${COLUMNAS_RECEPCION}, sede:carnes_sedes ( id, codigo_co, nombre, bodega_siesa )`)
    .eq("id", recepcionId)
    .maybeSingle();
  if (error)
    fallarSiFaltaMigracion(error, "Error al leer la recepción", [
      "sql/007_siesa.sql",
      "sql/008_pagos_y_tercero.sql",
    ]);
  if (!data) throw createError(404, "Recepción no encontrada.");

  const { data: items, error: e2 } = await supabase
    .from("carnes_recepcion_items")
    .select("*")
    .eq("recepcion_id", recepcionId)
    .order("tipo")
    .order("orden");
  if (e2)
    fallarSiFaltaMigracion(e2, "Error al leer los renglones", [
      "sql/007_siesa.sql",
      "sql/008_pagos_y_tercero.sql",
    ]);

  // Para las notas del CEI de vísceras. Lectura aparte y tolerante a una base sin la columna (ver
  // PreliquidacionGuardas.model.js): nunca tumba la carga de la recepción.
  const preliquidacion_id = await preliquidacionIdDeRecepcion(recepcionId).catch(() => null);
  return { ...data, items: items || [], preliquidacion_id };
}

/**
 * La referencia de la entrada inicial vigente de cada recepción de Talleres, para
 * el historial del recibidor. Se lee del envío (nunca se recalcula): las anteriores
 * al cambio de formato siguen con la suya. Una consulta para todas; si falla,
 * devuelve vacío —el historial se ve igual, solo sin el código—.
 *
 * @param {Array<number|string>} ids
 * @returns {Promise<Map<string, string>>} id de recepción → referencia
 */
export async function referenciasInicialesDe(ids = []) {
  const mapa = new Map();
  if (!ids.length) return mapa;
  const { data, error } = await supabase
    .from(TABLA)
    .select("recepcion_id, referencia, enviado_at")
    .in("recepcion_id", ids)
    .eq("tipo", TIPO_ENVIO.INICIAL)
    .in("estado", VIGENTES)
    .order("enviado_at", { ascending: true });
  if (error) {
    console.error(`🔴 Referencias iniciales del historial: ${error.message}`);
    return mapa;
  }
  // Ascendente: la más reciente de cada recepción es la que queda.
  for (const fila of data || []) mapa.set(String(fila.recepcion_id), fila.referencia);
  return mapa;
}

/**
 * El envío que ocupa el lugar de esta recepción y tipo —enviando, ok o
 * sin_confirmar—, o null si se puede mandar.
 */
async function envioVigente(recepcionId, tipo) {
  const { data, error } = await supabase
    .from(TABLA)
    .select("*")
    .eq("recepcion_id", recepcionId)
    .eq("tipo", tipo)
    .in("estado", VIGENTES)
    .order("enviado_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer el envío", MIGRACIONES);
  return data || null;
}

/**
 * Las oficiales de esta liquidación que ocupan el lugar —enviando, ok o
 * sin_confirmar—: una por fecha de ingreso (sql/033) o, en las anteriores a
 * sql/033, la consolidada con `fecha_docto` NULL. De la más nueva a la más vieja.
 */
async function oficialesDeLiquidacion(liquidacionId) {
  const { data, error } = await supabase
    .from(TABLA)
    .select("*")
    .eq("liquidacion_id", liquidacionId)
    .is("recepcion_id", null)
    .eq("tipo", TIPO_ENVIO.OFICIAL)
    .in("estado", VIGENTES)
    .order("enviado_at", { ascending: false });
  if (error) fallarSiFaltaMigracion(error, "Error al leer el envío", MIGRACIONES);
  return data || [];
}

/**
 * La oficial vigente de UNA fecha de la liquidación (AAAAMMDD), o null. Es la que
 * cuida el índice `uq_carnes_siesa_envios_oficial_fecha_vigente` (sql/033): sirve
 * para encontrar al ganador cuando el candado rechaza una reserva repetida.
 */
async function oficialDeLiquidacionFecha(liquidacionId, fecha) {
  const { data, error } = await supabase
    .from(TABLA)
    .select("*")
    .eq("liquidacion_id", liquidacionId)
    .is("recepcion_id", null)
    .eq("tipo", TIPO_ENVIO.OFICIAL)
    .eq("fecha_docto", fechaDocto(fecha))
    .in("estado", VIGENTES)
    .order("enviado_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer el envío", MIGRACIONES);
  return data || null;
}

/** Los ids de las recepciones vinculadas a una liquidación. */
async function idsDeLiquidacion(liquidacionId) {
  const { data, error } = await supabase
    .from("carnes_recepciones")
    .select("id")
    .eq("liquidacion_id", liquidacionId)
    .order("id");
  if (error) fallarSiFaltaMigracion(error, "Error al leer las recepciones", MIGRACIONES);
  return (data || []).map((r) => r.id);
}

/**
 * Los envíos que tocan una recepción: los directos (`recepcion_id`) y los de
 * la CEA consolidada que la incluye (`recepcion_ids`, ver sql/012).
 *
 * Lo usa `Recepcion.model.js#eliminarRecepcionAdmin` para decidir si se puede
 * borrar, y el endpoint de solo lectura que le muestra al admin qué
 * referencias de SIESA hay que anular allá antes de borrar acá.
 */
export async function enviosDeRecepcion(recepcionId) {
  const [{ data: directos, error: e1 }, { data: consolidados, error: e2 }] = await Promise.all([
    supabase
      .from(TABLA)
      .select("id, tipo, estado, referencia, enviado_at")
      .eq("recepcion_id", recepcionId),
    supabase
      .from(TABLA)
      .select("id, tipo, estado, referencia, enviado_at")
      .is("recepcion_id", null)
      .overlaps("recepcion_ids", [Number(recepcionId)]),
  ]);
  if (e1) fallarSiFaltaMigracion(e1, "Error al leer los envíos", MIGRACIONES);
  if (e2) fallarSiFaltaMigracion(e2, "Error al leer los envíos", MIGRACIONES);
  return [...(directos || []), ...(consolidados || [])];
}

/**
 * ¿El insert del ajuste falló porque a la base le falta sql/019?
 *
 * En una base sin migrar `tipo` es VARCHAR(10): 'ajuste_visceras' (15) no
 * cabe y Postgres responde 22001 (valor demasiado largo), no el CHECK. Con la
 * columna ya ensanchada pero sin el CHECK nuevo sería 23514. Los dos significan
 * lo mismo: falta correr la migración.
 */
const faltaMigracion019 = (error, tipo) =>
  tipo === TIPO_AJUSTE_VISCERAS && ["22001", "23514"].includes(error?.code);

/**
 * Lo mismo para el ajuste por faltante (sql/021): 'ajuste_faltante' mide 15 y
 * cabe en la columna que dejó sql/019, así que sin sql/021 falla el CHECK
 * (23514); si además faltara sql/019, sería 22001. Una columna que no existe
 * (`bodega`, `envio_origen_id`) la traduce `fallarSiFaltaMigracion`.
 */
const archivoMigracionFaltante = (error, tipo) => {
  // Envíos de proveedor (sql/023): sin la migración el tipo no está en el CHECK
  // (23514), no cabe (22001) o falta la columna `recepcion_proveedor_id`. Solo
  // aplica a esos dos tipos: los de Talleres siguen por las ramas de abajo.
  if (esTipoProveedor(tipo) && (["22001", "23514"].includes(error?.code) || esMigracionFaltante(error))) {
    return ARCHIVO_SQL_PROVEEDOR;
  }
  // Vísceras por recepción (sql/025): 'visceras_recepcion' cabe en la columna (18),
  // así que sin la migración falla el CHECK.
  if (tipo === TIPO_VISCERAS_RECEPCION && error?.code === "23514") {
    return "sql/025_visceras_recepcion.sql";
  }
  if (faltaMigracion019(error, tipo)) return "sql/019_ajuste_visceras.sql";
  if (tipo === TIPO_AJUSTE_FALTANTE && error?.code === "22001") return "sql/019_ajuste_visceras.sql";
  if (tipo === TIPO_AJUSTE_FALTANTE && error?.code === "23514") return "sql/021_ajuste_faltante.sql";
  return null;
};

const errorFaltaMigracion = (archivo) =>
  createError(503, `A la base le falta ${archivo}. Corrélo en Supabase y volvé a intentar.`);

// ─── Inicial omitida (sql/044) ─────────────────────────────────────────────

const CODIGO_INICIAL_OMITIDA = "inicial_omitida";
const MENSAJE_INICIAL_OMITIDA =
  "La entrada inicial de esta recepción fue omitida por un administrador: solo sale la oficial.";

const POR_SISTEMA = "sistema";
const MENSAJE_SIN_INICIAL = "Talleres ya no manda entrada inicial: solo se envía la oficial.";
const CODIGO_INICIAL_YA_NO_SE_USA = "inicial_ya_no_se_usa";
const MENSAJE_INICIAL_YA_NO_SE_USA = "La entrada inicial ya no se usa en talleres: solo se envía la oficial.";

const errorInicialOmitida = () => createError(409, MENSAJE_INICIAL_OMITIDA, CODIGO_INICIAL_OMITIDA);

/** El trigger de sql/044 rechazó el insert de una inicial (SQLSTATE CA044 / mensaje `inicial_omitida:`). */
const esRechazoInicialOmitida = (error) =>
  error?.code === "CA044" || String(error?.message ?? "").startsWith(`${CODIGO_INICIAL_OMITIDA}:`);

/**
 * ¿Un admin decidió que esta recepción no manda la entrada inicial? Antes de correr sql/044 la
 * columna no existe: ahí nadie pudo omitirla y se responde false.
 */
export async function inicialOmitida(recepcionId) {
  const { data, error } = await supabase
    .from("carnes_recepciones")
    .select("inicial_omitida_at")
    .eq("id", recepcionId)
    .maybeSingle();
  if (error) {
    if (error.code === "42703" || /inicial_omitida_at/.test(error.message ?? "")) return false;
    throw new Error(`Error al leer la recepción: ${error.message}`);
  }
  return Boolean(data?.inicial_omitida_at);
}

/** Por qué no se puede mandar, dicho para una persona. */
function motivoVigente(envio) {
  if (envio.estado === "ok") return `Ya está en SIESA (${envio.referencia}).`;
  if (envio.estado === "enviando") {
    return `Hay un envío en curso (${envio.referencia}). Esperá a que termine y actualizá.`;
  }
  return (
    `El envío ${envio.referencia} quedó sin confirmar: SIESA pudo haberlo creado. ` +
    "Verificalo en SIESA y marcalo desde el panel de envíos antes de reintentar."
  );
}

/** El último envío ok de un tipo para una recepción, o null. */
async function ultimoEnvio(recepcionId, tipo, soloOk = true) {
  let q = supabase
    .from(TABLA)
    .select("*")
    .eq("recepcion_id", recepcionId)
    .eq("tipo", tipo)
    .order("enviado_at", { ascending: false })
    .limit(1);
  if (soloOk) q = q.eq("estado", "ok");
  const { data, error } = await q.maybeSingle();
  if (error)
    fallarSiFaltaMigracion(error, "Error al leer el envío", [
      "sql/007_siesa.sql",
      "sql/008_pagos_y_tercero.sql",
    ]);
  return data || null;
}

/**
 * GET — listado para el panel de trazabilidad.
 * @param {{tipo?, estado?, recepcion_id?, liquidacion_id?, limite?}} f
 */
export async function listar(f = {}) {
  const columnas = (conBodega) =>
    "id, recepcion_id, liquidacion_id, tipo, estado, referencia, consecutivo, tipo_docto, " +
    "http_status, error, renglones, total_kilos, total_valor, enviado_por, enviado_at, aviso_anulacion, " +
    "recepcion_ids, " +
    // `bodega` y `envio_origen_id` son de sql/021 (el ajuste por faltante) y
    // `fecha_docto` de sql/033 (un documento por fecha de ingreso): sin alguna de
    // las migraciones, el listado cae a las columnas de siempre.
    (conBodega ? "bodega, envio_origen_id, fecha_docto, novedad, " : "") +
    "recepcion:carnes_recepciones ( id, especie, fecha_ingreso, estado, sede:carnes_sedes ( id, nombre ) ), " +
    // La oficial consolidada no tiene recepción: la especie y la fecha
    // salen de la liquidación.
    "liquidacion:carnes_liquidaciones ( id, especie, fecha, estado )";
  const consulta = (conBodega) => {
    let q = supabase
      .from(TABLA)
      .select(columnas(conBodega))
      .order("enviado_at", { ascending: false })
      .limit(Math.min(Number(f.limite) || 100, 500));
    if (f.tipo) q = q.eq("tipo", f.tipo);
    if (f.estado) q = q.eq("estado", f.estado);
    if (f.recepcion_id) q = q.eq("recepcion_id", f.recepcion_id);
    if (f.liquidacion_id) q = q.eq("liquidacion_id", f.liquidacion_id);
    return q;
  };

  let { data, error } = await consulta(true);
  // Sin sql/021 las columnas nuevas no existen: el panel sigue mostrando lo de
  // antes en vez de caerse.
  if (error && esMigracionFaltante(error)) ({ data, error } = await consulta(false));
  if (error)
    fallarSiFaltaMigracion(error, "Error al listar envíos", [
      "sql/007_siesa.sql",
      "sql/008_pagos_y_tercero.sql",
    ]);
  // Sin envíos de proveedor en el resultado devuelve el MISMO arreglo, sin una
  // consulta de más: el listado de Talleres no cambia.
  return conRecepcionProveedor(data || []);
}

/**
 * A los envíos de PROVEEDOR del listado les pega su recepción
 * (`recepcion_proveedor`: factura, razón social, estado y sede), que es lo que el
 * panel necesita para nombrarlos: sus columnas `recepcion` y `liquidacion` vienen
 * vacías. Los de Talleres no se tocan (no ganan ni una clave).
 *
 * Es una consulta aparte y no un embed en la principal a propósito: así la
 * consulta de Talleres, con su fallback a sql/021, queda exactamente como estaba.
 * Si esta falla (p. ej. sql/023 sin correr) el listado sale igual, sin el dato.
 */
async function conRecepcionProveedor(filas) {
  const deProveedor = filas.filter((f) => esTipoProveedor(f.tipo));
  if (!deProveedor.length) return filas;
  try {
    const { data, error } = await supabase
      .from(TABLA)
      .select(
        "id, recepcion_proveedor_id, " +
          "recepcion_proveedor:carnes_proveedor_recepciones ( id, factura, factura_siesa, proveedor_razon_social, estado, sede:carnes_sedes ( id, nombre ) )",
      )
      .in(
        "id",
        deProveedor.map((f) => f.id),
      );
    if (error) throw error;
    const porId = new Map((data || []).map((d) => [d.id, d]));
    return filas.map((f) => {
      const extra = porId.get(f.id);
      return extra
        ? { ...f, recepcion_proveedor_id: extra.recepcion_proveedor_id, recepcion_proveedor: extra.recepcion_proveedor }
        : f;
    });
  } catch (e) {
    console.error(`🔴 SIESA listado: no se pudo leer la recepción de los envíos de proveedor: ${e?.message}`);
    return filas;
  }
}

/** GET — un envío con el payload y la respuesta completos. */
export async function obtener(id) {
  const { data, error } = await supabase
    .from(TABLA)
    .select(
      "*, recepcion:carnes_recepciones ( id, especie, fecha_ingreso, estado, sede:carnes_sedes ( id, nombre ) ), " +
        "liquidacion:carnes_liquidaciones ( id, especie, fecha, estado )",
    )
    .eq("id", id)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer el envío", MIGRACIONES);
  if (!data) throw createError(404, "Envío no encontrado.");

  // Envío de una recepción de PROVEEDOR: sus renglones salen de otra tabla. Los
  // de Talleres no entran acá: siguen por todo lo de abajo, sin cambios.
  if (esTipoProveedor(data.tipo)) return obtenerEnvioProveedor(data);

  // El payload lleva el código del ítem y nada más: es lo que SIESA necesita.
  // Para la pantalla se le pega, a cada movimiento, el renglón de la recepción
  // del que salió: sede, descripción, costo base y costo ajustado. Así el admin
  // puede ver de un vistazo si la oficial salió con el costo liquidado.
  //
  // El renglón se busca por código, cantidad y —en la consolidada— bodega. Solo
  // por código no alcanza: varios cortes comparten el mismo código de SIESA
  // (15187 lo tienen FALDITA, PUNTA DE FALDA, ENTRAÑITAS y PUNTA ESPALDILLA), y
  // en la consolidada el mismo corte aparece una vez por sede.
  //
  // Los costos son los de HOY, no los del momento del envío: si la liquidación
  // se reabrió después, `costo_ajustado` puede venir vacío. El costo enviado sí
  // es el de entonces, porque sale del payload guardado.
  const idsRecepciones = data.recepcion_id
    ? [data.recepcion_id]
    : data.recepcion_ids?.length
      ? data.recepcion_ids
      : data.liquidacion_id
        ? await idsDeLiquidacion(data.liquidacion_id)
        : [];

  // El ajuste de vísceras y su compensación por faltante se explican con los
  // renglones de VÍSCERA; la CEA, con los de carne y adicionales.
  const esFaltante = data.tipo === TIPO_AJUSTE_FALTANTE;
  const esAjuste =
    data.tipo === TIPO_AJUSTE_VISCERAS || data.tipo === TIPO_VISCERAS_RECEPCION || esFaltante;
  let items = [];
  const sedeDe = new Map();
  if (idsRecepciones.length) {
    const [{ data: filas }, { data: recs }] = await Promise.all([
      supabase
        .from("carnes_recepcion_items")
        .select("id, recepcion_id, codigo_item, descripcion, cantidad, costo_base, costo_ajustado")
        .in("recepcion_id", idsRecepciones)
        .in("tipo", esAjuste ? ["vicera"] : ["carne", "adicional"])
        .gt("cantidad", 0)
        .order("recepcion_id")
        .order("orden"),
      supabase
        .from("carnes_recepciones")
        .select("id, sede:carnes_sedes ( nombre, bodega_siesa )")
        .in("id", idsRecepciones),
    ]);
    items = filas || [];
    for (const r of recs || []) sedeDe.set(r.id, r.sede || {});
  }

  const milesimas = (n) => Math.round((Number(n) || 0) * 1000);
  const usados = new Set();
  const renglonDe = (m) => {
    // El ajuste por faltante hoy manda el ítem sin ceros (conector 257784); se
    // siguen quitando por si hay filas viejas guardadas con el formato de 7.
    const crudo = String(m.ITEM ?? "").trim();
    const codigo = esFaltante ? crudo.replace(/^0+/, "") : crudo;
    const bodega = String(m.BODEGA ?? "").trim();
    const candidatos = items.filter(
      (i) =>
        !usados.has(i.id) &&
        String(i.codigo_item ?? "").trim() === codigo &&
        // Con una sola recepción la bodega no discrimina nada; con varias, sí.
        (idsRecepciones.length === 1 ||
          String(sedeDe.get(i.recepcion_id)?.bodega_siesa ?? "").trim() === bodega),
    );
    const elegido =
      candidatos.find((i) => milesimas(i.cantidad) === milesimas(m.CANTIDAD)) ||
      candidatos[0] ||
      null;
    if (elegido) usados.add(elegido.id);
    return elegido;
  };

  const numero = (v) => (v === null || v === undefined ? null : Number(v));
  const movimientos = (data.payload?.Movimientos || []).map((m, n) => {
    const cantidad = Number(m.CANTIDAD) || 0;
    // El ajuste no manda VALOR_BRUTO sino el costo UNITARIO (COSTO_PROMEDIO), con
    // las claves "C.O." y "C.O MOVIMIENTO" del conector. Se lleva a la forma de
    // la CEA para que la pantalla lea los dos igual.
    const costoUnitario = esAjuste ? Number(m.COSTO_PROMEDIO) || 0 : null;
    const bruto = esAjuste
      ? Math.round(cantidad * costoUnitario * 100) / 100
      : Number(m.VALOR_BRUTO) || 0;
    const renglon = renglonDe(m);
    return {
      ...m,
      ...(esFaltante ? { ITEM: String(m.ITEM ?? "").replace(/^0+/, "") } : {}),
      NRO_REGISTRO: m.NRO_REGISTRO ?? String(m.f470_nro_registro ?? n + 1),
      CO_MOVIMIENTO: m.CO_MOVIMIENTO ?? m["C.O MOVIMIENTO"] ?? "",
      sede: renglon ? sedeDe.get(renglon.recepcion_id)?.nombre ?? null : null,
      descripcion: renglon?.descripcion ?? null,
      cantidad,
      valor_bruto: bruto,
      precio_unitario: esAjuste
        ? costoUnitario
        : cantidad > 0
          ? Math.round((bruto / cantidad) * 100) / 100
          : null,
      costo_base: numero(renglon?.costo_base),
      costo_ajustado: numero(renglon?.costo_ajustado),
    };
  });

  return { ...data, movimientos };
}

// ─── El envío en sí ────────────────────────────────────────────────────────

/** Correo de error de un envío de Talleres. Nunca lanza. */
async function avisarErrorEnvio(envio, sede, etiqueta) {
  try {
    await notificarErrorEnvioSiesa(envio, { sede });
  } catch (e) {
    console.error(`🔴 SIESA ${etiqueta}: no se pudo avisar el error por correo (${e?.message}).`);
  }
}

/**
 * Envío de UNA recepción (la inicial): arma y delega en `registrarYEnviar`.
 */
async function ejecutarEnvio({
  recepcion,
  tipo,
  liquidacionId = null,
  por,
  referenciaInicial,
  terceroId,
  timeoutMs,
  alArmar,
  preliquidacionId = null,
}) {
  // Talleres ya no manda la inicial: ninguna ruta puede llegar a armarla ni a mandarla.
  if (tipo === TIPO_ENVIO.INICIAL) {
    throw createError(409, MENSAJE_INICIAL_YA_NO_SE_USA, CODIGO_INICIAL_YA_NO_SE_USA);
  }
  const consecutivo = consecutivoDe(recepcion.id, tipo);
  const armado = armarEntradaDirecta({
    recepcion,
    items: recepcion.items,
    tipo,
    consecutivo,
    config: documentoSiesa(terceroId),
    referenciaInicial,
    // La inicial no se frena por un producto sin homologar: sube el resto y deja
    // la novedad. La oficial sigue bloqueando (ver `armarEntradaDirecta`).
    omitirSinCodigo: tipo === TIPO_ENVIO.INICIAL,
    preliquidacionId,
  });
  alArmar?.(armado);
  return registrarYEnviar({
    armado,
    base: { recepcion_id: recepcion.id, liquidacion_id: liquidacionId, tipo, consecutivo },
    por,
    vigente: () => envioVigente(recepcion.id, tipo),
    etiqueta: `${tipo} recepción #${recepcion.id}`,
    ...(timeoutMs != null ? { timeoutMs } : {}),
  });
}

/**
 * Registra, reserva, manda y anota el resultado. No lanza por SIESA: devuelve
 * la fila guardada.
 *
 * Sirve para los dos niveles: una recepción (la inicial) y una liquidación (la
 * oficial consolidada). Lo que cambia es la fila base y cómo se busca el envío
 * vigente cuando el índice único rechaza la reserva.
 *
 * @param {object}   p
 * @param {object}   p.armado    { payload, resumen, bloqueos }
 * @param {object}   p.base      columnas propias: recepcion_id, liquidacion_id, tipo, consecutivo…
 * @param {string}   [p.por]
 * @param {Function} p.vigente   () => el envío que ocupa el lugar, o null
 * @param {string}   p.etiqueta  para los logs
 * @param {{idDocumento: string, nombreDocumento: string}} [p.documento]
 *        conector destino; sin él, la CEA de carnes
 * @param {number}   [p.timeoutMs]  espera a SIESA; sin él, según el tipo
 */
async function registrarYEnviar({
  armado,
  base,
  por,
  vigente,
  etiqueta,
  documento,
  timeoutMs,
  omitirAviso,
}) {
  const { payload, resumen, bloqueos } = armado;
  const tipo = base.tipo;
  // Lo que se dejó fuera del documento y por qué. La clave solo viaja si hay
  // novedad: así los envíos sin ella no dependen de la columna (sql/035).
  const novedad = (armado.novedades || []).join(" ") || null;
  // Talleres avisa a los destinatarios de Talleres; proveedor, a los de su propia alerta
  // (`CARNES_MAIL_SIESA_PROVEEDORES`, con dedupe por recepción). Ninguno lanza ni cambia el envío.
  const esProveedor = esTipoProveedor(tipo);
  const avisarError = async (envio) => {
    if (esProveedor) await despacharAlertaEnvioProveedor(envio);
    else await avisarErrorEnvio(envio, resumen.sede ?? null, etiqueta);
  };

  const fila = {
    ...base,
    referencia: resumen.referencia,
    // El ajuste de vísceras no manda TIPO_DOCTO (es fijo en el conector): el
    // tipo, si hay, lo trae `base`.
    tipo_docto: payload.Documentos[0]?.TIPO_DOCTO || base.tipo_docto || null,
    payload,
    renglones: resumen.renglones,
    total_kilos: resumen.totalKilos,
    total_valor: resumen.totalValor,
    enviado_por: por || null,
    ...(novedad ? { novedad } : {}),
  };

  // ─── No sale nada: se anota el motivo y listo ───
  //
  // Sin reserva: un bloqueo no manda nada a SIESA, así que no hay duplicado
  // que evitar, y la fila `error` no ocupa el lugar.
  const noSale = bloqueos.length
    ? bloqueos.join(" ")
    : !siesaConfigurado()
      ? `SIESA no está configurado. Faltan: ${faltantesSiesa().join(", ")}.`
      : null;
  if (noSale) {
    const { data, error } = await supabase
      .from(TABLA)
      .insert({ ...fila, estado: "error", error: noSale })
      .select("*")
      .single();
    if (esRechazoInicialOmitida(error)) throw errorInicialOmitida();
    const faltaNoSale = archivoMigracionFaltante(error, tipo);
    if (faltaNoSale) throw errorFaltaMigracion(faltaNoSale);
    if (error) fallarSiFaltaMigracion(error, "No se pudo registrar el envío", MIGRACIONES);
    console.error(`🔴 SIESA ${etiqueta}: ${noSale}`);
    await avisarError(data);
    return data;
  }

  // ─── Reserva ───
  //
  // Si ya hay uno vigente, el índice único rechaza el insert y NO se manda.
  const { data: reserva, error: errorReserva } = await supabase
    .from(TABLA)
    .insert({ ...fila, estado: "enviando" })
    .select("*")
    .single();
  if (errorReserva) {
    if (esRechazoInicialOmitida(errorReserva)) throw errorInicialOmitida();
    if (errorReserva.code === "23505") {
      let ocupado = await vigente();
      // El choque pudo venir del candado "un envío en curso por liquidación"
      // (sql/021), que cubre otras fechas y las compensaciones: se informa ESE
      // envío, no uno inventado con la referencia de este documento.
      if (!ocupado && base.liquidacion_id && base.recepcion_id == null) {
        const { data: enVuelo } = await supabase
          .from(TABLA)
          .select("*")
          .eq("liquidacion_id", base.liquidacion_id)
          .is("recepcion_id", null)
          .in("tipo", [TIPO_AJUSTE_VISCERAS, TIPO_AJUSTE_FALTANTE])
          .in("estado", ["enviando", "sin_confirmar"])
          .order("enviado_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        ocupado = enVuelo || null;
      }
      return {
        ...(ocupado || { ...base, estado: "enviando", referencia: fila.referencia }),
        repetido: true,
      };
    }
    // Sin sql/019 el tipo `ajuste_visceras` no cabe (22001) o no está en el
    // CHECK (23514); sin sql/021 `ajuste_faltante` no está en el CHECK; sin
    // sql/010 el CHECK viejo no conoce `enviando`.
    const faltaReserva = archivoMigracionFaltante(errorReserva, tipo);
    if (faltaReserva) throw errorFaltaMigracion(faltaReserva);
    if (errorReserva.code === "23514") {
      throw createError(
        503,
        "A la base le falta sql/010_siesa_candado.sql. Corrélo en Supabase y volvé a intentar.",
      );
    }
    fallarSiFaltaMigracion(errorReserva, "No se pudo registrar el envío", MIGRACIONES);
  }

  const resultado = await enviarASiesa(payload, {
    timeoutMs:
      timeoutMs ?? (tipo === TIPO_ENVIO.OFICIAL ? TIMEOUT_OFICIAL_MS : TIMEOUT_INICIAL_MS),
    ...(documento ? { documento } : {}),
  });
  const estado = resultado.ok ? "ok" : resultado.incierto ? "sin_confirmar" : "error";

  const cierre = {
    estado,
    respuesta: resultado.respuesta,
    http_status: resultado.status,
    error: resultado.error,
  };
  // Solo si sigue en `enviando`: si alguien la resolvió o la anuló mientras
  // SIESA contestaba, no se pisa lo que esa persona registró.
  const { data, error } = await supabase
    .from(TABLA)
    .update(cierre)
    .eq("id", reserva.id)
    .eq("estado", "enviando")
    .select("*")
    .maybeSingle();
  if (error || !data) {
    // SIESA ya contestó y no se pudo anotar. Se devuelve lo que la base DICE,
    // no lo que SIESA respondió: si se devolviera `ok` sin haberlo escrito, el
    // que llama podría cerrar la liquidación con la fila todavía en `enviando`.
    // Queda trabado —se resuelve desde el panel—, que es mejor que duplicado.
    console.error(
      `🔴 SIESA ${etiqueta}: respondió "${estado}" pero no se pudo anotar ` +
        `(${error?.message || "la fila ya no estaba en enviando"}).`,
    );
    const { data: real } = await supabase
      .from(TABLA)
      .select("*")
      .eq("id", reserva.id)
      .maybeSingle();
    const actual = real || reserva;
    return {
      ...actual,
      error:
        `SIESA respondió "${estado}" pero no se pudo anotar. Verificá en SIESA la ` +
        `referencia ${actual.referencia} y resolvelo desde el panel de envíos.`,
    };
  }

  if (estado !== "ok") {
    console.error(`🔴 SIESA ${etiqueta}: ${resultado.error}`);
  }
  // Solo "error": sin_confirmar no se sabe si falló, y ok no hay nada que avisar.
  // `omitirAviso` deja sin correo el error que el flujo corrige solo (ver `ejecutarAjuste`).
  if (estado === "error" && !omitirAviso?.(data)) await avisarError(data);
  // Un sin_confirmar de Talleres no avisa; el de proveedor sí: SIESA pudo no haberlo recibido.
  if (estado === "sin_confirmar" && esProveedor) await despacharAlertaEnvioProveedor(data);
  return data;
}

/**
 * Talleres ya no manda la entrada INICIAL: solo sale la oficial. Al cerrar la recepción
 * se deja marcada como omitida (`inicial_omitida_at`, por `sistema`): así la compuerta de la
 * preliquidación pasa sin inicial y el trigger de sql/044 rechaza cualquier inicial posterior.
 *
 * Marca aunque SIESA esté apagado (la oficial puede salir después). No llama a SIESA y nunca
 * lanza. Idempotente: un segundo llamado no cambia quién ni cuándo la omitió. Si la recepción ya
 * tiene una inicial vigente (enviando, ok o sin_confirmar; solo las de antes de este cambio) no se
 * toca: se devuelve esa fila y el flujo de siempre anula la inicial al salir la oficial.
 *
 * @returns {Promise<{estado: string, tipo: string, recepcion_id: number|string}>}
 */
export async function omitirInicialDeTalleres(recepcionId, { por = POR_SISTEMA } = {}) {
  const base = { tipo: TIPO_ENVIO.INICIAL, recepcion_id: recepcionId };
  try {
    const previa = await envioVigente(recepcionId, TIPO_ENVIO.INICIAL);
    if (previa) return { ...previa, repetido: true };
    // Condicional: si ya estaba omitida (por un admin o por un llamado anterior) no se pisa.
    const { error } = await supabase
      .from("carnes_recepciones")
      .update({ inicial_omitida_at: new Date().toISOString(), inicial_omitida_por: por })
      .eq("id", recepcionId)
      .is("inicial_omitida_at", null);
    if (error) throw new Error(error.message);
    return { ...base, estado: "omitida", mensaje: MENSAJE_SIN_INICIAL };
  } catch (e) {
    console.error(`🔴 SIESA omitir inicial recepción #${recepcionId}: ${e.message}`);
    return { ...base, estado: "error", error: e.message };
  }
}

/** La entrada inicial ya no se usa en Talleres: ninguna ruta manual la manda. */
export async function reintentarInicial() {
  throw createError(409, MENSAJE_INICIAL_YA_NO_SE_USA, CODIGO_INICIAL_YA_NO_SE_USA);
}

/**
 * Entrada OFICIAL de UNA recepción (una CEA por sede de preliquidación). La dispara
 * `procesarSede`; no cierra ninguna liquidación.
 *
 * Reusa `ejecutarEnvio` (reserva antes de mandar + índice único de sql/010), así que un
 * segundo intento sobre la misma recepción devuelve la fila vigente con `repetido`.
 * Si entra (`ok`, no repetido), sale el correo que pide anular la inicial.
 *
 * No lanza por SIESA: devuelve la fila. Lanza solo si la recepción no existe o falta una
 * migración. `armadoBloqueos` lista lo que impidió armar el documento (sin llamar a SIESA).
 *
 * @param {number|string} recepcionId
 * @param {{por?: string, terceroId?: string, timeoutMs?: number, preliquidacionId?: number}} [opciones]
 *   `preliquidacionId` va en las notas del documento (con la especie de la recepción).
 * @returns {Promise<{fila: object, armadoBloqueos: string[]}>}
 */
export async function enviarOficialRecepcion(recepcionId, { por, terceroId, timeoutMs, preliquidacionId = null } = {}) {
  const recepcion = await cargarRecepcion(recepcionId);
  const inicial = await ultimoEnvio(recepcionId, TIPO_ENVIO.INICIAL);
  let armadoBloqueos = [];
  const fila = await ejecutarEnvio({
    recepcion,
    tipo: TIPO_ENVIO.OFICIAL,
    por,
    referenciaInicial: inicial?.referencia ?? undefined,
    terceroId,
    timeoutMs,
    preliquidacionId,
    alArmar: (armado) => {
      armadoBloqueos = [...armado.bloqueos];
    },
  });
  if (fila.estado === "ok" && !fila.repetido) {
    try {
      await avisarAnulacion(recepcion, inicial, fila);
    } catch (e) {
      console.error(`🔴 SIESA oficial recepción #${recepcionId}: no se pudo avisar la anulación (${e?.message}).`);
    }
  }
  return { fila, armadoBloqueos };
}

/**
 * Arma la oficial consolidada de una liquidación con los datos de AHORA.
 *
 * Se llama dos veces: al previsualizar y justo antes de mandar. La segunda no
 * reusa la primera: entre una y otra el admin pudo volver a costear.
 */
async function armarOficial(liquidacionId, terceroId) {
  const ids = await idsDeLiquidacion(liquidacionId);
  const recepciones = [];
  for (const id of ids) recepciones.push(await cargarRecepcion(id));
  const armado = armarEntradaLiquidacion({
    liquidacionId,
    recepciones,
    consecutivo: consecutivoLiquidacion(liquidacionId),
    config: documentoSiesa(terceroId),
  });
  return { ids, recepciones, armado };
}

/**
 * Oficiales POR SEDE (el esquema de antes) que siguen vigentes. Si hay alguna,
 * la consolidada no sale: esa carne ya está en SIESA en otro documento.
 */
async function oficialesPorSedeVigentes(ids) {
  if (!ids.length) return [];
  const { data, error } = await supabase
    .from(TABLA)
    .select("id, recepcion_id, estado, referencia")
    .in("recepcion_id", ids)
    .eq("tipo", TIPO_ENVIO.OFICIAL)
    .in("estado", VIGENTES);
  if (error) fallarSiFaltaMigracion(error, "Error al leer los envíos", MIGRACIONES);
  return data || [];
}

/**
 * CEA consolidadas vigentes de OTRAS liquidaciones que ya llevan alguna de
 * estas recepciones.
 *
 * El candado de sql/012 es por liquidación: no ve que la misma recepción esté
 * en el documento de otra. Eso pasa si se la movió de liquidación con la CEA de
 * la primera todavía viva. `desvincular` ya lo frena; esto es la segunda capa,
 * justo antes de mandar, porque acá un error duplica inventario.
 */
async function oficialesDeOtrasLiquidaciones(liquidacionId, ids) {
  if (!ids.length) return [];
  const { data, error } = await supabase
    .from(TABLA)
    .select("id, liquidacion_id, estado, referencia")
    .is("recepcion_id", null)
    .eq("tipo", TIPO_ENVIO.OFICIAL)
    .in("estado", VIGENTES)
    .neq("liquidacion_id", liquidacionId)
    .overlaps("recepcion_ids", ids);
  if (error) fallarSiFaltaMigracion(error, "Error al leer los envíos", MIGRACIONES);
  return data || [];
}

/**
 * Todo lo que hace falta para decidir la oficial de una liquidación: lo que se
 * armaría HOY (un documento por fecha de ingreso, sql/033), lo que ya está
 * guardado y el cruce de las dos cosas (`planearDocumentosPorFecha`).
 *
 * Se llama al previsualizar y justo antes de mandar; la segunda no reusa la
 * primera.
 */
async function evaluarOficial(liquidacionId, terceroId) {
  const { data: liq, error } = await supabase
    .from("carnes_liquidaciones")
    .select("id, estado, especie, siesa_nit, siesa_sucursal")
    .eq("id", liquidacionId)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer la liquidación", MIGRACIONES);
  if (!liq) throw createError(404, "Liquidación no encontrada.");

  const { ids, recepciones, armado } = await armarOficial(liquidacionId, terceroId);
  const [filas, porSede, deOtras] = await Promise.all([
    oficialesDeLiquidacion(liquidacionId),
    oficialesPorSedeVigentes(ids),
    oficialesDeOtrasLiquidaciones(liquidacionId, ids),
  ]);
  const plan = planearDocumentosPorFecha({ documentos: armado.documentos, filas });
  return { liq, ids, recepciones, armado, filas, porSede, deOtras, plan };
}

/** El id de `TERCEROS_CARNES` con el que salió el primer envío que tenga payload, o null. */
function terceroDeEnvios(envios) {
  for (const e of envios) {
    const doc = e?.payload?.Documentos?.[0];
    if (!doc) continue;
    const t = TERCEROS_CARNES.find(
      (x) =>
        x.nit === String(doc.NIT ?? "").trim() && x.sucursal === String(doc.SUCURSAL ?? "").trim(),
    );
    return t ? t.id : null;
  }
  return null;
}

/** Lo que el front necesita de un envío vigente de la oficial. */
const resumenOficial = (e) =>
  e ? { id: e.id, estado: e.estado, referencia: e.referencia, enviado_at: e.enviado_at } : null;

/**
 * La previsualización a partir de la evaluación. Los campos de siempre
 * (`documento`, `oficial`, `sedes`, `puedeEnviar`) siguen significando lo mismo
 * para el front de una sola CEA; `oficiales` trae el detalle por fecha.
 *
 *   documento    el resumen de lo que se manda (los totales y las referencias de
 *                TODOS los documentos pendientes; con una sola fecha, el de siempre)
 *   oficial      el envío que "representa" a la liquidación: el primero que está
 *                en curso o sin confirmar; si no, el primero que ya está ok; si
 *                no, null. Con una fecha es el único envío, como antes.
 *   puedeEnviar  hay documentos por mandar y nada lo frena ni está en curso
 *   oficiales    uno por fecha: referencia, totales, bloqueos y su envío
 */
function construirPreviaOficial(ev, terceroId) {
  const { liq, porSede, deOtras, plan } = ev;
  const sedes = ev.sedes;

  const configurado = siesaConfigurado();
  const bloqueosGlobales = [];
  if (liq.estado !== "Costeada" && liq.estado !== "Cerrada") {
    bloqueosGlobales.push("La liquidación tiene que estar costeada.");
  }
  if (!siesaActivo()) {
    bloqueosGlobales.push("El envío a SIESA está apagado (CARNES_SIESA_ACTIVO no es true).");
  }
  if (!configurado) {
    bloqueosGlobales.push(`SIESA no está configurado. Faltan: ${faltantesSiesa().join(", ")}.`);
  }
  if (deOtras.length) {
    bloqueosGlobales.push(
      `Alguna recepción de esta liquidación ya está en la entrada oficial de otra liquidación ` +
        `(${deOtras.map((e) => `${e.referencia}, ${e.estado}`).join("; ")}). ` +
        "Anulala en SIESA y registralo antes de mandar esta, o la carne entraría dos veces.",
    );
  }
  if (porSede.length) {
    bloqueosGlobales.push(
      `Esta liquidación ya tiene oficiales por sede en SIESA (${porSede.map((e) => e.referencia).join(", ")}). ` +
        "Anulalas en SIESA y registralo antes de mandar la consolidada, o la carne entraría dos veces.",
    );
  }
  // Un documento en SIESA cuya fecha ya no es la de ninguna recepción de hoy: se
  // cambió la fecha de ingreso (o se desvinculó la recepción) después de enviar.
  // Mandar la fecha nueva duplicaría esa carne.
  if (plan.huerfanos.length) {
    bloqueosGlobales.push(
      `Hay entradas oficiales en SIESA con una fecha que ya no corresponde a ninguna recepción de esta ` +
        `liquidación (${plan.huerfanos.map((e) => `${e.referencia}, ${e.fecha_docto}`).join("; ")}). ` +
        "Cambió la fecha de ingreso de una recepción o se la desvinculó después de enviar. Anulalas en " +
        "SIESA y registralo antes de seguir, o la carne entraría dos veces.",
    );
  }
  // Una recepción se vinculó (o se desvinculó) DESPUÉS de enviar la oficial de su
  // fecha: ese documento no la trae (o la trae de más).
  if (plan.desfasados.length) {
    bloqueosGlobales.push(
      `La entrada oficial de ${plan.desfasados
        .map((i) => `${i.envio.referencia} (${fechaDocto(i.fecha)})`)
        .join(", ")} salió con otras recepciones que las de hoy. Anulala en SIESA y registralo antes de seguir.`,
    );
  }
  // La referencia es lo que una persona busca en SIESA: dos documentos distintos
  // de la liquidación no pueden compartirla.
  const repetidas = referenciasEnConflicto(plan.items);
  if (repetidas.length) {
    bloqueosGlobales.push(
      `Dos documentos de la oficial tendrían la misma referencia (${repetidas.join(", ")}). ` +
        "No se manda para no confundirlos en SIESA: avisá a sistemas.",
    );
  }
  // Los documentos que faltan tienen que entrar al mismo tercero que los que ya
  // entraron: el cierre de la liquidación escribe UN NIT.
  if (plan.pendientes.length) {
    const cfg = documentoSiesa(terceroId);
    const distinto = plan.items.find((i) => {
      const doc = i.envio?.payload?.Documentos?.[0];
      return (
        i.envio &&
        !i.deLegado &&
        doc &&
        (String(doc.NIT ?? "").trim() !== String(cfg.nit ?? "").trim() ||
          String(doc.SUCURSAL ?? "").trim() !== String(cfg.sucursal ?? "").trim())
      );
    });
    if (distinto) {
      const doc = distinto.envio.payload.Documentos[0];
      bloqueosGlobales.push(
        `Las fechas que ya entraron a SIESA (${distinto.envio.referencia}) fueron a nombre de NIT ` +
          `${doc.NIT} sucursal ${doc.SUCURSAL}. Elegí el mismo tercero para mandar las que faltan.`,
      );
    }
  }

  // Los bloqueos del DOCUMENTO: solo de los que se van a mandar (los que ya
  // entraron no se vuelven a armar con lo de hoy).
  const bloqueosDocumento = [...new Set(plan.pendientes.flatMap((i) => i.documento.bloqueos))];

  // El resumen que ve el front: el de siempre con una fecha; con varias, los
  // totales y las referencias de todo lo que falta por mandar.
  const aMandar = (plan.pendientes.length ? plan.pendientes : plan.items).map((i) => i.documento);
  const suma = (campo) => aMandar.reduce((a, d) => a + (d.resumen[campo] || 0), 0);
  const documento =
    aMandar.length === 1
      ? { ...aMandar[0].resumen, bloqueos: bloqueosDocumento }
      : {
          tipo: TIPO_ENVIO.OFICIAL,
          referencia: aMandar.map((d) => d.resumen.referencia).join(", "),
          referenciaInicial: null,
          renglones: suma("renglones"),
          sedes: suma("sedes"),
          totalKilos: Math.round(suma("totalKilos") * 1000) / 1000,
          totalValor: Math.round(suma("totalValor") * 100) / 100,
          fecha: aMandar[0]?.resumen.fecha ?? null,
          documentos: aMandar.length,
          bloqueos: bloqueosDocumento,
        };

  const representante = plan.enCurso[0]?.envio ?? plan.listos[0]?.envio ?? null;

  return {
    liquidacion: liq,
    terceros: TERCEROS_CARNES,
    tercero: terceroCarnes(terceroId),
    configurado,
    bloqueos: bloqueosGlobales,
    // Lo que se mandaría: uno por fecha de ingreso, con todas las sedes de ese día.
    documento,
    // `enviado_at` para que la pantalla distinga un envío vivo de uno abandonado.
    oficial: resumenOficial(representante),
    // El detalle por fecha de ingreso. `estado`: pendiente | enviando | ok |
    // sin_confirmar. `deLegado`: lo cubre el consolidado de antes de sql/033.
    oficiales: plan.items.map((i) => ({
      fecha: fechaDocto(i.fecha),
      referencia: i.envio && !i.deLegado ? i.envio.referencia : i.documento.resumen.referencia,
      estado: i.estado,
      deLegado: i.deLegado,
      sedes: i.documento.resumen.sedes,
      renglones: i.documento.resumen.renglones,
      totalKilos: i.documento.resumen.totalKilos,
      totalValor: i.documento.resumen.totalValor,
      recepcion_ids: i.documento.recepcion_ids,
      bloqueos: i.envio ? [] : i.documento.bloqueos,
      envio: resumenOficial(i.envio),
    })),
    // Algunas fechas ya entraron y otras faltan.
    parcial: plan.parcial,
    // El tercero con el que entraron las fechas que ya están en SIESA (id de
    // `terceros`), o null. El front lo preselecciona: las que faltan tienen que
    // entrar al mismo NIT.
    terceroEnviado: terceroDeEnvios(plan.items.map((i) => i.envio)),
    sedes,
    puedeEnviar:
      bloqueosGlobales.length === 0 &&
      bloqueosDocumento.length === 0 &&
      plan.enCurso.length === 0 &&
      plan.pendientes.length > 0 &&
      sedes.length > 0,
  };
}

/**
 * Qué pasaría al enviar la oficial, sin mandar nada. Para que el botón del
 * panel pueda decir "no se puede, por esto" antes de apretarlo.
 */
export async function previsualizarOficial(liquidacionId, terceroId) {
  const ev = await evaluarOficial(liquidacionId, terceroId);
  return construirPreviaOficial(await conSedes(ev), terceroId);
}

/** Las sedes de la previsualización: cada recepción con su inicial y sus bloqueos. */
async function conSedes(ev) {
  const { recepciones, armado, porSede } = ev;
  const sedes = [];
  for (const s of armado.porSede) {
    const inicial = await ultimoEnvio(s.recepcion_id, TIPO_ENVIO.INICIAL);
    const vieja = porSede.find((e) => e.recepcion_id === s.recepcion_id) || null;
    sedes.push({
      recepcion_id: s.recepcion_id,
      sede: s.sede,
      // La fecha de ingreso: es la que decide en qué documento va la sede.
      fecha: s.fecha,
      estado: recepciones.find((r) => r.id === s.recepcion_id)?.estado,
      inicial: inicial
        ? { referencia: inicial.referencia, enviado_at: inicial.enviado_at }
        : null,
      // Oficial por sede del esquema anterior, si sigue vigente.
      oficialPorSede: vieja ? { id: vieja.id, estado: vieja.estado, referencia: vieja.referencia } : null,
      resumen: s.resumen,
      bloqueos: s.bloqueos,
    });
  }
  return { ...ev, sedes };
}

/**
 * Cierra la liquidación: recepciones a Enviado_SIESA, liquidación a Cerrada,
 * y se anota con qué tercero entró.
 *
 * El tercero sale del PAYLOAD que se mandó, no del que el admin tenga elegido
 * ahora en pantalla: si se cierra en un segundo clic (después de resolver un
 * "sin confirmar"), lo que vale es lo que está en SIESA.
 */
async function cerrarLiquidacion(liquidacionId, ids, envio) {
  const doc = envio.payload?.Documentos?.[0] || {};
  const { error: e1 } = await supabase
    .from("carnes_recepciones")
    .update({ estado: ESTADOS.ENVIADO_SIESA, siesa_at: new Date().toISOString() })
    .in("id", ids)
    .neq("estado", ESTADOS.ENVIADO_SIESA);
  if (e1) fallarSiFaltaMigracion(e1, "No se pudo marcar las recepciones como enviadas", MIGRACIONES);

  // Con qué tercero entró queda escrito: dentro de seis meses la pregunta es
  // "¿esta liquidación fue a nombre de quién?" y la respuesta tiene que estar
  // en la fila, no en el payload de un envío.
  const { error: e2 } = await supabase
    .from("carnes_liquidaciones")
    .update({
      estado: "Cerrada",
      siesa_nit: doc.NIT || null,
      siesa_sucursal: doc.SUCURSAL || null,
    })
    .eq("id", liquidacionId);
  if (e2) fallarSiFaltaMigracion(e2, "No se pudo cerrar la liquidación", MIGRACIONES);
}

/**
 * Entrada OFICIAL de una liquidación costeada: UNA CEA POR FECHA DE INGRESO, cada
 * una con las sedes que recibieron ese día (sql/033).
 *
 * El orden:
 *   1. Se valida TODO antes de mandar nada: bloqueos globales, los de cada
 *      documento por mandar y que no haya un envío en curso o sin confirmar.
 *      Un bloqueo en cualquier fecha frena todas (todo o nada ANTES de enviar).
 *   2. Se mandan, de la fecha más antigua a la más nueva, solo los documentos
 *      que no tienen envío vigente. Un reintento (porque uno falló, o quedó sin
 *      tiempo) manda únicamente los que faltan: los que ya están ok se saltan.
 *   3. La liquidación se cierra SOLO si todos los documentos están ok. Si alguno
 *      falla, queda en el estado en que estaba y la respuesta lista cada
 *      documento (`envios`) y cuál es el problema (`envio.error`).
 *   4. Con todos ok sale un correo con las iniciales a anular y todas las
 *      referencias de oficial que se dejan.
 *
 * Si ya estaban todos ok (un segundo clic, o un "sin confirmar" que se resolvió
 * como ok) solo cierra: no manda nada.
 *
 * Los POST son secuenciales y la espera a SIESA de los siguientes al primero se
 * recorta para terminar antes del límite de la función (`esperaParaEnvio`); el
 * que no alcance queda pendiente para otro envío. El primero conserva la espera
 * de siempre (TIMEOUT_OFICIAL_MS).
 *
 * @returns {{ cerrada: boolean, repetido?: boolean, envio: object, envios: object[] }}
 *   `envio`: el documento que importa (el primero que no quedó ok; si todos, el
 *   primero). `envios`: uno por fecha, con su estado.
 */
export async function enviarOficial(liquidacionId, por, terceroId) {
  const inicio = Date.now();
  const ev = await conSedes(await evaluarOficial(liquidacionId, terceroId));
  const previa = construirPreviaOficial(ev, terceroId);
  if (previa.bloqueos.length) throw createError(409, previa.bloqueos.join(" "));
  if (!previa.sedes.length) {
    throw createError(409, "La liquidación no tiene recepciones para enviar.");
  }

  const { plan } = ev;
  if (plan.enCurso.length) {
    throw createError(409, motivoVigente(plan.enCurso[0].envio));
  }

  if (!plan.pendientes.length) {
    // Ya está todo en SIESA: se cierra lo que haya quedado abierto, sin mandar.
    const vigentes = await oficialesDeLiquidacion(liquidacionId);
    // Entre la previsualización y acá alguien pudo registrar la anulación.
    if (!vigentes.length || vigentes.some((e) => e.estado !== "ok")) {
      throw createError(409, "La entrada oficial cambió de estado. Actualizá y volvé a intentar.");
    }
    if (previa.liquidacion.estado !== "Cerrada") {
      const todas = await idsDeLiquidacion(liquidacionId);
      await cerrarLiquidacion(liquidacionId, todas, vigentes[0]);
      // Si otro clic mandó el último documento y perdió la carrera por cerrar, el
      // correo de anulación quedó sin salir: lo manda quien cierra.
      if (vigentes.some((e) => !e.aviso_anulacion)) {
        const recepcionesTodas = [];
        for (const rid of todas) recepcionesTodas.push(await cargarRecepcion(rid));
        await avisarAnulacionLiquidacion(previa.liquidacion, recepcionesTodas, vigentes);
      }
    }
    return {
      cerrada: true,
      repetido: true,
      envio: resumenEnvio(vigentes[0]),
      envios: vigentes.map(resumenEnvioPorFecha),
    };
  }

  if (previa.documento.bloqueos.length) {
    throw createError(409, previa.documento.bloqueos.join(" "));
  }

  // Se arma de nuevo con los datos de este instante: la previsualización pudo
  // quedar vieja si alguien volvió a costear (o movió recepciones) entre medio.
  const { ids, recepciones, armado } = await armarOficial(liquidacionId, terceroId);
  const fechasAntes = plan.items.map((i) => i.fecha).join(",");
  if (armado.documentos.map((d) => d.fecha).join(",") !== fechasAntes) {
    throw createError(
      409,
      "Las recepciones de la liquidación cambiaron mientras se preparaba el envío. Actualizá y volvé a intentar.",
    );
  }
  const porMandar = armado.documentos.filter((d) =>
    plan.pendientes.some((p) => p.fecha === d.fecha),
  );
  const bloqueosAhora = [...new Set(porMandar.flatMap((d) => d.bloqueos))];
  if (bloqueosAhora.length) throw createError(409, bloqueosAhora.join(" "));

  // ─── Se manda, de a un documento ───
  const resultados = [];
  let mandados = 0;
  // Tras un rechazo definitivo de SIESA no se postean las fechas que siguen (igual
  // que las vísceras): quedan pendientes para el reintento.
  let detenido = false;
  for (const item of plan.items) {
    // Ya entró (o lo cubre el consolidado de antes): no se vuelve a mandar.
    if (item.envio) {
      resultados.push({
        fecha: item.fecha,
        referencia: item.envio.referencia,
        estado: item.envio.estado,
        fila: item.envio,
      });
      continue;
    }

    const doc = armado.documentos.find((d) => d.fecha === item.fecha);
    if (detenido) {
      resultados.push({
        fecha: item.fecha,
        referencia: doc.resumen.referencia,
        estado: "pendiente",
        fila: null,
      });
      continue;
    }
    // El primero conserva la espera de siempre; los demás, la que alcance.
    let timeoutMs;
    if (mandados > 0) {
      timeoutMs = esperaParaEnvio(Date.now() - inicio, {
        maxEsperaMs: TIMEOUT_OFICIAL_MS,
        minimoMs: ESPERA_MINIMA_AJUSTE_MS,
      });
      if (timeoutMs === null) {
        resultados.push({
          fecha: item.fecha,
          referencia: doc.resumen.referencia,
          estado: "pendiente",
          fila: null,
        });
        continue;
      }
    }

    const fila = await registrarYEnviar({
      armado: { payload: doc.payload, resumen: doc.resumen, bloqueos: doc.bloqueos },
      base: {
        recepcion_id: null,
        liquidacion_id: Number(liquidacionId),
        recepcion_ids: doc.recepcion_ids,
        tipo: TIPO_ENVIO.OFICIAL,
        consecutivo: consecutivoLiquidacion(liquidacionId),
        fecha_docto: fechaDocto(doc.fecha),
      },
      por,
      vigente: () => oficialDeLiquidacionFecha(liquidacionId, doc.fecha),
      etiqueta: `oficial liquidación #${liquidacionId} ${doc.fecha ?? "sin fecha"}`,
      ...(timeoutMs ? { timeoutMs } : {}),
    });
    mandados++;
    if (fila.estado === "error" && !fila.repetido) detenido = true;
    resultados.push({
      fecha: item.fecha,
      referencia: fila.referencia,
      estado: fila.estado,
      error: fila.repetido ? motivoVigente(fila) : fila.error,
      repetido: Boolean(fila.repetido),
      nueva: true,
      fila,
    });
  }

  const decision = decidirCierreOficial(resultados);
  const envios = resultados.map((r) =>
    r.fila
      ? { ...resumenEnvioPorFecha(r.fila), ...(r.error ? { error: r.error } : {}) }
      : { id: null, fecha: fechaDocto(r.fecha), estado: "pendiente", referencia: r.referencia, error: null },
  );
  const nuevas = resultados.filter((r) => r.nueva);

  if (!decision.cerrar) {
    const rep = decision.representante;
    return {
      cerrada: false,
      envio: {
        ...(rep.fila
          ? resumenEnvio(rep.fila)
          : { id: null, referencia: rep.referencia, renglones: null, total_kilos: null, total_valor: null }),
        // Un documento que no se alcanzó a mandar no es un envío de SIESA: se le
        // dice error al front, que no conoce el estado `pendiente`.
        estado: rep.estado === "pendiente" ? "error" : rep.estado,
        error: decision.error,
      },
      envios,
      pendientes: resultados.filter((r) => r.estado === "pendiente").length,
    };
  }

  // Todos ok. El NIT del cierre sale del payload de cualquiera de ellos.
  const filasOk = resultados.map((r) => r.fila);
  await cerrarLiquidacion(liquidacionId, ids, filasOk[0]);
  // Si otro pedido reservó los que mandé yo (`repetido`), el correo es de él.
  const propias = nuevas.filter((r) => !r.repetido);
  if (propias.length) {
    await avisarAnulacionLiquidacion(previa.liquidacion, recepciones, filasOk);
  }
  return {
    cerrada: true,
    repetido: nuevas.length > 0 && propias.length === 0,
    envio: resumenEnvio(filasOk[0]),
    envios,
  };
}

/** Lo que el front necesita de un envío, sin el payload entero. */
function resumenEnvio(e) {
  if (!e) return null;
  return {
    id: e.id,
    estado: e.estado,
    referencia: e.referencia,
    error: e.error ?? null,
    renglones: e.renglones,
    total_kilos: e.total_kilos,
    total_valor: e.total_valor,
  };
}

/** `resumenEnvio` más la fecha del documento (sql/033; null en los de antes). */
function resumenEnvioPorFecha(e) {
  return { ...resumenEnvio(e), fecha: e?.fecha_docto ?? null };
}

/**
 * Un solo correo con todas las iniciales a anular de la liquidación.
 *
 * `oficial` es el documento de oficial que se deja o, desde sql/033, la lista de
 * documentos (uno por fecha de ingreso): el correo nombra todas las referencias
 * y el aviso se marca en cada una.
 *
 * Las iniciales que ya están anuladas —o que nunca entraron— no se piden. Si no
 * queda ninguna, no se manda nada y el aviso se da por cumplido.
 */
async function avisarAnulacionLiquidacion(liquidacion, recepciones, oficial) {
  const lista = Array.isArray(oficial) ? oficial : [oficial];
  const suma = (campo) => lista.reduce((a, o) => a + (Number(o[campo]) || 0), 0);
  // Con un solo documento es el mismo objeto de siempre; con varios, uno que los
  // resume (la tabla del correo lee referencia, renglones, kilos y valor).
  const resumen =
    lista.length === 1
      ? lista[0]
      : {
          referencia: lista.map((o) => o.referencia).join(", "),
          renglones: suma("renglones"),
          total_kilos: suma("total_kilos"),
          total_valor: suma("total_valor"),
          documentos: lista.length,
        };
  const marcar = () =>
    supabase
      .from(TABLA)
      .update({ aviso_anulacion: true })
      .in(
        "id",
        lista.map((o) => o.id),
      );

  const iniciales = [];
  for (const r of recepciones) {
    const inicial = await ultimoEnvio(r.id, TIPO_ENVIO.INICIAL);
    if (inicial) {
      iniciales.push({
        sede: r.sede?.nombre || `Sede ${r.sede_id}`,
        referencia: inicial.referencia,
        total_kilos: inicial.total_kilos,
        total_valor: inicial.total_valor,
      });
    }
  }
  if (!iniciales.length) {
    await marcar();
    return;
  }
  const correo = await notificarAnularIniciales(liquidacion, iniciales, resumen);
  if (correo?.success) {
    await marcar();
  }
}

/**
 * Correo a quien anula la inicial, y se anota que salió.
 *
 * Si la inicial ya está ANULADA (se anuló todo para reenviar), no hay nada que
 * pedir: el correo diría "anulá R2I" sobre un documento que ya no existe. Se
 * marca el aviso como cumplido y no se manda.
 */
async function avisarAnulacion(recepcion, inicial, oficial) {
  // Con la inicial omitida (sql/044) nunca hubo nada que anular: el aviso queda cumplido sin correo.
  // Si la lectura falla no se puede afirmar que fue omitida: se sigue como antes (se intenta el correo) y
  // el error no sube, porque `resolver()` ya guardó el resultado y no debe volverse un 500.
  let omitida = false;
  try {
    omitida = await inicialOmitida(recepcion.id);
  } catch (e) {
    console.error(`🔴 SIESA aviso de anulación recepción #${recepcion.id}: no se pudo leer si la inicial fue omitida: ${e.message}`);
  }
  if (omitida) {
    await supabase.from(TABLA).update({ aviso_anulacion: true }).eq("id", oficial.id);
    return;
  }
  if (!inicial) {
    const { data: anulada } = await supabase
      .from(TABLA)
      .select("id")
      .eq("recepcion_id", recepcion.id)
      .eq("tipo", TIPO_ENVIO.INICIAL)
      .eq("estado", "anulado")
      .limit(1)
      .maybeSingle();
    if (anulada) {
      await supabase.from(TABLA).update({ aviso_anulacion: true }).eq("id", oficial.id);
      return;
    }
  }
  const correo = await notificarAnularInicial(recepcion, inicial, oficial);
  if (correo?.success) {
    await supabase.from(TABLA).update({ aviso_anulacion: true }).eq("id", oficial.id);
  }
}

const REINTENTOS_SINCRONIZAR_SEDE = 3;

/**
 * Hook de `resolver()` hacia la preliquidación: si una sede referencia este envío, aplica
 * `transicionSede(estado, evento)` y la escribe por la RPC `carnes_preliq_sincronizar_envio`
 * (CAS por estado y versión; `version_cambiada` relee y reintenta, máx. 3).
 *
 * Sin sede es un no-op (los envíos legados no se tocan). Nunca lanza: la resolución del
 * envío ya quedó guardada y no puede fallar por la sede. Devuelve la transición aplicada
 * (con sus efectos, que aplica quien la use: autocierre, alertas) o null.
 */
async function sincronizarSedeDePreliquidacion(envio, evento) {
  try {
    for (let intento = 1; intento <= REINTENTOS_SINCRONIZAR_SEDE; intento += 1) {
      const { data: sede, error } = await supabase
        .from("carnes_preliquidacion_sedes")
        .select("*")
        .eq("envio_id", envio.id)
        .maybeSingle();
      if (error || !sede) return null;
      // Una sede que ya salió de `enviando`/`sin_confirmar` no tiene nada que seguir.
      if (!["enviando", "sin_confirmar"].includes(sede.estado)) return null;

      const transicion = transicionSede(sede.estado, evento, {
        envioId: envio.id,
        requiereCorreccion: sede.requiere_correccion === true,
        claimCosteoOrdenVersion: sede.claim_costeo_orden_version,
        correccionOrdenVersion: sede.correccion_orden_version,
      });
      const { estado: hacia, ...camposSinEstado } = transicion.campos;
      const efectoRecepcion = transicion.efectos.find((e) => e.tipo === "recepcion");
      const { data: res, error: errorRpc } = await supabase.rpc("carnes_preliq_sincronizar_envio", {
        p_envio_id: envio.id,
        p_sede_version: sede.version,
        p_desde: sede.estado,
        p_hacia: hacia,
        p_campos: { ...camposSinEstado, ...(efectoRecepcion ? { recepcion_estado: efectoRecepcion.estado } : {}) },
      });
      if (errorRpc) throw errorRpc;
      if (res?.resultado === "version_cambiada") continue;
      return {
        resultado: res?.resultado ?? null,
        transicion,
        preliquidacionId: sede.preliquidacion_id,
        sedeId: sede.id,
        sedeVersion: res?.sede_version ?? Number(sede.version) + 1,
      };
    }
    console.error(`🟠 SIESA envío #${envio.id}: la sede de preliquidación cambió de versión ${REINTENTOS_SINCRONIZAR_SEDE} veces; queda para la próxima corrida.`);
    return null;
  } catch (e) {
    console.error(`🔴 SIESA envío #${envio.id}: no se pudo sincronizar la sede de preliquidación (${e?.message}).`);
    return null;
  }
}

/**
 * Tras confirmar a mano una oficial `sin_confirmar` de una sede de la preliquidación, manda el CEI de
 * vísceras de la recepción (mismo camino que al quedar ok en una corrida) y avisa si falla. Nunca lanza.
 */
async function viscerasTrasConfirmarOficial(oficial, sincronizada, { inicio }) {
  try {
    const r = await enviarViscerasPreliquidacion(oficial.recepcion_id, {
      por: oficial.resuelto_por ?? undefined,
      restante: () =>
        esperaParaEnvio(Date.now() - inicio, {
          maxEsperaMs: TIMEOUT_INICIAL_MS,
          minimoMs: ESPERA_MINIMA_CIERRE_MS,
        }),
    });
    const alerta = alertaDeViscerasSede(r, {
      preliquidacionId: sincronizada.preliquidacionId,
      sedeId: sincronizada.sedeId,
      ocurrencia: sincronizada.sedeVersion,
      recepcionId: oficial.recepcion_id,
    });
    if (alerta) {
      const { encolarAlerta } = await import("../services/preliquidacionAlertas.js");
      await encolarAlerta(alerta, { log: console });
    }
  } catch (e) {
    console.error(`🔴 SIESA envío #${oficial.id}: las vísceras de la sede no se pudieron mandar (${e?.message}).`);
  }
}

/**
 * Resolver un envío que quedó en el aire, después de mirar en SIESA.
 *
 * `sin_confirmar` (timeout o corte después de mandar) o un `enviando`
 * abandonado (la función murió en el medio). El sistema no puede saber si
 * SIESA lo creó; una persona sí, buscando la referencia. Hasta que lo diga, el
 * envío bloquea el reintento: mejor trabado que duplicado.
 *
 *   `ok`        está en SIESA → queda ok. Si es oficial, sale el correo de
 *               anulación que el envío no llegó a mandar.
 *   `no_llego`  no está → queda error, y se puede reintentar.
 *
 * @param {number|string} id
 * @param {{ resultado: "ok"|"no_llego", por?: string }} p
 */
export async function resolver(id, { resultado, por } = {}) {
  const inicioResolver = Date.now();
  if (!["ok", "no_llego"].includes(resultado)) {
    throw createError(400, 'resultado tiene que ser "ok" o "no_llego".');
  }

  const { data: envio, error } = await supabase
    .from(TABLA)
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer el envío", MIGRACIONES);
  if (!envio) throw createError(404, "Envío no encontrado.");

  const abandonado =
    envio.estado === "enviando" &&
    Date.now() - new Date(envio.enviado_at).getTime() > ENVIANDO_ABANDONADO_MS;
  if (envio.estado !== "sin_confirmar" && !abandonado) {
    throw createError(
      409,
      envio.estado === "enviando"
        ? "El envío todavía está en curso. Esperá un par de minutos."
        : `El envío está en "${envio.estado}": no hay nada que resolver.`,
    );
  }

  const nota =
    resultado === "ok"
      ? `Confirmado en SIESA por ${por || "el admin"}.`
      : `Marcado como no llegó por ${por || "el admin"}.`;
  const { data, error: e2 } = await supabase
    .from(TABLA)
    .update({
      estado: resultado === "ok" ? "ok" : "error",
      error: [envio.error, nota].filter(Boolean).join(" "),
      resuelto_por: por || null,
      resuelto_at: new Date().toISOString(),
    })
    .eq("id", id)
    // Si alguien lo resolvió al mismo tiempo, no se pisa.
    .eq("estado", envio.estado)
    .select("*")
    .maybeSingle();
  if (e2) fallarSiFaltaMigracion(e2, "No se pudo resolver el envío", MIGRACIONES);
  if (!data) throw createError(409, "Otro usuario ya resolvió este envío. Actualizá.");

  if (data.estado === "ok" && data.tipo === TIPO_ENVIO.OFICIAL) {
    if (data.recepcion_id) {
      const recepcion = await cargarRecepcion(data.recepcion_id);
      const inicial = await ultimoEnvio(data.recepcion_id, TIPO_ENVIO.INICIAL);
      await avisarAnulacion(recepcion, inicial, data);
    } else {
      // Oficial de la liquidación. La liquidación NO se cierra acá: el admin vuelve
      // a "Enviar entrada oficial", que ve la oficial en ok y solo cierra.
      const { data: liq } = await supabase
        .from("carnes_liquidaciones")
        .select("id, especie")
        .eq("id", data.liquidacion_id)
        .maybeSingle();
      if (!data.fecha_docto) {
        // El consolidado de antes de sql/033: un solo documento con todas las
        // recepciones con las que salió. Igual que siempre.
        const ids = data.recepcion_ids?.length ? data.recepcion_ids : await idsDeLiquidacion(data.liquidacion_id);
        const recepciones = [];
        for (const rid of ids) recepciones.push(await cargarRecepcion(rid));
        await avisarAnulacionLiquidacion(liq, recepciones, data);
      } else {
        // Un documento por fecha (sql/033). El correo pide anular las iniciales de
        // TODA la liquidación, así que solo sale cuando el último documento
        // entra: con la mitad de las fechas en SIESA, anular las iniciales dejaría
        // carne sin su entrada.
        const todas = await idsDeLiquidacion(data.liquidacion_id);
        const filas = await oficialesDeLiquidacion(data.liquidacion_id);
        if (oficialCompleta(filas, todas) && filas.some((o) => !o.aviso_anulacion)) {
          const recepciones = [];
          for (const rid of todas) recepciones.push(await cargarRecepcion(rid));
          await avisarAnulacionLiquidacion(liq, recepciones, filas);
        }
      }
    }
  }

  // Preliquidación: la sede que referencia este envío sigue lo que la persona confirmó.
  if (data.recepcion_id && data.tipo === TIPO_ENVIO.OFICIAL) {
    const sincronizada = await sincronizarSedeDePreliquidacion(data, data.estado === "ok" ? "resuelto_ok" : "resuelto_error");
    // La sede pasó a enviada: puede completar la preliquidación (D3). No lanza.
    if (sincronizada?.resultado === "ok" && sincronizada.transicion?.efectos?.some((e) => e.tipo === "intentar_autocierre")) {
      await intentarAutocierre(sincronizada.preliquidacionId);
    }
    // La oficial acaba de quedar ok por confirmación humana: el CEI de vísceras la acompaña. No lanza.
    if (sincronizada?.resultado === "ok" && sincronizada.transicion?.estado === "enviada") {
      await viscerasTrasConfirmarOficial(data, sincronizada, { inicio: inicioResolver });
    }
  }

  // Recepción de PROVEEDOR: si lo que se confirmó es la entrada, la recepción pasa
  // a Enviada_SIESA y sale la nota crédito si corresponde. Sin esto, resolver un
  // `sin_confirmar` como ok la dejaría trabada en Finalizada.
  if (data.estado === "ok" && esTipoProveedor(data.tipo)) {
    return { ...data, seguimiento: await seguirTrasResolverProveedor(data) };
  }
  return data;
}

/**
 * Las oficiales de una liquidación se anularon en SIESA: se refleja acá y se
 * deja la liquidación lista para volver a mandar.
 *
 * Lo que hace, en este orden:
 *   1. Los envíos oficiales (ok, duplicado o sin_confirmar) pasan a `anulado`.
 *      Eso libera el índice único de sql/010: se puede reservar uno nuevo.
 *      Con `inicialesAnuladas`, las iniciales también: así el reenvío no pide
 *      anular una inicial que ya no existe.
 *   2. Las recepciones vuelven de `Enviado_SIESA` a `Costeado`.
 *   3. La liquidación vuelve de `Cerrada` a `Costeada`, con los costos intactos.
 *
 * Después el admin verifica los costos —o reabre, corrige y vuelve a costear—
 * y manda la oficial de nuevo. Los duplicados los sigue cuidando el candado.
 *
 * NO toca SIESA: la anulación allá la hace una persona. Esto solo registra que
 * ya se hizo, y por eso lo dice quien lo marca.
 *
 * @param {number|string} liquidacionId
 * @param {{ por?: string, motivo?: string, inicialesAnuladas?: boolean }} p
 */
export async function anularOficiales(liquidacionId, { por, motivo, inicialesAnuladas = false } = {}) {
  const { data: liq, error } = await supabase
    .from("carnes_liquidaciones")
    .select("id, estado")
    .eq("id", liquidacionId)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer la liquidación", MIGRACIONES);
  if (!liq) throw createError(404, "Liquidación no encontrada.");

  const { data: recs, error: e1 } = await supabase
    .from("carnes_recepciones")
    .select("id")
    .eq("liquidacion_id", liquidacionId);
  if (e1) fallarSiFaltaMigracion(e1, "Error al leer las recepciones", MIGRACIONES);
  const ids = (recs || []).map((r) => r.id);
  if (!ids.length) throw createError(409, "La liquidación no tiene recepciones.");

  // Un envío en curso de verdad (no abandonado) todavía puede terminar ok: no
  // se anula algo que SIESA quizás está creando en este momento.
  // Por sede y la consolidada (que no tiene recepción, va por liquidación).
  const [porSede, consolidada] = await Promise.all([
    supabase.from(TABLA).select("id, referencia, enviado_at").in("recepcion_id", ids).eq("estado", "enviando"),
    supabase
      .from(TABLA)
      .select("id, referencia, enviado_at")
      .eq("liquidacion_id", liquidacionId)
      .is("recepcion_id", null)
      .eq("estado", "enviando"),
  ]);
  const e2 = porSede.error || consolidada.error;
  if (e2) fallarSiFaltaMigracion(e2, "Error al leer los envíos", MIGRACIONES);
  const enCurso = [...(porSede.data || []), ...(consolidada.data || [])];
  const vivos = enCurso.filter(
    (e) => Date.now() - new Date(e.enviado_at).getTime() <= ENVIANDO_ABANDONADO_MS,
  );
  if (vivos.length) {
    throw createError(
      409,
      `Hay envíos en curso (${vivos.map((e) => e.referencia).join(", ")}). Esperá a que terminen.`,
    );
  }

  const tipos = inicialesAnuladas
    ? [TIPO_ENVIO.OFICIAL, TIPO_ENVIO.INICIAL]
    : [TIPO_ENVIO.OFICIAL];
  const marca = {
    estado: "anulado",
    anulado_por: por || null,
    anulado_at: new Date().toISOString(),
    motivo_anulacion: String(motivo ?? "").trim() || null,
  };

  // Dos updates y no uno: un `enviando` solo se anula si ya está ABANDONADO,
  // y la condición va en la misma consulta que lo cambia. Si fuera en el
  // chequeo de arriba, un envío reservado entre el chequeo y el update se
  // anularía estando vivo, con su POST a SIESA todavía en camino.
  const limite = new Date(Date.now() - ENVIANDO_ABANDONADO_MS).toISOString();
  const { data: cerrados, error: e3 } = await supabase
    .from(TABLA)
    .update(marca)
    .in("recepcion_id", ids)
    .in("tipo", tipos)
    .in("estado", ["ok", "duplicado", "sin_confirmar"])
    .select("id, tipo, referencia");
  let abandonados = [];
  if (!e3) {
    const r = await supabase
      .from(TABLA)
      .update(marca)
      .in("recepcion_id", ids)
      .in("tipo", tipos)
      .eq("estado", "enviando")
      .lt("enviado_at", limite)
      .select("id, tipo, referencia");
    if (r.error) fallarSiFaltaMigracion(r.error, "No se pudieron anular los envíos", MIGRACIONES);
    abandonados = r.data || [];
  }
  // La consolidada: misma regla, pero se busca por liquidación.
  let consolidadas = [];
  if (!e3) {
    const [c1, c2] = await Promise.all([
      supabase
        .from(TABLA)
        .update(marca)
        .eq("liquidacion_id", liquidacionId)
        .is("recepcion_id", null)
        .eq("tipo", TIPO_ENVIO.OFICIAL)
        .in("estado", ["ok", "duplicado", "sin_confirmar"])
        .select("id, tipo, referencia"),
      supabase
        .from(TABLA)
        .update(marca)
        .eq("liquidacion_id", liquidacionId)
        .is("recepcion_id", null)
        .eq("tipo", TIPO_ENVIO.OFICIAL)
        .eq("estado", "enviando")
        .lt("enviado_at", limite)
        .select("id, tipo, referencia"),
    ]);
    const ec = c1.error || c2.error;
    if (ec) fallarSiFaltaMigracion(ec, "No se pudo anular la oficial consolidada", MIGRACIONES);
    consolidadas = [...(c1.data || []), ...(c2.data || [])];
  }
  const anulados = [...(cerrados || []), ...abandonados, ...consolidadas];
  if (e3) {
    // Sin sql/011, el CHECK no conoce `anulado`.
    if (e3.code === "23514") {
      throw createError(
        503,
        "A la base le falta sql/011_siesa_anulacion.sql. Corrélo en Supabase y volvé a intentar.",
      );
    }
    fallarSiFaltaMigracion(e3, "No se pudieron anular los envíos", MIGRACIONES);
  }
  const oficiales = (anulados || []).filter((e) => e.tipo === TIPO_ENVIO.OFICIAL);
  if (!oficiales.length && liq.estado !== "Cerrada") {
    throw createError(409, "Esta liquidación no tiene entradas oficiales para anular.");
  }

  const { data: reabiertas, error: e4 } = await supabase
    .from("carnes_recepciones")
    .update({ estado: ESTADOS.COSTEADO, siesa_at: null })
    .in("id", ids)
    .eq("estado", ESTADOS.ENVIADO_SIESA)
    .select("id");
  if (e4) fallarSiFaltaMigracion(e4, "No se pudieron reabrir las recepciones", MIGRACIONES);

  if (liq.estado === "Cerrada") {
    const { error: e5 } = await supabase
      .from("carnes_liquidaciones")
      .update({ estado: "Costeada" })
      .eq("id", liquidacionId);
    if (e5) fallarSiFaltaMigracion(e5, "No se pudo reabrir la liquidación", MIGRACIONES);
  }

  console.log(
    `↩️  Liquidación #${liquidacionId}: ${oficiales.length} oficial(es) anulada(s) por ${por || "—"}.`,
  );
  return {
    anulados: (anulados || []).map((e) => ({ id: e.id, tipo: e.tipo, referencia: e.referencia })),
    recepciones: (reabiertas || []).length,
  };
}

/**
 * La oficial de UNA recepción (sede de preliquidación) se anuló en SIESA: se refleja acá.
 *
 * Es la misma regla de `anularOficiales`, acotada a una recepción y sin tocar la liquidación (la
 * sede de una preliquidación no tiene `carnes_liquidaciones`): la oficial vigente (ok, duplicado o
 * sin_confirmar) pasa a `anulado`, lo que libera el índice único de sql/010. El estado de la
 * recepción y de la sede lo escribe quien llama, con el CAS de la sede.
 *
 * Idempotente: sin oficial vigente no hace nada y devuelve `anulados: []`. NO toca SIESA (la
 * anulación allá la hace una persona) y un `enviando` vivo se rechaza con 409: SIESA puede estar
 * creándolo en este momento.
 *
 * @param {number|string} recepcionId
 * @param {{ por?: string, motivo?: string }} [p]
 * @returns {Promise<{anulados: Array<{id: number, tipo: string, referencia: string}>}>}
 */
export async function anularOficialRecepcion(recepcionId, { por, motivo } = {}) {
  const { data: enCurso, error: e0 } = await supabase
    .from(TABLA)
    .select("id, referencia, enviado_at")
    .eq("recepcion_id", recepcionId)
    .eq("tipo", TIPO_ENVIO.OFICIAL)
    .eq("estado", "enviando");
  if (e0) fallarSiFaltaMigracion(e0, "Error al leer los envíos", MIGRACIONES);
  const vivos = (enCurso || []).filter(
    (e) => Date.now() - new Date(e.enviado_at).getTime() <= ENVIANDO_ABANDONADO_MS,
  );
  if (vivos.length) {
    throw createError(
      409,
      `Hay envíos en curso (${vivos.map((e) => e.referencia).join(", ")}). Espere a que terminen.`,
    );
  }

  const marca = {
    estado: "anulado",
    anulado_por: por || null,
    anulado_at: new Date().toISOString(),
    motivo_anulacion: String(motivo ?? "").trim() || null,
  };
  const { data: cerrados, error: e1 } = await supabase
    .from(TABLA)
    .update(marca)
    .eq("recepcion_id", recepcionId)
    .eq("tipo", TIPO_ENVIO.OFICIAL)
    .in("estado", ["ok", "duplicado", "sin_confirmar"])
    .select("id, tipo, referencia");
  if (e1) {
    // Sin sql/011, el CHECK no conoce `anulado`.
    if (e1.code === "23514") {
      throw createError(503, "A la base le falta sql/011_siesa_anulacion.sql. Corra el script en Supabase y vuelva a intentar.");
    }
    fallarSiFaltaMigracion(e1, "No se pudo anular la oficial de la recepción", MIGRACIONES);
  }
  // Un `enviando` solo se anula si ya está ABANDONADO; la condición va en la misma consulta que lo cambia.
  const limite = new Date(Date.now() - ENVIANDO_ABANDONADO_MS).toISOString();
  const { data: abandonados, error: e2 } = await supabase
    .from(TABLA)
    .update(marca)
    .eq("recepcion_id", recepcionId)
    .eq("tipo", TIPO_ENVIO.OFICIAL)
    .eq("estado", "enviando")
    .lt("enviado_at", limite)
    .select("id, tipo, referencia");
  if (e2) fallarSiFaltaMigracion(e2, "No se pudo anular la oficial de la recepción", MIGRACIONES);

  const { error: e3 } = await supabase.from("carnes_recepciones").update({ siesa_at: null }).eq("id", recepcionId);
  if (e3) fallarSiFaltaMigracion(e3, "No se pudo limpiar la fecha de SIESA de la recepción", MIGRACIONES);

  const anulados = [...(cerrados || []), ...(abandonados || [])].map((e) => ({
    id: e.id,
    tipo: e.tipo,
    referencia: e.referencia,
  }));
  console.log(`↩️  Recepción #${recepcionId}: ${anulados.length} oficial(es) anulada(s) por ${por || "—"}.`);
  return { anulados };
}

/**
 * El ADMIN borra un envío que quedó en `error`.
 *
 * Solo ese estado: ver `puedeEliminarEnvio` en `shared/eliminacionAdmin.js`.
 * No toca el candado de sql/010 —ese índice único solo cubre
 * `enviando`/`ok`/`sin_confirmar`— así que un `error` nunca lo ocupaba y
 * borrarlo no destraba ni traba nada.
 */
export async function eliminarEnvioAdmin(id) {
  const { data, error } = await supabase
    .from(TABLA)
    .select("id, estado, referencia")
    .eq("id", id)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer el envío", MIGRACIONES);
  if (!data) throw createError(404, "Envío no encontrado.");

  const { ok, motivo } = puedeEliminarEnvio({ estado: data.estado });
  if (!ok) throw createError(409, motivo);

  const { error: errorBorrar } = await supabase.from(TABLA).delete().eq("id", id);
  if (errorBorrar) fallarSiFaltaMigracion(errorBorrar, "No se pudo borrar el envío", MIGRACIONES);

  console.log(`🗑️  Envío SIESA #${id} (${data.referencia}) eliminado por el admin.`);
  return { eliminado: Number(id), referencia: data.referencia };
}

// ─── Ajuste de inventario de vísceras (CEI) ────────────────────────────────
//
// UN documento por LIQUIDACIÓN, con las vísceras de todas sus sedes (ver
// `shared/siesaAjusteVisceras.js`). Se guarda como la oficial consolidada:
// `recepcion_id` NULL, `liquidacion_id` lleno, `recepcion_ids` con las sedes que
// iban, y su candado de una vigente por liquidación es el índice de sql/020.
//
// Se manda DESPUÉS de la entrada oficial, y SIESA lo contabiliza al importar: no
// hay etapa de elaboración donde alguien lo revise. Es un solo POST, todo o
// nada: si una sede tiene un bloqueo, no sale nada.
//
// Antes era un documento por sede (sql/019). Esas filas —con `recepcion_id`
// lleno— quedan como historial, y mientras alguna siga vigente (ok, enviando o
// sin confirmar) el consolidado no sale: esas vísceras ya están en SIESA en otro
// documento y entrarían dos veces.
//
// El tiempo lo cuida `esperaParaSede` (shared/siesaAjusteVisceras.js): la espera
// a SIESA es TIMEOUT_OFICIAL_MS (4 min) recortada para terminar antes del límite
// de la función en Vercel (300 s).

const COLUMNAS_AJUSTE =
  // `fecha_docto` y `recepcion_ids` los lee `planearDocumentosPorFecha`: sin ellos
  // toda fila parece del consolidado de antes de sql/033 y cubriría todas las fechas.
  "id, recepcion_id, estado, referencia, enviado_at, error, renglones, total_kilos, total_valor, " +
  "fecha_docto, recepcion_ids";

/**
 * El ajuste de una FECHA de la liquidación (AAAAMMDD) que ocupa el lugar
 * —enviando, ok o sin_confirmar—, o null. Es el que cuida el índice
 * `uq_carnes_siesa_envios_ajuste_fecha_vigente` de sql/033 (antes, el de sql/020
 * por liquidación): sirve para encontrar al ganador cuando el candado rechaza una
 * reserva repetida.
 */
async function ajusteDeLiquidacionFecha(liquidacionId, fecha) {
  const { data, error } = await supabase
    .from(TABLA)
    .select("*")
    .eq("liquidacion_id", liquidacionId)
    .is("recepcion_id", null)
    .eq("tipo", TIPO_AJUSTE_VISCERAS)
    .eq("fecha_docto", fechaDocto(fecha))
    .in("estado", VIGENTES)
    .order("enviado_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer el ajuste de vísceras", MIGRACIONES);
  return data || null;
}

/**
 * Todo lo que hay que saber de la liquidación para decidir el ajuste: sus
 * recepciones, el documento armado con los datos de AHORA, el estado de los
 * envíos y qué entrada oficial cubre a cada sede.
 *
 * Se usa al previsualizar y justo antes de mandar; la segunda no reusa la
 * primera.
 */
async function evaluarAjuste(liquidacionId) {
  const { data: liq, error } = await supabase
    .from("carnes_liquidaciones")
    .select("id, estado, especie")
    .eq("id", liquidacionId)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer la liquidación", MIGRACIONES);
  if (!liq) throw createError(404, "Liquidación no encontrada.");

  const ids = await idsDeLiquidacion(liquidacionId);
  const recepciones = [];
  for (const id of ids) recepciones.push(await cargarRecepcion(id));
  // Un documento por fecha de ingreso (sql/033). Con las vísceras de un solo día
  // es el documento de siempre; `armado` conserva la forma de antes (todas las
  // sedes, todos los bloqueos) para quien lee la liquidación entera.
  const armadoFechas = armarAjustesViscerasLiquidacion({
    liquidacionId,
    recepciones,
    config: DOCUMENTO_AJUSTE_VISCERAS,
  });
  const armado = {
    ...armadoFechas.armado,
    porSede: armadoFechas.porSede,
    vacio: armadoFechas.vacio,
    bloqueos: armadoFechas.bloqueos,
    recepcion_ids: armadoFechas.recepcion_ids,
  };

  const [consolidados, anteriores, oficiales, porSede] = await Promise.all([
    supabase
      .from(TABLA)
      .select(COLUMNAS_AJUSTE)
      .eq("liquidacion_id", liquidacionId)
      .is("recepcion_id", null)
      .eq("tipo", TIPO_AJUSTE_VISCERAS)
      .order("enviado_at", { ascending: false }),
    ids.length
      ? supabase
          .from(TABLA)
          .select(COLUMNAS_AJUSTE)
          .in("recepcion_id", ids)
          .eq("tipo", TIPO_AJUSTE_VISCERAS)
          .order("enviado_at", { ascending: false })
      : { data: [], error: null },
    oficialesDeLiquidacion(liquidacionId),
    ids.length
      ? supabase
          .from(TABLA)
          .select("recepcion_id, payload")
          .in("recepcion_id", ids)
          .eq("tipo", TIPO_ENVIO.OFICIAL)
          .eq("estado", "ok")
      : { data: [], error: null },
  ]);
  for (const r of [consolidados, anteriores, porSede]) {
    if (r.error) fallarSiFaltaMigracion(r.error, "Error al leer los envíos", MIGRACIONES);
  }

  // De los documentos de la liquidación: los vigentes (son los que ocupan el
  // lugar, uno por fecha) y el último intento, para mostrar qué pasó.
  const filas = consolidados.data || [];
  const vigentes = filas.filter((f) => VIGENTES.includes(f.estado));
  const vigente = vigentes[0] || null;
  const ultimo = filas[0] || null;
  // Cada fecha armada hoy contra lo que ya está guardado. Las filas de antes de
  // sql/033 (sin `fecha_docto`) cubren todas las fechas.
  const plan = planearDocumentosPorFecha({
    documentos: armadoFechas.documentos,
    filas,
    comparaRecepciones: false,
  });

  // De los de antes (por sede): por recepción, igual.
  const previos = new Map();
  for (const a of anteriores.data || []) {
    const p = previos.get(a.recepcion_id) || { vigente: null, ultimo: null };
    if (!p.ultimo) p.ultimo = a;
    if (!p.vigente && VIGENTES.includes(a.estado)) p.vigente = a;
    previos.set(a.recepcion_id, p);
  }

  const cobertura = coberturaOficial({ ids, consolidadas: oficiales, porSede: porSede.data || [] });
  const compensaciones = await compensacionesDeLiquidacion(liquidacionId);
  return {
    liq,
    ids,
    recepciones,
    armado,
    documentos: armadoFechas.documentos,
    plan,
    vigentes,
    vigente,
    ultimo,
    previos,
    cobertura,
    anteriores: anteriores.data || [],
    compensaciones,
  };
}

/** Lo que el front necesita de un envío de ajuste. */
const resumenAjuste = (a) =>
  a
    ? {
        id: a.id,
        estado: a.estado,
        referencia: a.referencia,
        enviado_at: a.enviado_at,
        error: a.error ?? null,
      }
    : null;

/**
 * Qué pasaría al mandar el ajuste de vísceras de una liquidación, sin mandar
 * nada: el documento, el desglose por sede y qué lo bloquea.
 *
 * El estado del documento:
 *   pendiente   tiene vísceras para ajustar y no hay envío vigente
 *   enviado     ya está en SIESA (ok)
 *   enCurso     hay uno enviando o sin confirmar: hasta resolverlo no se manda
 *   vacio       ninguna sede tiene vísceras con código y cantidad
 *
 * Los bloqueos son del DOCUMENTO: uno solo, todo o nada. Cada sede además
 * trae los suyos para poder señalarla en la lista.
 */
function construirPrevia(ev) {
  const { liq, recepciones, armado, ultimo, previos, cobertura, plan, vigentes } = ev;
  // Con un documento por fecha (sql/033): enviado = todos están en SIESA; enCurso =
  // alguno está enviándose o sin confirmar; pendiente = falta mandar alguno y
  // ninguno está en curso. Con una sola fecha es lo de siempre.
  const enviado =
    vigentes.length > 0 &&
    vigentes.every((f) => f.estado === "ok") &&
    plan.pendientes.length === 0 &&
    plan.desfasados.length === 0;
  const enCurso = vigentes.some((f) => f.estado !== "ok");
  const pendiente = !armado.vacio && plan.pendientes.length > 0 && !enCurso;
  // Lo que ya entró no vuelve a bloquear lo que falta: solo cuentan los
  // documentos por mandar.
  const fechasPendientes = new Set(plan.pendientes.map((i) => i.fecha));
  const bloqueosDocumento = armado.vacio
    ? armado.bloqueos
    : [...new Set(plan.pendientes.flatMap((i) => i.documento.armado.bloqueos))];
  // Documentos que se mandan (todos, si ya no falta ninguno): para el resumen.
  const aMandar = (plan.pendientes.length ? plan.pendientes : plan.items).map((i) => i.documento.armado);
  const sumar = (campo) => aMandar.reduce((a, d) => a + (d.resumen[campo] || 0), 0);
  // El envío que "representa" a la liquidación: el que está en curso; si no hay,
  // el último intento mientras falte algo (para mostrar el error); si no, el vigente.
  const representante = enCurso
    ? vigentes.find((f) => f.estado !== "ok")
    : pendiente
      ? ultimo
      : vigentes[0] || ultimo;

  const nombres = new Map(recepciones.map((r) => [r.id, r.sede?.nombre ?? `Recepción #${r.id}`]));
  const guarda = guardaAjustesPorSede(ev.anteriores, nombres);

  const bloqueos = [];
  const configurado = siesaConfigurado();
  if (!enviado) {
    if (!siesaActivo()) {
      bloqueos.push("El envío a SIESA está apagado (CARNES_SIESA_ACTIVO no es true).");
    }
    if (!configurado) {
      bloqueos.push(`SIESA no está configurado. Faltan: ${faltantesSiesa().join(", ")}.`);
    }
  }

  const sedes = armado.porSede.map((s) => {
    const recepcion = recepciones.find((r) => r.id === s.recepcion_id);
    // Lo que solo importa si todavía se va a mandar el documento.
    const extra = [];
    if (pendiente && !s.vacio && cobertura.size > 0) {
      const cubre = cobertura.get(s.recepcion_id);
      if (!cubre) {
        // Hay entrada oficial en SIESA, pero salió sin esta recepción: se la
        // vinculó después. Sus vísceras entrarían sin la carne que las trajo.
        extra.push(
          "No está en la entrada oficial que ya está en SIESA (se vinculó después de " +
            "enviarla). El ajuste se manda cuando su carne esté en SIESA.",
        );
      } else {
        // Las CEA anteriores al 29/09/2026 llevaban las vísceras como un renglón
        // más: mandar el ajuste las entraría dos veces, y contabilizado.
        const yaEstan = viscerasEnCea({
          payload: cubre.payload,
          items: recepcion?.items,
          bodega: recepcion?.sede?.bodega_siesa,
        });
        if (yaEstan.length) {
          extra.push(
            `La entrada oficial que ya está en SIESA trae estas vísceras: ${yaEstan.join(", ")}. ` +
              "Mandar el ajuste las entraría dos veces. Anulá esa entrada oficial y volvela a " +
              "enviar (ya sin vísceras) antes de hacer el ajuste.",
          );
        }
      }
    }
    const p = previos.get(s.recepcion_id);
    return {
      recepcion_id: s.recepcion_id,
      sede: s.sede,
      fecha: s.fecha,
      resumen: s.resumen,
      renglones: s.renglones,
      bloqueos:
        pendiente && fechasPendientes.has(fechaSiesa(s.fecha) ?? null) ? [...s.bloqueos, ...extra] : [],
      vacio: s.vacio,
      // El ajuste POR SEDE de antes, si esta recepción lo tuvo.
      anterior: p ? resumenAjuste(p.vigente || p.ultimo) : null,
    };
  });

  // Un ajuste en SIESA que no trae todas las recepciones con vísceras de su fecha
  // (se vinculó una después de enviarlo): no se da por enviado ni se cierra en falso.
  if (plan.desfasados.length) {
    bloqueos.push(
      `El ajuste de vísceras ${plan.desfasados.map((i) => i.envio.referencia).join(", ")} salió sin alguna ` +
        "recepción de su fecha que hoy tiene vísceras. Anulalo en SIESA y registrá la anulación antes de seguir.",
    );
  }
  if (!enviado) {
    const repetidas = referenciasEnConflicto(plan.items);
    if (repetidas.length) {
      bloqueos.push(
        `Dos ajustes de vísceras tendrían la misma referencia (${repetidas.join(", ")}). No se manda para no confundirlos en SIESA: avisá a sistemas.`,
      );
    }
  }
  if (pendiente) {
    if (cobertura.size === 0) {
      // Ninguna sede tiene su entrada oficial en SIESA. Si solo faltan algunas, el
      // bloqueo es de cada una.
      bloqueos.push(
        "La entrada oficial todavía no está en SIESA. El ajuste de vísceras se manda después de ella.",
      );
    }
    bloqueos.push(...bloqueosDocumento);
    // Un documento en SIESA con una fecha que ya no es la de ninguna recepción con
    // vísceras: cambió la fecha de ingreso o se quitaron las vísceras después de
    // enviar. Mandar la fecha nueva las entraría dos veces.
    if (plan.huerfanos.length) {
      bloqueos.push(
        `Hay ajustes de vísceras en SIESA con una fecha que ya no corresponde a ninguna recepción ` +
          `(${plan.huerfanos.map((e) => `${e.referencia}, ${e.fecha_docto}`).join("; ")}). ` +
          "Anulalos en SIESA y registrá la anulación antes de seguir.",
      );
    }
    for (const s of sedes) {
      for (const b of s.bloqueos) bloqueos.push(`${s.sede ?? `Recepción #${s.recepcion_id}`}: ${b}`);
    }
    bloqueos.push(...guarda.bloqueos);
    // Un ajuste por faltante en curso o sin confirmar: no se sabe si su saldo ya
    // está en SIESA, y reenviar sin saberlo compensaría dos veces.
    for (const c of ev.compensaciones.filter((x) => ["enviando", "sin_confirmar"].includes(x.estado))) {
      bloqueos.push(
        `El ajuste por faltante ${c.referencia} (bodega ${c.bodega}) está ${
          c.estado === "enviando" ? "en curso" : "sin confirmar"
        }: SIESA pudo haberlo creado. Buscalo en SIESA por bodega, fecha e ítem y marcalo desde ` +
          "Envíos a SIESA antes de volver a enviar.",
      );
    }
  }

  const anteriores = sedes
    .filter((s) => s.anterior)
    .map((s) => ({
      recepcion_id: s.recepcion_id,
      sede: s.sede,
      envio: s.anterior,
      vigente: VIGENTES.includes(s.anterior.estado),
    }));

  return {
    liquidacion: liq,
    documento: {
      nombre: DOCUMENTO_AJUSTE_VISCERAS.nombreDocumento,
      tipoDocto: DOCUMENTO_AJUSTE_VISCERAS.tipoDocto,
      // Con una sola fecha, la referencia del documento; con varias, las de los
      // que faltan por mandar (o todas, si ya entraron).
      referencia:
        aMandar.length > 1 ? aMandar.map((d) => d.resumen.referencia).join(", ") : armado.resumen.referencia,
      consecutivo: armado.resumen.consecutivo,
      fecha: armado.resumen.fecha,
      sedes: aMandar.length > 1 ? sumar("sedes") : armado.resumen.sedes,
      renglones: aMandar.length > 1 ? sumar("renglones") : armado.resumen.renglones,
      totalKilos: aMandar.length > 1 ? Math.round(sumar("totalKilos") * 1000) / 1000 : armado.resumen.totalKilos,
      totalValor: aMandar.length > 1 ? Math.round(sumar("totalValor") * 100) / 100 : armado.resumen.totalValor,
    },
    // El detalle por fecha de ingreso (sql/033): una entrada por documento.
    // `estado`: pendiente | enviando | ok | sin_confirmar.
    documentos: plan.items.map((i) => ({
      fecha: fechaDocto(i.fecha),
      referencia: i.envio && !i.deLegado ? i.envio.referencia : i.documento.armado.resumen.referencia,
      estado: i.estado,
      deLegado: i.deLegado,
      sedes: i.documento.armado.resumen.sedes,
      renglones: i.documento.armado.resumen.renglones,
      totalKilos: i.documento.armado.resumen.totalKilos,
      totalValor: i.documento.armado.resumen.totalValor,
      envio: resumenAjuste(i.envio),
    })),
    configurado,
    activo: siesaActivo(),
    bloqueos,
    sedes,
    // Los ajustes por sede de antes. Mientras alguno esté vigente, bloquean.
    anteriores,
    // El envío que representa a la liquidación (ver `representante`).
    envio: resumenAjuste(representante),
    // Los ajustes por faltante (compensaciones) de esta liquidación, y si el
    // conector para mandarlos está configurado. No bloquea el envío: el ajuste
    // de vísceras puede entrar sin compensar; solo importa si SIESA rechaza por
    // faltante.
    compensaciones: ev.compensaciones,
    compensacionBloqueo: bloqueoAjusteFaltante(),
    enviado,
    enCurso,
    pendiente,
    vacio: armado.vacio,
    totales: {
      sedes: aMandar.length > 1 ? sumar("sedes") : armado.resumen.sedes,
      renglones: aMandar.length > 1 ? sumar("renglones") : armado.resumen.renglones,
      totalValor: aMandar.length > 1 ? Math.round(sumar("totalValor") * 100) / 100 : armado.resumen.totalValor,
    },
    // Algunas fechas ya entraron y otras faltan.
    parcial: plan.parcial,
    puedeEnviar: pendiente && bloqueos.length === 0,
  };
}

/** GET — qué se mandaría en el ajuste de vísceras de la liquidación. */
export async function previsualizarAjusteVisceras(liquidacionId) {
  const ev = await evaluarAjuste(liquidacionId);
  // Con vísceras que salieron al cerrar la recepción, la vista es por recepción.
  const porRecepcion = await evaluarPorRecepcion(ev);
  return porRecepcion ? construirPreviaPorRecepcion(ev, porRecepcion) : construirPrevia(ev);
}

// ─── Compensación por faltante de inventario ───────────────────────────────
//
// Si SIESA rechaza el ajuste de vísceras SOLO por "Item sin cantidad disponible"
// (la bodega no tiene el saldo que el documento exige), se manda un ajuste de
// inventario CPE por exactamente lo que falta —uno por bodega— y se REENVÍA el
// ajuste de vísceras. Es el remedio de siesa-pos-sync (`ajustarInventario`) con
// un conector propio de carnes (`DOCUMENTO_AJUSTE_FALTANTE`, sql/021).
//
// ─── Cómo retoma un segundo clic ────────────────────────────────────────────
//
// Cada `enviar` empieza otra vez por el ajuste de vísceras, no por las
// compensaciones de un rechazo anterior. Es a propósito: el "Faltante Inv." que
// devuelve SIESA es lo que TODAVÍA falta ahora, así que las compensaciones que ya
// entraron (`ok`) no reaparecen —su saldo ya está en SIESA— y nunca se repiten,
// mientras que reusar las de un origen viejo podía inyectar inventario por un
// faltante que alguien ya arregló a mano. Lo que sí se cuida por origen es que
// dos pedidos simultáneos no compensen lo mismo dos veces: el índice de sql/021 es
// único por (envío rechazado, bodega). Un ajuste por faltante en curso o sin
// confirmar bloquea el reenvío hasta resolverlo, porque no se sabe si su saldo ya
// está en SIESA.

/** Cuántas veces se reenvía el ajuste de vísceras en un mismo pedido. */
const MAX_RONDAS_AJUSTE = 3;

/** Lo que el front necesita de una compensación (con lo que se mandó, del payload). */
const resumenCompensacion = (f) => ({
  id: f.id,
  estado: f.estado,
  referencia: f.referencia,
  bodega: f.bodega ?? null,
  envio_origen_id: f.envio_origen_id ?? null,
  enviado_at: f.enviado_at,
  error: f.error ?? null,
  items: (f.payload?.Movimientos || []).map((m) => ({
    item: String(m.ITEM ?? "").replace(/^0+/, ""),
    cantidad: Number(m.CANTIDAD) || 0,
    unidad: String(m.UNIDAD_MEDIDA ?? "").trim(),
  })),
});

/**
 * Las compensaciones de una liquidación, de la más nueva a la más vieja. Sin
 * sql/021 devuelve []: la vista previa no tiene por qué caerse por eso.
 */
async function compensacionesDeLiquidacion(liquidacionId) {
  const { data, error } = await supabase
    .from(TABLA)
    .select(
      "id, estado, referencia, bodega, envio_origen_id, enviado_at, error, renglones, total_valor, payload",
    )
    .eq("liquidacion_id", liquidacionId)
    .eq("tipo", TIPO_AJUSTE_FALTANTE)
    .order("enviado_at", { ascending: false });
  if (error) {
    if (esMigracionFaltante(error)) return [];
    fallarSiFaltaMigracion(error, "Error al leer los ajustes por faltante", MIGRACIONES);
  }
  return (data || []).map(resumenCompensacion);
}

/** La compensación que ocupa el lugar de este origen y bodega, o null. */
async function compensacionVigente(origenId, bodega) {
  const { data, error } = await supabase
    .from(TABLA)
    .select("*")
    .eq("tipo", TIPO_AJUSTE_FALTANTE)
    .eq("envio_origen_id", origenId)
    .eq("bodega", bodega)
    .in("estado", VIGENTES)
    .order("enviado_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer el ajuste por faltante", MIGRACIONES);
  return data || null;
}

/**
 * Las compensaciones por faltante de recepciones (alcance recepción: sin
 * `recepcion_id` ni `liquidacion_id`, con `recepcion_ids=[id]`), por recepción,
 * de la más nueva a la más vieja. Sin sql/021 devuelve un mapa vacío.
 *
 * @returns {Promise<Map<number, Array<{id, referencia, bodega, estado}>>>}
 */
async function compensacionesDeRecepciones(ids) {
  const porRecepcion = new Map();
  const buscadas = ids.map(Number);
  if (!buscadas.length) return porRecepcion;
  const { data, error } = await supabase
    .from(TABLA)
    .select("id, estado, referencia, bodega, recepcion_ids, enviado_at")
    .eq("tipo", TIPO_AJUSTE_FALTANTE)
    .is("recepcion_id", null)
    .is("liquidacion_id", null)
    .overlaps("recepcion_ids", buscadas)
    .order("enviado_at", { ascending: false })
    .order("id", { ascending: false });
  if (error) {
    if (esMigracionFaltante(error)) return porRecepcion;
    fallarSiFaltaMigracion(error, "Error al leer los ajustes por faltante", MIGRACIONES);
  }
  for (const f of data || []) {
    for (const id of (f.recepcion_ids || []).map(Number)) {
      if (!buscadas.includes(id)) continue;
      porRecepcion.set(id, [
        ...(porRecepcion.get(id) || []),
        { id: f.id, referencia: f.referencia, bodega: f.bodega ?? null, estado: f.estado },
      ]);
    }
  }
  return porRecepcion;
}

/** Una compensación de esta recepción y bodega que sigue `enviando`, o null. */
async function compensacionEnVueloRecepcion(recepcionId, bodega) {
  const { data, error } = await supabase
    .from(TABLA)
    .select("*")
    .eq("tipo", TIPO_AJUSTE_FALTANTE)
    .is("recepcion_id", null)
    .is("liquidacion_id", null)
    .overlaps("recepcion_ids", [Number(recepcionId)])
    .eq("bodega", bodega)
    .eq("estado", "enviando")
    .order("enviado_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer el ajuste por faltante", MIGRACIONES);
  return data || null;
}

/**
 * Manda la compensación de UNA bodega. Si SIESA la rechaza otra vez por faltante,
 * SUBE la cantidad (anterior + faltante) y reintenta, hasta MAX_REINTENTOS_AJUSTE.
 *
 * @returns {{ ok: boolean, pendiente?: boolean, registros: object[], detalle?: string }}
 */
async function compensarBodega({ documento, origen, alcance, por, inicio }) {
  const registros = [];
  let actual = documento;

  for (let intento = 1; intento <= MAX_REINTENTOS_AJUSTE; intento++) {
    const espera = esperaParaEnvio(Date.now() - inicio, {
      maxEsperaMs: Math.min(ESPERA_MAXIMA_COMPENSACION_MS, alcance.maxEsperaMs ?? Infinity),
      minimoMs: 30_000,
      presupuestoMs: alcance.presupuestoMs ?? null,
    });
    if (espera === null) {
      return {
        ok: false,
        pendiente: true,
        registros,
        detalle: `No queda tiempo seguro para compensar la bodega ${actual.bodega}.`,
      };
    }

    const fila = await registrarYEnviar({
      armado: { payload: actual.payload, resumen: actual.resumen, bloqueos: [] },
      base: {
        ...alcance.baseCompensacion,
        tipo: TIPO_AJUSTE_FALTANTE,
        consecutivo: null,
        tipo_docto: DOCUMENTO_AJUSTE_FALTANTE.tipoDocto,
        envio_origen_id: origen.id,
        bodega: actual.bodega,
      },
      por,
      vigente: () =>
        alcance.compensacionEnVuelo
          ? alcance.compensacionEnVuelo(actual.bodega)
          : compensacionVigente(origen.id, actual.bodega),
      etiqueta: alcance.etiquetaCompensacion(actual.bodega),
      documento: DOCUMENTO_AJUSTE_FALTANTE,
      timeoutMs: espera,
      // Un rechazo por faltante que se reintenta subiendo la cantidad no es una novedad.
      omitirAviso: (d) => soloFaltantes(d.respuesta) && intento < MAX_REINTENTOS_AJUSTE,
    });
    registros.push({ ...resumenCompensacion(fila), intento });

    // Otro pedido la reservó primero: no es un envío de este.
    if (fila.repetido) return { ok: false, enVuelo: true, registros, detalle: motivoVigente(fila) };
    if (fila.estado === "ok") return { ok: true, registros };

    if (fila.estado === "error" && soloFaltantes(fila.respuesta) && intento < MAX_REINTENTOS_AJUSTE) {
      const subida = subirCantidadPorFaltante({
        documento: actual,
        faltantes: parsearFaltantes(fila.respuesta),
        config: DOCUMENTO_AJUSTE_FALTANTE,
        liquidacionId: alcance.liquidacionId,
        recepcionId: alcance.recepcionId,
      });
      if (!subida.documento) {
        await avisarErrorEnvio(fila, null, alcance.etiquetaCompensacion(actual.bodega));
        return {
          ok: false,
          registros,
          detalle:
            `SIESA volvió a reportar faltante en la bodega ${actual.bodega} de un ítem que no ` +
            "está en el ajuste por faltante. Revisalo en SIESA.",
        };
      }
      actual = subida.documento;
      continue;
    }

    // Otro error, sin confirmar, o los reintentos se acabaron.
    return {
      ok: false,
      registros,
      detalle:
        fila.estado === "sin_confirmar"
          ? `El ajuste por faltante ${fila.referencia} quedó sin confirmar: SIESA pudo haberlo creado.`
          : (fila.error ?? "SIESA no recibió el ajuste por faltante."),
    };
  }
  return { ok: false, registros, detalle: "SIESA siguió reportando faltante tras subir la cantidad." };
}

/**
 * Qué documento se manda y dónde queda registrado: lo único que cambia entre el
 * ajuste de una LIQUIDACIÓN y el CEI de una RECEPCIÓN. Todo lo demás —el
 * candado, la compensación por faltante, los reintentos— es `ejecutarAjuste`.
 */
const alcanceLiquidacion = (ev, item, liquidacionId, { esperaPrimerEnvioMs } = {}) => ({
  // El documento de UNA fecha de ingreso (sql/033): su payload, sus recepciones y
  // su `fecha_docto`, que es lo que distingue su fila y su candado de las demás.
  armado: item.documento.armado,
  ...(esperaPrimerEnvioMs != null ? { esperaPrimerEnvioMs } : {}),
  base: {
    recepcion_id: null,
    liquidacion_id: Number(liquidacionId),
    recepcion_ids: item.documento.armado.recepcion_ids,
    tipo: TIPO_AJUSTE_VISCERAS,
    consecutivo: consecutivoAjusteLiquidacion(liquidacionId),
    tipo_docto: DOCUMENTO_AJUSTE_VISCERAS.tipoDocto,
    fecha_docto: fechaDocto(item.fecha),
  },
  vigente: () => ajusteDeLiquidacionFecha(liquidacionId, item.fecha),
  etiqueta:
    `ajuste vísceras liquidación #${liquidacionId}` +
    (ev.documentos.length > 1 ? ` ${item.fecha ?? "sin fecha"}` : ""),
  liquidacionId,
  recepcionId: undefined,
  baseCompensacion: { recepcion_id: null, liquidacion_id: Number(liquidacionId) },
  etiquetaCompensacion: (bodega) =>
    `ajuste por faltante liquidación #${liquidacionId} bodega ${bodega}`,
});

/**
 * El CEI de una recepción. Las compensaciones por faltante van SIN `recepcion_id`
 * (el índice de sql/010 admite un solo vigente por recepción y tipo, y una
 * recepción puede necesitar más de una compensación) y con `recepcion_ids`, que
 * es como `enviosDeRecepcion` las encuentra. Tampoco llevan `liquidacion_id`:
 * al cerrar la recepción todavía no hay liquidación, y el índice de sql/021 que
 * limita los envíos en vuelo por liquidación no tiene por qué aplicarles.
 */
const alcanceRecepcion = (
  recepcion,
  armado,
  { alCierre = false, presupuestoMs = null, maxEsperaMs = null, sinCompensar = false } = {},
) => ({
  armado,
  ...(sinCompensar ? { sinCompensar: true } : {}),
  // Al cerrar, el recibidor espera la respuesta (el front corta a los 120 s): la
  // misma espera que la inicial y un presupuesto total para todo lo que se haga
  // acá. Lo que no alcance queda sin_confirmar / pendiente para el flujo de siempre.
  //
  // Desde la preliquidación el presupuesto es el tiempo que le queda a la función
  // que acaba de mandar la entrada oficial (`presupuestoMs`), con la misma espera
  // máxima por POST.
  ...(alCierre
    ? { maxEsperaMs: TIMEOUT_INICIAL_MS, presupuestoMs: PRESUPUESTO_CIERRE_RECEPCION_MS }
    : presupuestoMs != null
      ? { maxEsperaMs: maxEsperaMs ?? TIMEOUT_INICIAL_MS, presupuestoMs }
      : {}),
  base: {
    recepcion_id: recepcion.id,
    liquidacion_id: recepcion.liquidacion_id ?? null,
    tipo: TIPO_VISCERAS_RECEPCION,
    consecutivo: consecutivoViscerasRecepcion(recepcion.id),
    tipo_docto: DOCUMENTO_AJUSTE_VISCERAS.tipoDocto,
  },
  vigente: () => envioVigente(recepcion.id, TIPO_VISCERAS_RECEPCION),
  etiqueta: `vísceras recepción #${recepcion.id}`,
  liquidacionId: undefined,
  recepcionId: recepcion.id,
  baseCompensacion: { recepcion_id: null, liquidacion_id: null, recepcion_ids: [recepcion.id] },
  // El índice de sql/025 deja UNA compensación `enviando` por recepción y bodega
  // (sin importar el origen): si choca, es la que ya está en vuelo.
  compensacionEnVuelo: (bodega) => compensacionEnVueloRecepcion(recepcion.id, bodega),
  etiquetaCompensacion: (bodega) =>
    `ajuste por faltante recepción #${recepcion.id} bodega ${bodega}`,
});

/**
 * Manda el ajuste de vísceras y, si SIESA lo rechaza solo por faltantes,
 * compensa y reenvía (hasta MAX_RONDAS_AJUSTE envíos del ajuste).
 *
 * Se detiene —sin seguir— ante cualquier otra cosa: un error que no es un
 * faltante, un `sin_confirmar`, una compensación que falla, un conector de
 * compensación sin configurar, un faltante que no baja después de compensar, o
 * falta de tiempo para el próximo POST. Lo que quedó a medias se retoma con otro
 * clic (ver el comentario de arriba).
 */
async function ejecutarAjuste({ alcance, por, inicio }) {
  const compensaciones = [];
  let fila = null;
  let faltantesPrevios = null;
  let rondas = 0;

  // El ajuste rechazado por faltante no avisa al momento: lo compensa el propio
  // flujo y lo normal es que la siguiente ronda quede ok. Si el flujo termina con
  // ese rechazo sin resolver (y no está solo pendiente o en vuelo), se avisa acá.
  const resultado = async (extra = {}) => {
    if (
      fila?.estado === "error" &&
      !fila.repetido &&
      soloFaltantes(fila.respuesta) &&
      !extra.pendiente &&
      !extra.enVuelo
    ) {
      await avisarErrorEnvio(fila, null, alcance.etiqueta);
    }
    return resultadoSinAviso(extra);
  };
  const resultadoSinAviso = (extra = {}) => ({
    completo: fila?.estado === "ok",
    repetido: Boolean(fila?.repetido) || undefined,
    envio: {
      ...resumenEnvio(fila),
      // Otro pedido la reservó primero: no es un envío de este.
      error: fila?.repetido ? motivoVigente(fila) : (fila?.error ?? null),
    },
    compensaciones,
    rondas,
    ...extra,
  });

  for (let ronda = 1; ronda <= MAX_RONDAS_AJUSTE; ronda++) {
    rondas = ronda;
    let espera;
    if (ronda === 1 && alcance.esperaPrimerEnvioMs != null) {
      // Un documento que no es el primero del pedido (varias fechas): quien llama ya
      // midió cuánto tiempo queda, así que no se vuelve a aplicar la regla de
      // "leer tardó demasiado", que miraría el pedido entero.
      espera = alcance.esperaPrimerEnvioMs;
    } else if (ronda === 1) {
      // El primer envío conserva la regla de siempre: si leer tardó demasiado, no se arranca.
      espera = esperaParaSede(Date.now() - inicio, alcance.maxEsperaMs ?? TIMEOUT_OFICIAL_MS);
      if (espera !== null && alcance.presupuestoMs != null) {
        espera = Math.min(espera, alcance.presupuestoMs - (Date.now() - inicio));
        if (espera < ESPERA_MINIMA_CIERRE_MS) espera = null;
      }
      if (espera === null) {
        // `sinTiempo`: el CEI de la preliquidación lo traduce a `sin_tiempo` (sin alerta; lo retoma el barrido).
        throw Object.assign(
          createError(503, "Leer la liquidación tardó demasiado para mandar el ajuste con margen. Volvé a intentar."),
          { sinTiempo: true },
        );
      }
    } else {
      espera = esperaParaEnvio(Date.now() - inicio, {
        maxEsperaMs: alcance.maxEsperaMs ?? TIMEOUT_OFICIAL_MS,
        minimoMs: alcance.presupuestoMs != null ? ESPERA_MINIMA_CIERRE_MS : ESPERA_MINIMA_AJUSTE_MS,
        presupuestoMs: alcance.presupuestoMs ?? null,
      });
      if (espera === null) {
        return resultado({
          pendiente: true,
          detalle:
            "Las compensaciones por faltante ya entraron, pero no queda tiempo seguro para " +
            "reenviar el ajuste de vísceras. Pendiente: volvé a enviar.",
        });
      }
    }

    fila = await registrarYEnviar({
      armado: alcance.armado,
      base: alcance.base,
      por,
      vigente: alcance.vigente,
      etiqueta: `${alcance.etiqueta}${ronda > 1 ? ` (ronda ${ronda})` : ""}`,
      documento: DOCUMENTO_AJUSTE_VISCERAS,
      timeoutMs: espera,
      omitirAviso: (d) => soloFaltantes(d.respuesta),
    });

    // ok, sin confirmar, reservado por otro: no hay nada que compensar.
    if (fila.estado !== "error" || fila.repetido) return resultado();
    // Un error que no es solo faltante: compensar no lo arregla.
    if (!soloFaltantes(fila.respuesta)) return resultado();

    const faltantes = parsearFaltantes(fila.respuesta);

    // Camino automático (CEI de la preliquidación): no se generan documentos de compensación sin que una persona
    // lo decida. El rechazo queda en la fila (con su correo) y la compensación sale desde el reintento manual.
    if (alcance.sinCompensar) {
      return resultado({
        detalle:
          "SIESA rechazó el CEI por inventario insuficiente. El envío automático no compensa faltantes: " +
          "reintentalo a mano desde el panel de SIESA Talleres para que se compense.",
      });
    }

    // El conector propio de carnes todavía no está: se dice qué falta.
    const sinConector = bloqueoAjusteFaltante();
    if (sinConector) return resultado({ detalle: sinConector });

    // Si compensar no bajó el faltante, el ajuste no está sumando inventario (por
    // ejemplo, si SIESA lo tomara como una salida): seguir solo lo empeoraría.
    const sinBajar = faltantesQueNoBajaron(faltantesPrevios, faltantes);
    if (sinBajar.length) {
      return resultado({
        detalle:
          "El ajuste por faltante no está sumando inventario: " +
          sinBajar
            .map((f) => `ítem ${f.item} bodega ${f.bodega} seguía con ${f.antes} y ahora ${f.ahora}`)
            .join("; ") +
          ". No se sigue compensando. Revisá en SIESA el movimiento del ajuste (naturaleza).",
      });
    }
    faltantesPrevios = faltantes;

    if (ronda === MAX_RONDAS_AJUSTE) {
      return resultado({
        detalle: `SIESA sigue reportando faltantes después de ${MAX_RONDAS_AJUSTE} envíos del ajuste.`,
      });
    }

    const { documentos, bloqueos } = armarAjusteFaltante({
      faltantes,
      movimientosCei: alcance.armado.payload.Movimientos,
      config: DOCUMENTO_AJUSTE_FALTANTE,
      fecha: alcance.armado.payload.Documentos[0]?.FECHA_DOCTO,
      liquidacionId: alcance.liquidacionId,
      recepcionId: alcance.recepcionId,
    });
    if (bloqueos.length) return resultado({ detalle: bloqueos.join(" ") });

    for (const documento of documentos) {
      const r = await compensarBodega({ documento, origen: fila, alcance, por, inicio });
      compensaciones.push(...r.registros);
      if (!r.ok) {
        return resultado({
          enVuelo: r.enVuelo || undefined,
          pendiente: r.pendiente || undefined,
          detalle: r.pendiente ? `${r.detalle} Pendiente: volvé a enviar.` : r.detalle,
        });
      }
    }
    // Todas las bodegas compensadas: se reenvía el ajuste de vísceras.
  }
  return resultado();
}

/**
 * Manda el ajuste de vísceras de la liquidación: UN documento por fecha de
 * ingreso (sql/033), cada uno con todas las sedes de ese día. Con las vísceras de
 * un solo día es UN documento, como antes. Se validan todos antes de mandar el
 * primero; se mandan de a uno, de la fecha más antigua a la más nueva, y se frena
 * en el primero que no queda ok. Un reintento manda solo los que faltan.
 *
 * Si ya está ok no manda nada (un segundo clic). Con un envío en curso o sin
 * confirmar, o con cualquier bloqueo, responde 409: el documento se contabiliza
 * al entrar y no hay forma de mandarlo a medias.
 *
 * Si SIESA lo rechaza por inventario insuficiente, compensa y reenvía (ver
 * `ejecutarAjuste`). Como la oficial, no lanza por SIESA: devuelve el resultado
 * en `envio`, y lo que se compensó en `compensaciones`.
 *
 * @returns {{ completo: boolean, repetido?: boolean, envio: object,
 *   compensaciones?: object[], rondas?: number, pendiente?: boolean, detalle?: string }}
 */
export async function enviarAjusteVisceras(liquidacionId, por) {
  // El reloj arranca ANTES de leer: cargar las recepciones también gasta función.
  const inicio = Date.now();
  const ev = await evaluarAjuste(liquidacionId);
  // En modo por recepción el consolidado no sale NUNCA: esas vísceras ya están (o
  // van a estar) en SIESA en un CEI por recepción, y este las entraría de nuevo.
  if ((await viscerasPorRecepcion(ev.ids)).size > 0) {
    throw createError(
      409,
      "Las vísceras de esta liquidación salen por recepción: usá «Reenviar» sobre las recepciones " +
        "pendientes o modificadas. El ajuste consolidado entraría esas vísceras dos veces.",
    );
  }
  const previa = construirPrevia(ev);

  if (previa.enviado) {
    return { completo: true, repetido: true, envio: resumenEnvio(ev.vigentes[0]) };
  }
  if (previa.enCurso) {
    throw createError(409, motivoVigente(ev.vigentes.find((f) => f.estado !== "ok")));
  }
  if (previa.vacio) {
    throw createError(409, "Ninguna sede tiene vísceras con código y cantidad para ajustar.");
  }
  if (previa.bloqueos.length) throw createError(409, previa.bloqueos.join(" "));

  // Un documento por fecha de ingreso (sql/033), de la más antigua a la más nueva y
  // de a uno. Solo los que no tienen envío vigente: un reintento no repite los que
  // ya entraron. Se frena en el primero que no queda ok (error, sin confirmar,
  // faltante sin compensar, falta de tiempo): el candado de "un envío en curso por
  // liquidación" de sql/021 no deja seguir de todos modos.
  const resultados = [];
  const mandados = [];
  for (const item of ev.plan.pendientes) {
    let esperaPrimerEnvioMs;
    if (resultados.length > 0) {
      esperaPrimerEnvioMs = esperaParaEnvio(Date.now() - inicio, {
        maxEsperaMs: TIMEOUT_OFICIAL_MS,
        minimoMs: ESPERA_MINIMA_AJUSTE_MS,
      });
      if (esperaPrimerEnvioMs === null) break;
    }
    const r = await ejecutarAjuste({
      alcance: alcanceLiquidacion(ev, item, liquidacionId, { esperaPrimerEnvioMs }),
      por,
      inicio,
    });
    resultados.push(r);
    mandados.push(item);
    if (!r.completo) break;
  }

  // Con una sola fecha la respuesta es la de siempre, tal cual.
  if (ev.documentos.length === 1) return resultados[0];

  const sinMandar = ev.plan.pendientes.length - resultados.length;
  const fallido = resultados.find((r) => !r.completo);
  const base = fallido ?? resultados[0];
  const completo = !fallido && sinMandar === 0;
  return {
    completo,
    repetido: resultados.every((r) => r.repetido) || undefined,
    envio: base.envio,
    compensaciones: resultados.flatMap((r) => r.compensaciones || []),
    rondas: Math.max(...resultados.map((r) => r.rondas || 0)),
    ...(fallido?.enVuelo ? { enVuelo: true } : {}),
    // Quedaron fechas sin mandar (por un fallo antes o por falta de tiempo): otro
    // clic manda solo las que faltan.
    ...(!completo && (fallido?.pendiente || (!fallido && sinMandar > 0)) ? { pendiente: true } : {}),
    ...(fallido?.detalle
      ? { detalle: fallido.detalle }
      : sinMandar > 0 && !fallido
        ? { detalle: "No quedó tiempo seguro para mandar las demás fechas. Volvé a enviar." }
        : {}),
    documentos: resultados.map((r, n) => ({
      fecha: fechaDocto(mandados[n].fecha),
      referencia: mandados[n].documento.armado.resumen.referencia,
      completo: r.completo,
      envio: r.envio,
    })),
  };
}

/**
 * Un ajuste de vísceras se anuló en SIESA: se refleja acá y se libera el lugar
 * para mandarlo de nuevo. No toca SIESA: la anulación allá la hace una persona.
 *
 * Con `recepcionId`, el ajuste POR SEDE del esquema anterior de esa recepción
 * (cada una era un documento distinto: liberar todas haría que el reenvío
 * duplicara las que siguen vivas). Sin `recepcionId`, el consolidado de la
 * liquidación.
 *
 * Solo se anula un `ok`, un `sin_confirmar` o un `enviando` ya abandonado; uno
 * en vuelo de verdad todavía puede terminar ok.
 *
 * @param {number|string} liquidacionId
 * @param {{ recepcionId?: number|string, por?: string, motivo?: string }} p
 */
export async function anularAjusteVisceras(liquidacionId, { recepcionId, por, motivo } = {}) {
  if (recepcionId) {
    const ids = await idsDeLiquidacion(liquidacionId);
    if (!ids.includes(Number(recepcionId))) {
      throw createError(404, "Esa recepción no está en esta liquidación.");
    }
  } else {
    const { data: liq, error } = await supabase
      .from("carnes_liquidaciones")
      .select("id")
      .eq("id", liquidacionId)
      .maybeSingle();
    if (error) fallarSiFaltaMigracion(error, "Error al leer la liquidación", MIGRACIONES);
    if (!liq) throw createError(404, "Liquidación no encontrada.");
  }

  const marca = {
    estado: "anulado",
    anulado_por: por || null,
    anulado_at: new Date().toISOString(),
    motivo_anulacion: String(motivo ?? "").trim() || null,
  };
  const limite = new Date(Date.now() - ENVIANDO_ABANDONADO_MS).toISOString();
  const base = () => {
    const q = supabase.from(TABLA).update(marca).eq("tipo", TIPO_AJUSTE_VISCERAS);
    return recepcionId
      ? q.eq("recepcion_id", recepcionId)
      : q.eq("liquidacion_id", liquidacionId).is("recepcion_id", null);
  };

  const [cerrados, abandonados] = await Promise.all([
    base().in("estado", ["ok", "sin_confirmar"]).select("id, referencia"),
    // La condición va en la misma consulta que lo cambia: un envío reservado
    // entre un chequeo y el update no se anula estando vivo.
    base().eq("estado", "enviando").lt("enviado_at", limite).select("id, referencia"),
  ]);
  const e = cerrados.error || abandonados.error;
  if (e) fallarSiFaltaMigracion(e, "No se pudo anular el ajuste de vísceras", MIGRACIONES);

  const anulados = [...(cerrados.data || []), ...(abandonados.data || [])];
  if (!anulados.length) {
    throw createError(
      409,
      recepcionId
        ? "Esa sede no tiene un ajuste de vísceras para anular (o está en curso)."
        : "La liquidación no tiene un ajuste de vísceras para anular (o está en curso).",
    );
  }

  console.log(
    `↩️  Ajuste de vísceras ${
      recepcionId ? `recepción #${recepcionId}` : `liquidación #${liquidacionId}`
    }: ${anulados.map((a) => a.referencia).join(", ")} anulado por ${por || "—"}.`,
  );
  return { anulados: anulados.map((a) => ({ id: a.id, referencia: a.referencia })) };
}

/**
 * El admin confirma que el CEI de vísceras de UNA recepción (tipo `visceras_recepcion`, el que sale al
 * cerrarla) ya se anuló a mano en SIESA: el envío vigente pasa a `anulado`. Así la recepción se puede
 * liberar de su lote ya enviado (sql/046 rechaza `visceras_vigentes`) y las vísceras se pueden volver a
 * mandar con el reintento. No toca SIESA. Un envío `enviando` reciente se respeta (sigue en vuelo).
 *
 * @param {number|string} recepcionId
 * @param {{por?: string|null, motivo?: string|null}} [p]
 * @returns {Promise<{anulados: Array<{id: number, referencia: string}>}>}
 */
export async function anularViscerasRecepcion(recepcionId, { por = null, motivo = null } = {}) {
  const marca = {
    estado: "anulado",
    anulado_por: por || null,
    anulado_at: new Date().toISOString(),
    motivo_anulacion: String(motivo ?? "").trim() || null,
  };
  const limite = new Date(Date.now() - ENVIANDO_ABANDONADO_MS).toISOString();
  const base = () =>
    supabase.from(TABLA).update(marca).eq("tipo", TIPO_VISCERAS_RECEPCION).eq("recepcion_id", recepcionId);

  const [cerrados, abandonados] = await Promise.all([
    base().in("estado", ["ok", "duplicado", "sin_confirmar"]).select("id, referencia"),
    base().eq("estado", "enviando").lt("enviado_at", limite).select("id, referencia"),
  ]);
  const e = cerrados.error || abandonados.error;
  if (e) fallarSiFaltaMigracion(e, "No se pudo anular el envío de vísceras", MIGRACIONES);

  const anulados = [...(cerrados.data || []), ...(abandonados.data || [])];
  if (!anulados.length) {
    throw createError(409, "Esa recepción no tiene un envío de vísceras para anular (o está en curso).");
  }
  console.log(
    `↩️  Vísceras recepción #${recepcionId}: ${anulados.map((a) => a.referencia).join(", ")} anulado por ${por || "—"}.`,
  );
  return { anulados: anulados.map((a) => ({ id: a.id, referencia: a.referencia })) };
}

/** ¿La recepción (un taller) tiene vísceras anticipadas asociadas (sql/051)? */
async function tieneViscerasAnticipadas(recepcionId) {
  const { data, error } = await supabase
    .from("carnes_recepciones")
    .select("id")
    .eq("taller_recepcion_id", recepcionId)
    .limit(1);
  if (error) throw new Error(`Error al leer las vísceras anticipadas: ${error.message}`);
  return (data || []).length > 0;
}

/** Estado del CEI de vísceras de una recepción: `ok` si hay uno vigente confirmado en SIESA. */
export async function estadoCeiVisceras(recepcionId) {
  const previa = await envioVigente(recepcionId, TIPO_VISCERAS_RECEPCION);
  return previa?.estado ?? null;
}

// ─── Vísceras POR RECEPCIÓN (tipo visceras_recepcion, sql/025) ──────────────
//
// Con CARNES_SIESA_VISCERAS_AL_CIERRE las vísceras de res salen al cerrar la
// recepción: UN CEI por recepción, igual que las líneas de carne salen en la
// inicial. Después, en la liquidación, el admin pudo haber corregido algo:
//
//   · sin cambios  → no hay nada que subir; la pantalla lo dice.
//   · modificada   → el CEI viejo está contabilizado en SIESA y es una ENTRADA de
//                    inventario: mandar el nuevo encima duplica el stock. Una
//                    PERSONA borra el viejo a mano en SIESA, confirma que lo hizo
//                    (`eliminado_en_siesa`), el envío viejo pasa a `anulado` y se
//                    manda el vigente completo.
//   · pendiente    → nunca salió, falló o se anuló: se manda sin más.
//
// ─── ¿Por qué acá NO se exige la entrada oficial? ───────────────────────────
//
// El ajuste consolidado exige `coberturaOficial` por dos razones: (1) no entrar
// vísceras de una carne que nunca entró a SIESA, y (2) las CEA anteriores al
// 29/09/2026 llevaban las vísceras DENTRO (`viscerasEnCea`), y el ajuste las
// duplicaba. Al cerrar la recepción, la inicial se arma con `vaASiesa`, que ya no
// lleva vísceras (2 no puede pasar con documentos nuevos), y (1) deja de ser una
// regla: el negocio decidió que las vísceras entran al cerrar, antes de que haya
// oficial. Por eso este camino no mira la cobertura.
//
// ─── Liquidaciones mezcladas ────────────────────────────────────────────────
//
// En cuanto UNA recepción de la liquidación tiene un envío `visceras_recepcion`,
// la liquidación pasa a modo por recepción y el ajuste consolidado NO sale nunca
// más (`enviarAjusteVisceras` responde 409): las recepciones que no tienen
// su CEI quedan `pendiente` y se mandan de a una. Una liquidación sin ningún
// envío `visceras_recepcion` sigue exactamente por el flujo consolidado de antes.

/** Los envíos `visceras_recepcion` de estas recepciones, por recepción (nuevo → viejo). */
async function viscerasPorRecepcion(ids) {
  const porRecepcion = new Map();
  if (!ids.length) return porRecepcion;
  const { data, error } = await supabase
    .from(TABLA)
    .select("*")
    .in("recepcion_id", ids)
    .eq("tipo", TIPO_VISCERAS_RECEPCION)
    .order("enviado_at", { ascending: false })
    .order("id", { ascending: false });
  if (error) fallarSiFaltaMigracion(error, "Error al leer los envíos de vísceras", MIGRACIONES);
  for (const f of data || []) {
    porRecepcion.set(f.recepcion_id, [...(porRecepcion.get(f.recepcion_id) || []), f]);
  }
  return porRecepcion;
}

const mensajeCompensacionEnCurso = (c) =>
  `Hay un ajuste por faltante en curso (${c.referencia}, bodega ${c.bodega ?? "—"}). ` +
  "Esperá a que termine o resolvelo desde Envíos a SIESA antes de reenviar.";

/** Lo que el front necesita del resultado de un CEI de recepción. */
function resultadoVisceras(fila, extra = {}) {
  return {
    estado: fila?.estado ?? "error",
    referencia: fila?.referencia ?? null,
    error: fila?.repetido ? motivoVigente(fila) : (fila?.error ?? null),
    ...extra,
  };
}

/**
 * Manda el CEI de una recepción con las vísceras que tiene AHORA (con la
 * compensación por faltante si SIESA lo rechaza por inventario). Nunca lanza por
 * SIESA: devuelve el resultado.
 *
 * @returns {{completo: boolean, resultado: object, compensaciones: object[]}}
 */
async function mandarViscerasRecepcion({
  recepcion,
  armado,
  por,
  inicio,
  alCierre = false,
  presupuestoMs = null,
  maxEsperaMs = null,
  sinCompensar = false,
}) {
  const r = await ejecutarAjuste({
    alcance: alcanceRecepcion(recepcion, armado, { alCierre, presupuestoMs, maxEsperaMs, sinCompensar }),
    por,
    inicio,
  });
  return {
    completo: r.completo,
    repetido: r.repetido,
    resultado: resultadoVisceras(r.envio, { detalle: r.detalle ?? null, pendiente: r.pendiente }),
    compensaciones: r.compensaciones,
    enVuelo: r.enVuelo,
  };
}

/** El CEI de la recepción con los datos de AHORA (solo vísceras). */
const armarViscerasDe = (recepcion) =>
  armarViscerasRecepcion({
    recepcion,
    items: recepcion.items,
    config: DOCUMENTO_AJUSTE_VISCERAS,
  });

/** El resultado de `mandarViscerasRecepcion` en la forma que devuelven los envíos de vísceras. */
const respuestaViscerasMandadas = (base, r) => ({
  ...base,
  ...r.resultado,
  // Un rechazo por faltante cuenta el motivo en `detalle`: no se pierde.
  error: r.resultado.error ?? r.resultado.detalle ?? null,
  repetido: r.repetido,
});

/**
 * Se llama al CERRAR la recepción de res, y SOLO para las que la preliquidación no
 * lleva (las vinculadas mandan su CEI cuando su entrada oficial queda ok:
 * `enviarViscerasPreliquidacion`). Nunca lanza: si algo falla la recepción ya está
 * cerrada, y lo que falle se reintenta desde el panel (`reintentarViscerasRecepcion`)
 * o desde la liquidación.
 *
 * Sin vísceras con código y cantidad no se registra nada. Con la bandera
 * apagada ni siquiera lee la base: el cierre queda como siempre.
 *
 * `inicio` es cuándo empezó el pedido de cierre: el presupuesto de 90 s se cuenta
 * desde ahí. Por defecto, ahora (el cierre las manda en paralelo con la inicial).
 */
export async function enviarViscerasRecepcion(recepcionId, por, { inicio = Date.now(), soloVisceras = false } = {}) {
  const base = { tipo: TIPO_VISCERAS_RECEPCION, recepcion_id: recepcionId };
  // Una recepción de solo vísceras (sql/049) no tiene otra salida a SIESA: no depende de la bandera.
  if (!siesaActivo() || (!viscerasAlCierre() && !soloVisceras)) return { ...base, estado: "apagado" };
  try {
    const recepcion = await cargarRecepcion(recepcionId);
    if (recepcion.especie !== "res") return { ...base, estado: "no_aplica" };

    const previa = await envioVigente(recepcionId, TIPO_VISCERAS_RECEPCION);
    if (previa) return { ...base, ...resultadoVisceras(previa), repetido: true };

    const armado = armarViscerasDe(recepcion);
    if (armado.vacio) return { ...base, estado: "sin_visceras" };

    const r = await mandarViscerasRecepcion({
      recepcion,
      armado,
      por,
      inicio,
      alCierre: true,
    });
    return respuestaViscerasMandadas(base, r);
  } catch (e) {
    // `ejecutarAjuste` se quedó sin tiempo antes del primer POST (el pedido ya gastó su presupuesto): no es un
    // fallo del CEI, y el 503 "Leer la liquidación tardó demasiado" no le dice nada a quien cierra la recepción.
    if (e?.sinTiempo) return { ...base, estado: "sin_tiempo" };
    console.error(`🔴 SIESA vísceras recepción #${recepcionId}: ${e.message}`);
    return { ...base, estado: "error", error: e.message };
  }
}

// ─── Vísceras que acompañan a la entrada oficial de la preliquidación ───────
//
// Las recepciones de res de una preliquidación mandan su CEI (el mismo documento
// `visceras_recepcion`, uno por recepción) en cuanto la entrada OFICIAL de su sede
// queda ok, sea cual sea el camino que la dejó ok: el corte de las 21:30, el envío
// inmediato, el admin, un reintento del cron, otro día o la confirmación de un
// `sin_confirmar`. NO depende de CARNES_SIESA_VISCERAS_AL_CIERRE (esa bandera es del
// esquema de antes, que manda al cerrar la recepción) sino solo de SIESA activo.
//
// ─── Por qué hay un tiempo mínimo ───────────────────────────────────────────
//
// Cada POST a SIESA necesita al menos ESPERA_MINIMA_CIERRE_MS de espera. Mandar el
// CEI con menos tiempo que ese arriesga un POST cortado por el límite de la función:
// queda `sin_confirmar`, y un `sin_confirmar` bloquea el reintento hasta que una
// persona lo resuelva. Si no alcanza el tiempo, NO se arranca y no se deja fila: la
// recepción queda con la oficial ok y sin CEI, que es justo lo que el barrido horario
// de la preliquidación busca y reintenta.
//
// ─── Duplicados ─────────────────────────────────────────────────────────────
//
// El índice único de sql/010 (recepcion_id, tipo) sobre enviando/ok/sin_confirmar es el
// candado: aunque dos corridas (cron + inmediato) lleguen a la vez, solo una reserva y
// la otra recibe `repetido` sin mandar nada. La lectura previa (`envioVigente`) solo
// ahorra trabajo.

// El tope vive en shared/viscerasPreliquidacion.js: el barrido lo usa para descartar las agotadas sin leer el envío.
export { MAX_INTENTOS_VISCERAS_AUTOMATICOS };

/** El ajuste de vísceras del esquema anterior (por sede o consolidado) que ya lleva esta recepción, o null. */
async function ajusteViscerasVigenteDe(recepcionId) {
  const id = Number(recepcionId);
  const [porSede, consolidado] = await Promise.all([
    supabase
      .from(TABLA)
      .select("id, estado, referencia")
      .eq("recepcion_id", id)
      .eq("tipo", TIPO_AJUSTE_VISCERAS)
      .in("estado", VIGENTES)
      .limit(1)
      .maybeSingle(),
    supabase
      .from(TABLA)
      .select("id, estado, referencia")
      .eq("tipo", TIPO_AJUSTE_VISCERAS)
      .in("estado", VIGENTES)
      .overlaps("recepcion_ids", [id])
      .limit(1)
      .maybeSingle(),
  ]);
  for (const r of [porSede, consolidado]) {
    if (r.error) fallarSiFaltaMigracion(r.error, "Error al leer los envíos", MIGRACIONES);
  }
  return porSede.data || consolidado.data || null;
}

/**
 * Cuántos INTENTOS del CEI de esta recepción terminaron en error (no cuántas filas).
 *
 * Un intento puede dejar varias filas `error`: `ejecutarAjuste` escribe una por ronda (hasta
 * MAX_RONDAS_AJUSTE) y entre una y otra manda una compensación por faltante. Esa compensación lleva el id de la
 * fila que la originó (`envio_origen_id`): una fila `error` con una compensación `ok` NO cerró el intento (el
 * flujo siguió y reenvió el CEI en otra fila), así que no se cuenta. Cada intento aporta entonces exactamente una
 * fila: la última, la que no tuvo una compensación exitosa detrás. Sin sql/021 no hay compensaciones y cada fila
 * es un intento.
 */
async function intentosFallidosViscerasDe(recepcionId) {
  const { data, error } = await supabase
    .from(TABLA)
    .select("id")
    .eq("recepcion_id", recepcionId)
    .eq("tipo", TIPO_VISCERAS_RECEPCION)
    .eq("estado", "error");
  if (error) fallarSiFaltaMigracion(error, "Error al leer los envíos", MIGRACIONES);
  const filas = data || [];
  if (!filas.length) return 0;

  const { data: compensadas, error: errorCompensadas } = await supabase
    .from(TABLA)
    .select("envio_origen_id")
    .eq("tipo", TIPO_AJUSTE_FALTANTE)
    .eq("estado", "ok")
    .in(
      "envio_origen_id",
      filas.map((f) => f.id),
    );
  if (errorCompensadas) {
    if (esMigracionFaltante(errorCompensadas)) return filas.length;
    fallarSiFaltaMigracion(errorCompensadas, "Error al leer los envíos", MIGRACIONES);
  }
  const continuadas = new Set((compensadas || []).map((c) => Number(c.envio_origen_id)));
  return filas.filter((f) => !continuadas.has(Number(f.id))).length;
}

/**
 * ¿Esta oficial ya puede acompañarse de su CEI? `null` si sí; si no, el estado a devolver:
 *   sin_activacion        CARNES_VISCERAS_PRELIQ_DESDE no está definida o es inválida (falla seguro: nada sale)
 *   anterior_a_activacion la oficial quedó ok antes del piso: es historia, no se reenvía ni la reintenta el barrido
 *
 * El instante en que la oficial quedó ok es `resuelto_at` (una confirmación a mano) o, si no, `enviado_at`.
 */
function motivoSinActivacionVisceras(oficial) {
  const { desde } = viscerasPreliquidacionDesde();
  if (!desde) return "sin_activacion";
  if (!oficial) return null;
  const okAt = new Date(oficial.resuelto_at ?? oficial.enviado_at).getTime();
  return Number.isFinite(okAt) && okAt >= desde.getTime() ? null : "anterior_a_activacion";
}

/**
 * Manda el CEI de vísceras de UNA recepción de res de la preliquidación, DESPUÉS de que
 * su entrada oficial quedó ok. Nunca lanza: devuelve el resultado.
 *
 * Estados de la respuesta (además de los de un envío: ok, error, enviando, sin_confirmar):
 *   apagado      CARNES_SIESA_ACTIVO no es true: no se lee ni se manda nada
 *   no_aplica    no es de res (el cerdo no lleva vísceras)
 *   sin_activacion        CARNES_VISCERAS_PRELIQ_DESDE no definida o inválida: no sale nada (falla seguro)
 *   anterior_a_activacion la oficial quedó ok antes de CARNES_VISCERAS_PRELIQ_DESDE: historia, no se manda
 *   sin_oficial  la entrada oficial de la recepción no está ok: el CEI nunca va antes
 *   bloqueado    ya hay un ajuste de vísceras del esquema anterior, o la oficial (anterior al 29/09/2026) ya
 *                lleva las vísceras: mandarlo duplicaría el inventario
 *   agotado      el CEI ya falló MAX_INTENTOS_VISCERAS_AUTOMATICOS INTENTOS (no filas): lo retoma una persona
 *   sin_visceras la recepción no tiene vísceras con código y cantidad
 *   sin_tiempo   no alcanza el tiempo seguro para un POST (o ejecutarAjuste no lo tuvo): lo retoma el barrido
 *   compensacion_en_curso una compensación por faltante de esta recepción sigue `enviando`: reenviar encima la
 *                pisaría; se reintenta después
 * Un CEI ya vigente (ok, enviando o sin_confirmar) responde con su estado y `repetido: true`.
 *
 * Es el único camino de envío automático del CEI (inline, resolver, barrido), así que aquí viven el piso de
 * activación y la regla de NO compensar faltantes por su cuenta: un faltante deja la fila `error` y el correo,
 * y la compensación solo sale desde el reintento manual (`reintentarViscerasRecepcion`).
 *
 * @param {number|string} recepcionId
 * @param {object} [opciones]
 * @param {string} [opciones.por]
 * @param {() => (number|null)} [opciones.restante] ms que le quedan a la función para un envío
 *   (null = ya no alcanza). Se mide DESPUÉS de las lecturas, justo antes de mandar.
 * @param {boolean} [opciones.automatico=true] aplica el tope de intentos automáticos
 */
export async function enviarViscerasPreliquidacion(
  recepcionId,
  { por, restante, automatico = true } = {},
) {
  const base = { tipo: TIPO_VISCERAS_RECEPCION, recepcion_id: recepcionId };
  if (!siesaActivo()) return { ...base, estado: "apagado" };
  // Sin piso de activación definido no sale nada, ni se toca la base.
  if (motivoSinActivacionVisceras(null)) return { ...base, estado: "sin_activacion" };
  try {
    const recepcion = await cargarRecepcion(recepcionId);
    if (recepcion.especie !== "res") return { ...base, estado: "no_aplica" };

    // El CEI es una entrada de inventario que sigue a la CEA: sin la oficial ok, nada.
    const oficial = await envioVigente(recepcionId, TIPO_ENVIO.OFICIAL);
    if (oficial?.estado !== "ok") return { ...base, estado: "sin_oficial" };
    const sinActivar = motivoSinActivacionVisceras(oficial);
    if (sinActivar) return { ...base, estado: sinActivar };

    const previa = await envioVigente(recepcionId, TIPO_VISCERAS_RECEPCION);
    if (previa) return { ...base, ...resultadoVisceras(previa), repetido: true };

    const ajuste = await ajusteViscerasVigenteDe(recepcionId);
    if (ajuste) {
      return {
        ...base,
        estado: "bloqueado",
        error:
          `Sus vísceras ya están en SIESA en el ajuste ${ajuste.referencia}: ` +
          "anulalo (y registrá la anulación) antes de mandar el documento de la recepción.",
      };
    }

    if (automatico && (await intentosFallidosViscerasDe(recepcionId)) >= MAX_INTENTOS_VISCERAS_AUTOMATICOS) {
      return { ...base, estado: "agotado" };
    }

    // Taller con vísceras anticipadas asociadas (sql/051): sus vísceras ya entraron con aquella recepción.
    if (await tieneViscerasAnticipadas(recepcionId)) return { ...base, estado: "sin_visceras" };

    const armado = armarViscerasDe(recepcion);
    if (armado.vacio) return { ...base, estado: "sin_visceras" };

    // Las CEA anteriores al 29/09/2026 llevaban las vísceras como un renglón más: el CEI las entraría dos veces.
    const yaEstan = viscerasEnCea({
      payload: oficial.payload,
      items: recepcion.items,
      bodega: recepcion.sede?.bodega_siesa,
    });
    if (yaEstan.length) {
      return {
        ...base,
        estado: "bloqueado",
        error:
          `La entrada oficial que ya está en SIESA trae estas vísceras: ${yaEstan.join(", ")}. ` +
          "Mandar el CEI las entraría dos veces. Anulá esa entrada oficial y volvela a enviar (ya sin vísceras).",
      };
    }

    // Mismo candado que el reintento manual: una compensación en vuelo de esta recepción no se pisa. No es un
    // fallo (sin alerta ni fila): se reintenta en la siguiente pasada del barrido.
    const enCurso = ((await compensacionesDeRecepciones([recepcionId])).get(Number(recepcionId)) || []).find(
      (c) => c.estado === "enviando",
    );
    if (enCurso) return { ...base, estado: "compensacion_en_curso", error: mensajeCompensacionEnCurso(enCurso) };

    const ms = restante ? restante() : PRESUPUESTO_CIERRE_RECEPCION_MS;
    if (ms == null || ms < MINIMO_CEI_PRELIQUIDACION_MS) {
      return { ...base, estado: "sin_tiempo" };
    }

    const r = await mandarViscerasRecepcion({
      recepcion,
      armado,
      por,
      inicio: Date.now(),
      presupuestoMs: ms,
      maxEsperaMs: Math.min(TIMEOUT_INICIAL_MS, ms),
      // Camino automático: sin documentos de compensación por faltante (ver arriba).
      sinCompensar: true,
    });
    return respuestaViscerasMandadas(base, r);
  } catch (e) {
    // `ejecutarAjuste` se quedó sin tiempo antes del primer POST: no es un fallo, lo retoma el barrido.
    if (e?.sinTiempo) return { ...base, estado: "sin_tiempo" };
    console.error(`🔴 SIESA vísceras (preliquidación) recepción #${recepcionId}: ${e.message}`);
    return { ...base, estado: "error", error: e.message };
  }
}

/** La sede de preliquidación de esta recepción (id y estado), o null si no está vinculada. */
async function sedePreliquidacionDeRecepcion(recepcionId) {
  const { data, error } = await supabase
    .from("carnes_preliquidacion_sedes")
    .select("id, estado")
    .eq("recepcion_id", recepcionId)
    .maybeSingle();
  if (error) throw createError(500, `Error al leer la sede de la preliquidación: ${error.message}`);
  return data || null;
}

/**
 * Reintento manual del CEI de una recepción, desde el panel. Sí lanza si no se puede.
 *
 * Una recepción de la preliquidación se puede reintentar sin CARNES_SIESA_VISCERAS_AL_CIERRE,
 * pero solo cuando su sede ya está `enviada` (el CEI sigue a la entrada oficial). Las demás
 * siguen exigiendo la bandera, como siempre.
 */
export async function reintentarViscerasRecepcion(recepcionId, por) {
  if (!siesaActivo()) {
    throw createError(409, "El envío a SIESA está apagado (CARNES_SIESA_ACTIVO no es true).");
  }
  const sede = await sedePreliquidacionDeRecepcion(recepcionId);
  let oficialDeLaSede = null;
  if (sede) {
    if (sede.estado !== "enviada") {
      throw createError(
        409,
        "La sede de la preliquidación todavía no tiene su entrada oficial en SIESA: " +
          "las vísceras salen después de ella.",
      );
    }
    const oficial = await envioVigente(recepcionId, TIPO_ENVIO.OFICIAL);
    if (oficial?.estado !== "ok") {
      throw createError(409, "La entrada oficial de la recepción no está ok en SIESA: las vísceras salen después de ella.");
    }
    oficialDeLaSede = oficial;
    // Mismo piso que el envío automático: la historia anterior a la activación no se reenvía.
    const sinActivar = motivoSinActivacionVisceras(oficial);
    if (sinActivar === "sin_activacion") {
      throw createError(
        409,
        "CARNES_VISCERAS_PRELIQ_DESDE no está definida o es inválida: las vísceras de las recepciones de la " +
          "preliquidación no se mandan hasta fijar la fecha de activación.",
      );
    }
    if (sinActivar) {
      throw createError(
        409,
        "La entrada oficial de la recepción quedó ok antes de CARNES_VISCERAS_PRELIQ_DESDE: sus vísceras " +
          "no se mandan por la preliquidación (son anteriores a la activación).",
      );
    }
    // Mismo candado que el envío automático: un ajuste de vísceras del esquema anterior ya las lleva en SIESA.
    const ajuste = await ajusteViscerasVigenteDe(recepcionId);
    if (ajuste) {
      throw createError(
        409,
        `Sus vísceras ya están en SIESA en el ajuste ${ajuste.referencia}: ` +
          "anulalo (y registrá la anulación) antes de mandar el documento de la recepción.",
      );
    }
  }
  const recepcion = await cargarRecepcion(recepcionId);
  // Solo vísceras (sql/049): su CEI es la única salida de esas vísceras, con o sin la bandera.
  if (!sede && !recepcion.solo_visceras && !viscerasAlCierre()) {
    throw createError(
      409,
      "El envío de vísceras al cierre está apagado (CARNES_SIESA_VISCERAS_AL_CIERRE no es true).",
    );
  }
  if (recepcion.especie !== "res") {
    throw createError(409, "Solo las recepciones de res llevan vísceras para SIESA.");
  }
  if ([ESTADOS.BORRADOR, ESTADOS.RECHAZADO].includes(recepcion.estado)) {
    throw createError(409, `La recepción está en ${recepcion.estado}: todavía no se cerró.`);
  }
  const previa = await envioVigente(recepcionId, TIPO_VISCERAS_RECEPCION);
  if (previa) throw createError(409, motivoVigente(previa));
  const compensaciones = (await compensacionesDeRecepciones([recepcionId])).get(Number(recepcionId));
  const enCurso = (compensaciones || []).find((c) => c.estado === "enviando");
  if (enCurso) throw createError(409, mensajeCompensacionEnCurso(enCurso));

  const armado = armarViscerasDe(recepcion);
  if (armado.vacio) {
    throw createError(409, "La recepción no tiene vísceras con código y cantidad para mandar.");
  }
  // Mismo candado que el envío automático: las CEA anteriores al 29/09/2026 llevaban las vísceras como un renglón
  // más y el CEI las entraría dos veces.
  if (oficialDeLaSede) {
    const yaEstan = viscerasEnCea({
      payload: oficialDeLaSede.payload,
      items: recepcion.items,
      bodega: recepcion.sede?.bodega_siesa,
    });
    if (yaEstan.length) {
      throw createError(
        409,
        `La entrada oficial que ya está en SIESA trae estas vísceras: ${yaEstan.join(", ")}. ` +
          "Mandar el CEI las entraría dos veces. Anulá esa entrada oficial y volvela a enviar (ya sin vísceras).",
      );
    }
  }
  const r = await mandarViscerasRecepcion({ recepcion, armado, por, inicio: Date.now() });
  // Otro pedido la reservó entre la pregunta de arriba y la reserva.
  if (r.repetido) throw createError(409, r.resultado.error);
  // Una compensación de esta recepción y bodega ya estaba en vuelo (índice de sql/025).
  if (r.enVuelo) throw createError(409, r.resultado.detalle);
  return {
    ...r.resultado,
    error: r.resultado.error ?? r.resultado.detalle ?? null,
    tipo: TIPO_VISCERAS_RECEPCION,
    recepcion_id: recepcion.id,
  };
}

/**
 * Evalúa la liquidación en modo por recepción, o devuelve null si ninguna de sus
 * recepciones tiene un envío `visceras_recepcion` (flujo consolidado de siempre).
 *
 * @param {object} ev  `evaluarAjuste(...)`
 */
async function evaluarPorRecepcion(ev) {
  const filasPor = await viscerasPorRecepcion(ev.ids);
  if (filasPor.size === 0) return null;
  const compensacionesPor = await compensacionesDeRecepciones(ev.ids);

  const internos = new Map();
  const recepciones = ev.recepciones.map((r) => {
    const armado = armarViscerasDe(r);
    const descripciones = {};
    for (const i of r.items.filter((x) => x.tipo === "vicera")) {
      if (String(i.codigo_item ?? "").trim()) {
        descripciones[String(i.codigo_item).trim()] = i.descripcion;
      }
    }
    const decision = decidirViscerasRecepcion({
      armado,
      filas: filasPor.get(r.id) || [],
      descripciones,
    });
    const necesitaEnvio = [ESTADO_VISCERAS.PENDIENTE, ESTADO_VISCERAS.MODIFICADA].includes(
      decision.estado,
    );

    // Esas vísceras ya pueden estar en SIESA por el esquema anterior (el ajuste
    // por sede o el consolidado de la liquidación): mandar el CEI las entraría
    // dos veces.
    const bloqueos = [];
    if (necesitaEnvio) {
      bloqueos.push(...armado.bloqueos);
      const previo = ev.previos.get(r.id)?.vigente;
      if (previo) {
        bloqueos.push(
          `Sus vísceras ya están en SIESA en el ajuste por sede ${previo.referencia}: ` +
            "anulalo (y registrá la anulación) antes de mandar el documento de la recepción.",
        );
      }
      // El consolidado de antes (o, desde sql/033, el documento de la fecha de esta
      // recepción) que ya la lleva.
      const consolidado = ev.vigentes.find((f) =>
        (f.recepcion_ids || []).map(Number).includes(Number(r.id)),
      );
      if (consolidado) {
        bloqueos.push(
          `Sus vísceras ya están en SIESA en el ajuste consolidado ${consolidado.referencia}: ` +
            "anulalo (y registrá la anulación) antes de mandar el documento de la recepción.",
        );
      }
    }
    // Una compensación en vuelo de esta recepción: reenviar ahora la pisaría.
    const compensaciones = compensacionesPor.get(Number(r.id)) || [];
    const enCurso = compensaciones.find((c) => c.estado === "enviando");
    if (necesitaEnvio && enCurso) bloqueos.push(mensajeCompensacionEnCurso(enCurso));
    internos.set(r.id, { recepcion: r, armado, decision });
    return {
      recepcion_id: r.id,
      sede: r.sede?.nombre ?? null,
      fecha: r.fecha_ingreso ?? null,
      estado: decision.estado,
      diferencias: decision.diferencias,
      // El documento que está en SIESA hoy, si hay: el que una persona borra a mano.
      referencia_anterior: decision.vigente?.referencia ?? null,
      envio: resumenAjuste(decision.vigente || decision.ultimo),
      resumen: armado.resumen,
      renglones: armado.renglones,
      vacio: armado.vacio,
      bloqueos,
      // Las que corrigieron un faltante real de inventario al cerrar: no se
      // borran en SIESA al reenviar ni se anulan acá.
      compensaciones,
    };
  });
  return { recepciones, internos };
}

/** La previa del modo por recepción: qué le toca a cada una y si se puede mandar. */
function construirPreviaPorRecepcion(ev, porRecepcion) {
  const { recepciones } = porRecepcion;
  const necesitan = recepciones.filter((r) =>
    [ESTADO_VISCERAS.PENDIENTE, ESTADO_VISCERAS.MODIFICADA].includes(r.estado),
  );
  const configurado = siesaConfigurado();
  const bloqueos = [];
  if (necesitan.length) {
    if (!siesaActivo()) {
      bloqueos.push("El envío a SIESA está apagado (CARNES_SIESA_ACTIVO no es true).");
    }
    if (!configurado) {
      bloqueos.push(`SIESA no está configurado. Faltan: ${faltantesSiesa().join(", ")}.`);
    }
  }
  const lista = recepciones.map((r) => ({
    ...r,
    puedeReenviar: necesitan.includes(r) && bloqueos.length === 0 && r.bloqueos.length === 0,
  }));
  return {
    modo: "por_recepcion",
    liquidacion: ev.liq,
    configurado,
    activo: siesaActivo(),
    bloqueos,
    recepciones: lista,
    // Nada que subir: el front lo dice en vez de ofrecer el botón.
    sinCambios: viscerasSinCambios(recepciones.map((r) => r.estado)),
    puedeEnviar: lista.some((r) => r.puedeReenviar),
    compensaciones: ev.compensaciones,
    compensacionBloqueo: bloqueoAjusteFaltante(),
    totales: {
      recepciones: recepciones.length,
      pendientes: recepciones.filter((r) => r.estado === ESTADO_VISCERAS.PENDIENTE).length,
      modificadas: recepciones.filter((r) => r.estado === ESTADO_VISCERAS.MODIFICADA).length,
    },
  };
}

/**
 * Reenvía las vísceras de recepciones de una liquidación en modo por recepción.
 *
 * Valida TODO antes de tocar nada: si una de las pedidas no se puede (sin
 * cambios, en revisión, bloqueada, o modificada sin la confirmación de que el
 * documento viejo se borró en SIESA) no se anula ni se manda ninguna.
 *
 * Una `modificada` pasa por: anular el envío viejo (solo si sigue `ok`) y mandar
 * el vigente completo de la recepción. Si el nuevo falla, queda un `error` y la
 * recepción es `pendiente`: reintentarla ya no pide confirmar nada (el documento
 * viejo ya no está).
 *
 * Las recepciones se mandan de a una dentro del presupuesto de tiempo de la
 * función. Se detiene en la primera que no queda ok; las demás no se tocan.
 *
 * @param {number|string} liquidacionId
 * @param {{recepcionIds: Array<number|string>, eliminadoEnSiesa?: boolean, por?: string, motivo?: string}} p
 */
export async function reenviarViscerasLiquidacion(
  liquidacionId,
  { recepcionIds, eliminadoEnSiesa, por, motivo } = {},
) {
  const inicio = Date.now();
  const ev = await evaluarAjuste(liquidacionId);
  const porRecepcion = await evaluarPorRecepcion(ev);
  if (!porRecepcion) {
    throw createError(
      409,
      "Esta liquidación no maneja las vísceras por recepción: usá el ajuste de vísceras de la liquidación.",
    );
  }
  const previa = construirPreviaPorRecepcion(ev, porRecepcion);
  if (previa.bloqueos.length) throw createError(409, previa.bloqueos.join(" "));

  const pedidas = [...new Set((recepcionIds || []).map(Number))];
  if (!pedidas.length) throw createError(400, "Indicá qué recepciones reenviar.");
  const porId = new Map(previa.recepciones.map((r) => [r.recepcion_id, r]));
  const fuera = pedidas.filter((id) => !porId.has(id));
  if (fuera.length) {
    throw createError(404, `Las recepciones ${fuera.join(", ")} no están en esta liquidación.`);
  }

  // Todo o nada ANTES de anular o mandar nada.
  for (const id of pedidas) {
    const r = porId.get(id);
    const nombre = r.sede ?? `Recepción #${id}`;
    if (r.estado === ESTADO_VISCERAS.SIN_CAMBIOS) {
      throw createError(409, `${nombre}: No se modificó nada en las vísceras de esta recepción.`);
    }
    if (r.estado === ESTADO_VISCERAS.EN_REVISION) {
      throw createError(
        409,
        `${nombre}: el envío ${r.envio?.referencia ?? ""} está ${
          r.envio?.estado === "enviando" ? "en curso" : "sin confirmar"
        }. Resolvelo desde Envíos a SIESA antes de reenviar.`,
      );
    }
    if (r.estado === ESTADO_VISCERAS.SIN_VISCERAS) {
      throw createError(409, `${nombre}: no tiene vísceras con código y cantidad para mandar.`);
    }
    if (r.bloqueos.length) throw createError(409, `${nombre}: ${r.bloqueos.join(" ")}`);
  }
  const modificadas = pedidas.filter((id) => porId.get(id).estado === ESTADO_VISCERAS.MODIFICADA);
  if (modificadas.length && eliminadoEnSiesa !== true) {
    const refs = modificadas.map((id) => porId.get(id).referencia_anterior).join(", ");
    throw createError(
      400,
      `Confirmá que ya eliminaste en SIESA ${
        modificadas.length > 1 ? "los documentos" : "el documento"
      } ${refs} (eliminado_en_siesa). El documento viejo está contabilizado: mandar el nuevo ` +
        "sin borrarlo duplica el inventario.",
    );
  }

  const resultados = [];
  let completo = true;
  for (const id of pedidas) {
    const r = porId.get(id);
    const { recepcion, armado, decision } = porRecepcion.internos.get(id);
    const item = { recepcion_id: id, sede: r.sede, anulado: null };

    // Se frena ANTES de anular: anular y no poder mandar dejaría la recepción sin
    // documento por falta de tiempo, no por un error de SIESA.
    if (!completo || esperaParaSede(Date.now() - inicio, TIMEOUT_OFICIAL_MS) === null) {
      resultados.push({
        ...item,
        accion: "omitida",
        detalle: completo
          ? "No quedó tiempo seguro en este pedido para mandarla. Volvé a enviar."
          : "Se detuvo antes: la anterior no quedó en SIESA.",
      });
      completo = false;
      continue;
    }

    if (r.estado === ESTADO_VISCERAS.MODIFICADA) {
      const { data, error } = await supabase
        .from(TABLA)
        .update({
          estado: "anulado",
          anulado_por: por || null,
          anulado_at: new Date().toISOString(),
          motivo_anulacion:
            String(motivo ?? "").trim() ||
            "Modificada por el admin; documento eliminado a mano en SIESA",
        })
        .eq("id", decision.vigente.id)
        // Solo si sigue ok: si alguien lo resolvió mientras tanto, no se pisa.
        .eq("estado", "ok")
        .select("id, referencia")
        .maybeSingle();
      if (error) {
        fallarSiFaltaMigracion(error, "No se pudo anular el documento de vísceras", MIGRACIONES);
      }
      if (!data) {
        throw createError(
          409,
          `${r.sede ?? `Recepción #${id}`}: el documento ${decision.vigente.referencia} cambió de estado. Actualizá y volvé a intentar.`,
        );
      }
      item.anulado = data.referencia;
      console.log(
        `↩️  Vísceras recepción #${id}: ${data.referencia} anulado por ${por || "—"} (modificada, eliminado en SIESA).`,
      );
    }

    // Sin vísceras hoy: el viejo ya se anuló y no hay nada que mandar.
    if (armado.vacio) {
      resultados.push({ ...item, accion: "anulada", detalle: "No quedaron vísceras para mandar." });
      continue;
    }

    const m = await mandarViscerasRecepcion({ recepcion, armado, por, inicio });
    resultados.push({
      ...item,
      accion: m.completo ? "enviada" : "error",
      ...m.resultado,
      compensaciones: m.compensaciones,
    });
    if (!m.completo) completo = false;
  }

  return { completo, resultados };
}

// ─── Recepciones de PROVEEDOR ──────────────────────────────────────────────
//
// La entrada (CEA, `entrada_proveedor`) y la nota crédito de lo devuelto
// (`nc_proveedor`) de una recepción de `carnes_proveedor_recepciones` (sql/022)
// van por el MISMO candado que los demás: se reserva (fila `enviando`), se manda y
// se anota (`registrarYEnviar`). Lo que cambia es de dónde salen los datos y qué
// se hace con el resultado. Las decisiones —mandar, reconciliar, esperar,
// rechazar— son puras y viven en `shared/siesaProveedorEnvio.js`, con tests.
//
//   · `finalizar` manda la entrada sola, UNA vez (`enviarEntradaProveedor`).
//     Cuando queda ok: recepción Finalizada → Enviada_SIESA + `siesa_at`, y la
//     nota crédito si hubo devoluciones. Nunca lanza: la recepción ya está firmada.
//   · Lo que falle lo reintenta el admin (`reintentarEntradaProveedor`), que si la
//     entrada ya está ok no la manda de nuevo sino que RECONCILIA el estado.
//   · Antes de reservar, cada camino vuelve a LEER la recepción y exige que siga
//     Finalizada (la nota crédito, Finalizada o Enviada_SIESA): entre que se
//     decidió y que se reserva alguien pudo anularla.
//   · Con CARNES_SIESA_ACTIVO apagado no se manda ni se anota nada, como la
//     inicial de Talleres.

const TABLA_RECEPCION_PROVEEDOR = "carnes_proveedor_recepciones";
const TABLA_ITEMS_PROVEEDOR = "carnes_proveedor_recepcion_items";

/** Cabecera sin `firma_data` ni cédula del recibidor: acá no hacen falta. */
const COLUMNAS_RECEPCION_PROVEEDOR =
  "id, proveedor_id, proveedor_nit, proveedor_sucursal, proveedor_razon_social, " +
  "factura, factura_siesa, sede_id, bodega_siesa, codigo_co, fecha_recepcion, " +
  "estado, recibido_por, finalizado_at, siesa_at, descuento_pct, " +
  "tipo_docto, permite_descuentos, permite_devoluciones, sede:carnes_sedes ( id, codigo_co, nombre )";

/** Los envíos SIN `payload` ni `respuesta` (pesan): para decidir y para el detalle. */
const COLUMNAS_ENVIO_PROVEEDOR =
  "id, recepcion_proveedor_id, tipo, estado, referencia, consecutivo, tipo_docto, http_status, error, " +
  "renglones, total_kilos, total_valor, enviado_por, enviado_at, resuelto_por, resuelto_at, " +
  "anulado_por, anulado_at, motivo_anulacion";

/** La recepción de proveedor con su sede y sus renglones. 404 si no existe. */
async function cargarRecepcionProveedor(recepcionId) {
  const { data, error } = await supabase
    .from(TABLA_RECEPCION_PROVEEDOR)
    .select(COLUMNAS_RECEPCION_PROVEEDOR)
    .eq("id", recepcionId)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer la recepción", MIGRACIONES_PROVEEDOR);
  if (!data) throw createError(404, "Recepción no encontrada.");

  const { data: items, error: errorItems } = await supabase
    .from(TABLA_ITEMS_PROVEEDOR)
    .select("*")
    .eq("recepcion_id", recepcionId)
    .order("orden")
    .order("id");
  if (errorItems) fallarSiFaltaMigracion(errorItems, "Error al leer los productos", MIGRACIONES_PROVEEDOR);
  return { ...data, items: items || [] };
}

/**
 * Todos los envíos de una recepción de proveedor (los dos tipos, cualquier
 * estado), del más nuevo al más viejo, sin el payload. Lo usa el detalle del admin.
 */
export async function enviosDeRecepcionProveedor(recepcionId) {
  const { data, error } = await supabase
    .from(TABLA)
    .select(COLUMNAS_ENVIO_PROVEEDOR)
    .eq("recepcion_proveedor_id", recepcionId)
    .order("enviado_at", { ascending: false })
    .order("id", { ascending: false });
  if (error) fallarSiFaltaMigracion(error, "Error al leer los envíos", MIGRACIONES_PROVEEDOR);
  return data || [];
}

/** La recepción (con renglones) y todos sus envíos, leídos juntos. */
async function leerRecepcionYEnvios(recepcionId) {
  const recepcion = await cargarRecepcionProveedor(recepcionId);
  const envios = await enviosDeRecepcionProveedor(recepcionId);
  return { recepcion, envios };
}

/**
 * El envío que ocupa el lugar de esta recepción para este tipo, o —si no hay— el
 * que esté EN VUELO de cualquier tipo: el índice `..._proveedor_en_vuelo` de
 * sql/023 también rechaza (23505) una nota crédito mientras la entrada está
 * enviando o sin confirmar. Es lo que `registrarYEnviar` devuelve como `repetido`.
 */
async function envioQueOcupaProveedor(recepcionId, tipo) {
  const envios = await enviosDeRecepcionProveedor(recepcionId);
  return (
    resumirEnvios(envios, tipo).vigente ||
    envios.find((e) => ESTADOS_EN_CURSO.includes(e.estado)) ||
    null
  );
}

/** Base de la fila del envío: una recepción de proveedor, nunca de Talleres. */
const baseProveedor = (recepcionId, tipo, consecutivo) => ({
  recepcion_id: null,
  liquidacion_id: null,
  recepcion_proveedor_id: Number(recepcionId),
  tipo,
  consecutivo,
});

/** Reserva, manda y anota la ENTRADA. Devuelve la fila; lanza solo por la base. */
async function mandarEntrada(recepcion, por) {
  const armado = armarEntradaProveedor({
    recepcion,
    items: recepcion.items,
    // El tercero es el proveedor; de la config salen la unidad de negocio y los
    // decimales. `DOCUMENTO_CARNES` es el mismo conector 256783 de Talleres: lo único que
    // cambia por proveedor es el TIPO de documento (CEA o DSE, foto de la recepción).
    config: { ...DOCUMENTO_CARNES, tipoDocto: tipoDoctoDeRecepcion(recepcion) },
  });
  return registrarYEnviar({
    armado,
    base: baseProveedor(
      recepcion.id,
      TIPO_ENVIO_PROVEEDOR.ENTRADA,
      consecutivoEntradaProveedor(recepcion.id),
    ),
    por,
    vigente: () => envioQueOcupaProveedor(recepcion.id, TIPO_ENVIO_PROVEEDOR.ENTRADA),
    etiqueta: `entrada proveedor recepción #${recepcion.id}`,
  });
}

/**
 * Recepción Finalizada → Enviada_SIESA (+ `siesa_at`), condicional a que siga
 * Finalizada: si alguien la anuló o ya la movió, no se pisa. Idempotente.
 *
 * @returns {{cambio: boolean, estado: string, siesa_at: ?string}}
 */
async function marcarEnviadaSiesa(recepcionId) {
  const { data, error } = await supabase
    .from(TABLA_RECEPCION_PROVEEDOR)
    .update({ estado: ESTADOS_PROVEEDOR.ENVIADA_SIESA, siesa_at: new Date().toISOString() })
    .eq("id", recepcionId)
    .eq("estado", ESTADOS_PROVEEDOR.FINALIZADA)
    .select("id, estado, siesa_at");
  if (error) fallarSiFaltaMigracion(error, "No se pudo marcar la recepción como enviada", MIGRACIONES_PROVEEDOR);
  if (data?.length) return { cambio: true, estado: data[0].estado, siesa_at: data[0].siesa_at };

  const { data: actual, error: errorLectura } = await supabase
    .from(TABLA_RECEPCION_PROVEEDOR)
    .select("estado, siesa_at")
    .eq("id", recepcionId)
    .maybeSingle();
  if (errorLectura) fallarSiFaltaMigracion(errorLectura, "Error al leer la recepción", MIGRACIONES_PROVEEDOR);
  return { cambio: false, estado: actual?.estado ?? null, siesa_at: actual?.siesa_at ?? null };
}

/**
 * Lo que sigue cuando la ENTRADA está ok en SIESA —al enviarla, al reconciliar o
 * al resolver un sin confirmar—: la recepción pasa a Enviada_SIESA y, si hubo
 * devoluciones, sale la nota crédito. NUNCA lanza: SIESA ya tiene el documento, y
 * un fallo acá se informa (`aviso`) en vez de hacerlo parecer un envío fallido.
 *
 * @returns {Promise<{cambios: ?{estado: string, siesa_at: ?string}, aviso: ?string, notaCredito: object}>}
 */
async function alQuedarOkLaEntrada(recepcion, por) {
  let cambios = null;
  let aviso = null;
  try {
    const marca = await marcarEnviadaSiesa(recepcion.id);
    cambios = { estado: marca.estado, siesa_at: marca.siesa_at };
    if (marca.estado === ESTADOS_PROVEEDOR.ANULADA) {
      aviso =
        "La entrada ya está en SIESA pero la recepción figura como anulada: anulá el documento en SIESA " +
        "o revisá la recepción.";
    }
  } catch (e) {
    console.error(`🔴 SIESA entrada proveedor #${recepcion.id}: ${e.message}`);
    aviso =
      "La entrada quedó en SIESA pero no se pudo actualizar el estado de la recepción. " +
      "Reintentá el envío: no manda otra, solo vuelve a alinear el estado.";
  }

  let notaCredito;
  try {
    notaCredito = (await dispararNotaCreditoSiCorresponde(recepcion.id, por)).notaCredito;
  } catch (e) {
    console.error(`🔴 SIESA nota crédito proveedor #${recepcion.id}: ${e.message}`);
    notaCredito = {
      requerida: hayDevolucionesDe(recepcion),
      estado: "error",
      bloqueo: null,
      referencia: null,
      error: e.message,
    };
  }
  return { cambios, aviso, notaCredito };
}

const hayDevolucionesDe = (recepcion) =>
  configDeProveedor(recepcion).permite_devoluciones &&
  (recepcion.items || []).some((i) => Number(i.cantidad) > 0 && Number(i.cantidad_devuelta) > 0);

// ─── Entrada ───────────────────────────────────────────────────────────────

/**
 * La nota crédito tal como está AHORA, sin mandar nada: lo que se le informa al
 * front cuando no se envió. Si hoy se podría enviar pero todavía no se disparó,
 * es "pendiente".
 */
async function notaCreditoActual(recepcion, envios) {
  const { decision } = await evaluarNotaCredito(recepcion, envios);
  return notaCreditoParaFront(decision);
}

/**
 * La entrada que sale al FINALIZAR. Se llama desde `PostFinalizarProveedor`, con
 * la recepción ya firmada. NUNCA lanza.
 *
 * Manda solo si no hay NINGÚN envío de entrada (ver `decidirEntradaAlFinalizar`):
 * cada recarga del celular reintenta `finalizar`, y un error no se reintenta solo.
 * Apagado: no manda ni anota. Si la entrada ya estaba ok pero la recepción seguía
 * Finalizada (un cierre que se cortó), repara el estado.
 *
 * @returns {Promise<{siesa: object, notaCredito: ?object, cambios: ?object, aviso: ?string}>}
 *          `cambios` = columnas de la recepción que cambiaron (estado, siesa_at).
 */
export async function enviarEntradaProveedor(recepcionId, por) {
  try {
    const { recepcion, envios } = await leerRecepcionYEnvios(recepcionId);
    const decision = decidirEntradaAlFinalizar({
      estado: recepcion.estado,
      envios,
      activo: siesaActivo(),
    });

    if (decision.accion === "apagado") {
      return {
        siesa: { estado: "apagado", referencia: null, error: null, envio_id: null },
        notaCredito: await notaCreditoActual(recepcion, envios),
        cambios: null,
        aviso: null,
      };
    }

    if (decision.accion === "omitir") {
      const entrada = resumirEnvios(envios, TIPO_ENVIO_PROVEEDOR.ENTRADA);
      if (entrada.ok && recepcion.estado === ESTADOS_PROVEEDOR.FINALIZADA) {
        const cierre = await alQuedarOkLaEntrada(recepcion, por);
        return { siesa: siesaDeEnvios(envios), ...cierre };
      }
      return {
        siesa: siesaDeEnvios(envios),
        notaCredito: await notaCreditoActual(recepcion, envios),
        cambios: null,
        aviso: null,
      };
    }

    const fila = await mandarEntrada(recepcion, por);
    if (fila.estado === "ok") {
      const cierre = await alQuedarOkLaEntrada(recepcion, por);
      return { siesa: siesaDeFila(fila), ...cierre };
    }
    return {
      siesa: siesaDeFila(fila),
      notaCredito: await notaCreditoActual(recepcion, [...envios, fila]),
      cambios: null,
      aviso: null,
    };
  } catch (e) {
    console.error(`🔴 SIESA entrada proveedor recepción #${recepcionId}: ${e.message}`);
    return {
      siesa: { estado: "error", referencia: null, error: e.message, envio_id: null },
      notaCredito: null,
      cambios: null,
      aviso: null,
    };
  }
}

/**
 * Antes de volver a mandar, la foto del proveedor y de la sede se refresca desde
 * los maestros: un NIT, una bodega o un C.O. corregidos desde que se firmó tienen
 * que llegar bien a SIESA. Solo se llama sin entrada vigente ni ok (después queda
 * congelada) y el UPDATE es condicional a que siga Finalizada.
 */
async function refrescarSnapshotsProveedor(recepcion) {
  const [proveedor, sede] = await Promise.all([
    supabase
      .from("carnes_proveedores")
      .select("nit, sucursal, razon_social")
      .eq("id", recepcion.proveedor_id)
      .maybeSingle(),
    supabase.from("carnes_sedes").select("codigo_co, bodega_siesa").eq("id", recepcion.sede_id).maybeSingle(),
  ]);
  if (proveedor.error) fallarSiFaltaMigracion(proveedor.error, "Error al leer el proveedor", MIGRACIONES_PROVEEDOR);
  if (sede.error) fallarSiFaltaMigracion(sede.error, "Error al leer la sede", MIGRACIONES_PROVEEDOR);

  const cambios = armarRefrescoSnapshots(recepcion, { proveedor: proveedor.data, sede: sede.data });
  if (!Object.keys(cambios).length) return false;

  const { data, error } = await supabase
    .from(TABLA_RECEPCION_PROVEEDOR)
    .update(cambios)
    .eq("id", recepcion.id)
    .eq("estado", ESTADOS_PROVEEDOR.FINALIZADA)
    .select("id");
  if (error) fallarSiFaltaMigracion(error, "No se pudo actualizar la recepción", MIGRACIONES_PROVEEDOR);
  return Boolean(data?.length);
}

/**
 * Reintento MANUAL de la entrada (admin). Sí lanza (409) cuando no se puede.
 *
 *   · Con una entrada ya `ok` NO manda otra: RECONCILIA (Finalizada →
 *     Enviada_SIESA) y dispara la nota crédito que falte. No depende de que SIESA
 *     esté activo: no habla con SIESA.
 *   · Con una en curso o sin confirmar: 409, se resuelve primero.
 *   · Si no, refresca la foto de proveedor y sede, vuelve a leer la recepción
 *     (tiene que seguir Finalizada) y manda por el candado.
 *
 * @returns {Promise<{reconciliada: boolean, siesa: object, notaCredito: ?object,
 *   cambios: ?object, aviso: ?string}>}
 */
export async function reintentarEntradaProveedor(recepcionId, por) {
  const { recepcion, envios } = await leerRecepcionYEnvios(recepcionId);
  const decision = decidirReintentoEntrada({
    estado: recepcion.estado,
    envios,
    activo: siesaActivo(),
  });
  if (decision.accion === "rechazar") throw createError(decision.status, decision.mensaje, decision.codigo);

  if (decision.accion === "reconciliar") {
    const cierre = await alQuedarOkLaEntrada(recepcion, por);
    return { reconciliada: true, siesa: siesaDeFila(decision.envio), ...cierre };
  }

  await refrescarSnapshotsProveedor(recepcion);

  // Releída justo antes de reservar: tiene que seguir Finalizada.
  const fresca = await cargarRecepcionProveedor(recepcionId);
  if (!puedeEnviarASiesa(fresca.estado)) {
    throw createError(409, `La recepción está en "${fresca.estado}": ya no se puede enviar.`, "RECEPCION_CAMBIO");
  }

  // El admin reintenta: si vuelve a fallar tiene que avisar otra vez. Se borra la marca recién acá,
  // pasadas las guardas que pueden dar 409, para no dejar una alerta futura abierta sin reintento
  // (best-effort, nunca lanza).
  await limpiarAlertaSiesa(recepcionId);

  const fila = await mandarEntrada(fresca, por);
  // Otro pedido la reservó entre la pregunta de arriba y la reserva.
  if (fila.repetido) throw createError(409, motivoEnvioVigente(fila), "ENVIO_VIGENTE");

  if (fila.estado === "ok") {
    const cierre = await alQuedarOkLaEntrada(fresca, por);
    return { reconciliada: false, siesa: siesaDeFila(fila), ...cierre };
  }
  return {
    reconciliada: false,
    siesa: siesaDeFila(fila),
    notaCredito: await notaCreditoActual(fresca, [...envios, fila]),
    cambios: null,
    aviso: null,
  };
}

// ─── Nota crédito ──────────────────────────────────────────────────────────

/**
 * Arma la nota crédito con los datos de AHORA y decide qué hacer. El armador
 * dice primero si falta el conector (`DOCUMENTO_NOTA_CREDITO_PROVEEDOR`); a eso
 * se le suma que SIESA no tenga credenciales. Nada de esto toca la base.
 */
async function evaluarNotaCredito(recepcion, envios, { manual = false } = {}) {
  const armado = armarNotaCreditoProveedor({
    recepcion,
    items: recepcion.items,
    config: DOCUMENTO_NOTA_CREDITO_PROVEEDOR,
  });
  const bloqueos = [...armado.bloqueos];
  if (!siesaConfigurado()) bloqueos.push(`SIESA no está configurado. Faltan: ${faltantesSiesa().join(", ")}.`);

  const decision = decidirNotaCredito({
    estado: recepcion.estado,
    items: recepcion.items,
    permiteDevoluciones: configDeProveedor(recepcion).permite_devoluciones,
    envios,
    activo: siesaActivo(),
    bloqueos,
    manual,
  });
  return { armado, decision };
}

/**
 * La nota crédito de lo devuelto: se manda si corresponde.
 *
 * Corre cada vez que la entrada queda ok (al finalizar, al reconciliar, al
 * resolver). Solo manda si ya hay una entrada ok, hay renglones devueltos y no hay
 * ningún envío de nota crédito (automático) o ninguno vigente/ok (manual).
 *
 * Si está bloqueada —el conector todavía no existe, o SIESA no tiene
 * credenciales— NO anota ningún envío: devuelve el bloqueo. Anotarlo en cada
 * disparo llenaría la tabla de filas `error` idénticas. Cuando el conector se
 * configure, la manda el siguiente disparo o el reintento del admin.
 *
 * @param {number|string} recepcionId
 * @param {string} [por]
 * @param {{manual?: boolean, lanzar?: boolean}} [opciones]
 *        `manual`: lo pidió el admin. `lanzar`: un 409 con el motivo cuando no se
 *        manda (el endpoint) en vez de devolver el estado (el disparo automático).
 * @returns {Promise<{decision: object, fila: ?object, notaCredito: object}>}
 */
export async function dispararNotaCreditoSiCorresponde(recepcionId, por, { manual = false, lanzar = false } = {}) {
  // La lectura es la releída de estado de J8: acá se decide con lo que hay AHORA.
  const { recepcion, envios } = await leerRecepcionYEnvios(recepcionId);
  const { armado, decision } = await evaluarNotaCredito(recepcion, envios, { manual });

  if (decision.accion !== "enviar") {
    if (lanzar) {
      const rechazo = rechazoDeNotaCredito(decision);
      throw createError(rechazo.status, rechazo.mensaje, rechazo.codigo);
    }
    return { decision, fila: null, notaCredito: notaCreditoParaFront(decision) };
  }

  // Entrada y nota crédito comparten la marca de alerta de la recepción: antes de reservar la
  // nota crédito (pasadas las guardas de arriba) se borra, así su fallo avisa aunque la entrada
  // ya hubiera avisado. Cubre el reintento manual, la reconciliación y el resolver.
  await limpiarAlertaSiesa(recepcionId);

  const fila = await registrarYEnviar({
    armado,
    base: {
      ...baseProveedor(
        recepcion.id,
        TIPO_ENVIO_PROVEEDOR.NOTA_CREDITO,
        consecutivoNotaCreditoProveedor(recepcion.id),
      ),
      // CDP es fijo en el conector y no viaja en el payload: se anota desde acá.
      tipo_docto: DOCUMENTO_NOTA_CREDITO_PROVEEDOR.tipoDocto,
    },
    por,
    vigente: () => envioQueOcupaProveedor(recepcion.id, TIPO_ENVIO_PROVEEDOR.NOTA_CREDITO),
    etiqueta: `nota crédito proveedor recepción #${recepcion.id}`,
    // Su conector propio (no el de la CEA). Sin él `decidirNotaCredito` bloquea.
    documento: {
      idDocumento: DOCUMENTO_NOTA_CREDITO_PROVEEDOR.idDocumento,
      nombreDocumento: DOCUMENTO_NOTA_CREDITO_PROVEEDOR.nombreDocumento,
    },
  });
  if (fila.repetido && lanzar) throw createError(409, motivoEnvioVigente(fila), "ENVIO_VIGENTE");
  return { decision, fila, notaCredito: notaCreditoParaFront(decision, fila) };
}

/**
 * Reintento MANUAL de la nota crédito (admin). 409 con el motivo si no se puede:
 * la entrada todavía no está en SIESA, no hay devoluciones, ya hay una vigente u
 * ok, SIESA está apagado o el conector no está configurado (en ese caso no se
 * anota ninguna fila).
 */
export async function reintentarNotaCreditoProveedor(recepcionId, por) {
  return dispararNotaCreditoSiCorresponde(recepcionId, por, { manual: true, lanzar: true });
}

// ─── Resolver, detalle y anulación ─────────────────────────────────────────

/**
 * Se resolvió como ok un envío de proveedor. Si es la ENTRADA: la recepción pasa
 * a Enviada_SIESA y sale la nota crédito. Una nota crédito ok no cambia nada en
 * la recepción. Nunca lanza: el envío ya quedó resuelto.
 */
async function seguirTrasResolverProveedor(envio) {
  try {
    if (envio.tipo !== TIPO_ENVIO_PROVEEDOR.ENTRADA) return { cambios: null, aviso: null, notaCredito: null };
    const recepcion = await cargarRecepcionProveedor(envio.recepcion_proveedor_id);
    return await alQuedarOkLaEntrada(recepcion, envio.resuelto_por);
  } catch (e) {
    console.error(`🔴 SIESA resolver proveedor envío #${envio.id}: ${e.message}`);
    return {
      cambios: null,
      notaCredito: null,
      aviso:
        "El envío quedó resuelto, pero no se pudo actualizar la recepción: reintentá el envío de la " +
        "entrada para volver a alinear su estado.",
    };
  }
}

/**
 * El detalle de un envío de PROVEEDOR: payload y respuesta completos, la
 * recepción de la que salió y cada movimiento con su renglón (equivalencia,
 * descripción, unidad, valor y precio unitario), con la forma que lee el panel.
 */
async function obtenerEnvioProveedor(envio) {
  let recepcion = null;
  let items = [];
  if (envio.recepcion_proveedor_id) {
    const { items: renglones, ...cabecera } = await cargarRecepcionProveedor(envio.recepcion_proveedor_id);
    items = renglones;
    recepcion = cabecera;
  }
  const movimientos = enriquecerMovimientosProveedor({
    tipo: envio.tipo,
    movimientos: envio.payload?.Movimientos,
    items,
    sede: recepcion?.sede,
  });
  return { ...envio, recepcion_proveedor: recepcion, movimientos };
}

/**
 * Marca como `anulado` los envíos `ok` de una recepción de proveedor, para poder
 * anular la recepción. NO toca SIESA (la anulación allá la hace una persona) ni
 * el estado de la recepción (eso lo hace quien la anula, después de esto).
 *
 *   · Con un envío en curso o sin confirmar: 409, se resuelve primero.
 *   · Con uno ok y sin `anuladoEnSiesa`: 409, hay que confirmar que ya se anuló.
 *
 * El UPDATE es condicional a `ok`: un envío que cambió de estado entre la lectura
 * y la escritura no se pisa.
 *
 * @param {number|string} recepcionId
 * @param {{por?: string, motivo?: string, anuladoEnSiesa?: boolean}} p
 * @returns {Promise<{anulados: {id: number, tipo: string, referencia: string}[]}>}
 */
export async function anularEnviosProveedor(recepcionId, { por, motivo, anuladoEnSiesa = false } = {}) {
  const envios = await enviosDeRecepcionProveedor(recepcionId);
  const plan = planearAnulacionEnvios({ envios, anuladoEnSiesa });
  if (!plan.ok) throw createError(plan.status, plan.mensaje, plan.codigo);
  if (!plan.aAnular.length) return { anulados: [] };

  const { data, error } = await supabase
    .from(TABLA)
    .update({
      estado: "anulado",
      anulado_por: por || null,
      anulado_at: new Date().toISOString(),
      motivo_anulacion: String(motivo ?? "").trim() || null,
    })
    .in(
      "id",
      plan.aAnular.map((e) => e.id),
    )
    .eq("estado", "ok")
    .select("id, tipo, referencia");
  if (error) fallarSiFaltaMigracion(error, "No se pudieron anular los envíos", MIGRACIONES_PROVEEDOR);

  const anulados = (data || []).map((e) => ({ id: e.id, tipo: e.tipo, referencia: e.referencia }));
  console.log(
    `↩️  Recepción de proveedor #${recepcionId}: ${anulados.map((a) => a.referencia).join(", ") || "—"} ` +
      `anulado(s) por ${por || "—"}.`,
  );
  return { anulados };
}

// ─── Lectura para el detalle del admin (solo lectura) ──────────────────────

/**
 * Los envíos de una recepción de proveedor para la pantalla del admin: los de
 * `enviosDeRecepcionProveedor` (sin payload) más `resolvible` (se puede confirmar a
 * mano mirando SIESA) y `abandonado` (un `enviando` que lleva más del tope), con el
 * MISMO umbral que usa `resolver`.
 */
export async function enviosAdminProveedor(recepcionId) {
  return marcarResolvibles(await enviosDeRecepcionProveedor(recepcionId), {
    limiteMs: ENVIANDO_ABANDONADO_MS,
  });
}

/**
 * Lo que el detalle del admin necesita saber de SIESA para una recepción, SIN mandar
 * nada ni escribir: si el envío está activo, la nota crédito tal como está
 * (`notaCredito`, la vista automática que ve `finalizar`) y la decisión que tomaría
 * el reintento MANUAL de la nota crédito (`decisionNotaCredito`).
 *
 * `recepcion` es la cabecera con `sede` y `items` (los campos que lee el armador);
 * `envios` son todos los de la recepción.
 */
export async function evaluarSiesaProveedor(recepcion, envios) {
  const { decision: manual } = await evaluarNotaCredito(recepcion, envios, { manual: true });
  return {
    activo: siesaActivo(),
    notaCredito: await notaCreditoActual(recepcion, envios),
    decisionNotaCredito: manual,
  };
}

/**
 * Estado del CEI de vísceras de una recepción que SIGUE contando en SIESA: vigente (`enviando`, `ok`, `sin_confirmar`)
 * o `duplicado`. `null` si nunca existió o ya se anuló (`anulado`). Lo usa la asociación del admin de vísceras
 * anticipadas a un taller ya cerrado: con uno así las vísceras entrarían dos veces.
 */
export async function estadoCeiViscerasEnSiesa(recepcionId) {
  const { data, error } = await supabase
    .from(TABLA)
    .select("estado")
    .eq("recepcion_id", recepcionId)
    .eq("tipo", TIPO_VISCERAS_RECEPCION)
    .in("estado", [...VIGENTES, "duplicado"])
    .order("enviado_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer el envío", MIGRACIONES);
  return data?.estado ?? null;
}
