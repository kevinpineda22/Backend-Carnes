/**
 * Configuración POR PROVEEDOR del Recibidor de Proveedores (sql/052).
 *
 * Módulo PURO: ni Supabase ni HTTP. Decide qué se le permite a cada proveedor y
 * con qué tipo de documento entra a SIESA; los modelos solo leen, escriben y
 * traducen errores.
 *
 * ─── Las cuatro opciones ───────────────────────────────────────────────────
 *
 *   tipo_docto            CEA (normal) o DSE (documento soporte). Es el
 *                         `TIPO_DOCTO` de la entrada a SIESA; el conector es el
 *                         mismo (256783), solo cambia el tipo.
 *   permite_descuentos    false: no hay descuento global ni por renglón.
 *   permite_devoluciones  false: no hay cantidad devuelta ni nota crédito (CDP).
 *   plantilla_libre       true: no hay plantilla fija; el recibidor agrega los
 *                         cortes que llegan (los mismos "cortes adicionales").
 *
 * ─── Foto en la recepción ──────────────────────────────────────────────────
 *
 * La recepción guarda su propia copia de estas opciones al abrirse (como el NIT,
 * la bodega y el descuento): cambiar el proveedor NO altera lo ya abierto, y un
 * reintento o una anulación de una recepción vieja usan el tipo con el que nació.
 * Una fila sin estos campos (antes de la migración, o un test) se lee con los
 * valores por defecto: proveedor normal.
 */
import { DOCUMENTO_CARNES } from "../config/siesa.js";
import { parsearCantidad } from "./guardadoProveedor.js";
import { parsearPorcentaje } from "./proveedorValores.js";

/** Tipos de documento de entrada que acepta un proveedor. */
export const TIPOS_DOCTO_PROVEEDOR = Object.freeze(["CEA", "DSE"]);

/** El de siempre: el de `DOCUMENTO_CARNES`. */
export const TIPO_DOCTO_PROVEEDOR_DEFECTO = DOCUMENTO_CARNES.tipoDocto;

/** Columnas de la configuración, tal como están en `carnes_proveedores` y en la recepción (foto). */
export const COLUMNAS_CONFIG_PROVEEDOR = "tipo_docto, permite_descuentos, permite_devoluciones, plantilla_libre";

export const CONFIG_PROVEEDOR_DEFECTO = Object.freeze({
  tipo_docto: TIPO_DOCTO_PROVEEDOR_DEFECTO,
  permite_descuentos: true,
  permite_devoluciones: true,
  plantilla_libre: false,
});

const esVacio = (v) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");

/**
 * La configuración de una fila (proveedor o recepción), con los valores por
 * defecto donde falte. Un tipo desconocido cae al defecto: la base lo impide con
 * un CHECK, así que solo puede venir de una fila vieja o armada a mano.
 */
export function configDeProveedor(fila) {
  const tipo = String(fila?.tipo_docto ?? "").trim().toUpperCase();
  return {
    tipo_docto: TIPOS_DOCTO_PROVEEDOR.includes(tipo) ? tipo : CONFIG_PROVEEDOR_DEFECTO.tipo_docto,
    permite_descuentos: fila?.permite_descuentos !== false,
    permite_devoluciones: fila?.permite_devoluciones !== false,
    plantilla_libre: fila?.plantilla_libre === true,
  };
}

/** Motivos por los que un proveedor trabaja en plantilla libre. */
export const MOTIVO_PLANTILLA_LIBRE = Object.freeze({
  CONFIGURADA: "configurada", // el admin marcó `plantilla_libre`
  SIN_PLANTILLA: "sin_plantilla", // plantilla vacía: 0 equivalencias activas
});

/**
 * Plantilla libre EFECTIVA: la marcada a mano por el admin, o la que resulta de
 * no tener ninguna equivalencia activa (un proveedor con la plantilla vacía no
 * tiene qué recibir de una lista, así que se comporta como de plantilla libre).
 * Al cargarle una plantilla vuelve solo al comportamiento normal en las recepciones
 * NUEVAS; las ya abiertas conservan la foto con la que nacieron.
 *
 * @param {{plantilla_libre?: boolean}} config  la fila o `configDeProveedor(fila)`
 * @param {number|null|undefined} equivalenciasActivas  el conteo REAL; si se desconoce (null/undefined/no numérico)
 *   NO se asume plantilla vacía: falla cerrado (comportamiento normal).
 * @returns {{efectiva: boolean, motivo: ("configurada"|"sin_plantilla"|null)}}
 */
export function plantillaLibreEfectiva(config, equivalenciasActivas) {
  if (config?.plantilla_libre === true) return { efectiva: true, motivo: MOTIVO_PLANTILLA_LIBRE.CONFIGURADA };
  const conocido = equivalenciasActivas !== null && equivalenciasActivas !== undefined && equivalenciasActivas !== "";
  if (conocido && Number(equivalenciasActivas) === 0) return { efectiva: true, motivo: MOTIVO_PLANTILLA_LIBRE.SIN_PLANTILLA };
  return { efectiva: false, motivo: null };
}

/** El tipo de documento con el que se manda la entrada de esta recepción. */
export const tipoDoctoDeRecepcion = (recepcion) => configDeProveedor(recepcion).tipo_docto;

// ─── Qué trae una petición o una recepción ─────────────────────────────────

/** ¿Este valor digitado es un descuento (distinto de vacío y de 0)? Un valor ilegible cuenta como descuento. */
const pideDescuento = (valor) => !esVacio(valor) && parsearPorcentaje(valor) !== 0;

/** ¿Esta cantidad digitada es una devolución (distinta de vacío y de 0)? Un valor ilegible cuenta como devolución. */
const pideDevolucion = (valor) => !esVacio(valor) && parsearCantidad(valor) !== 0;

export const MENSAJE_SIN_DESCUENTOS = "Este proveedor no permite descuentos.";
export const MENSAJE_SIN_DEVOLUCIONES = "Este proveedor no permite devoluciones.";

const rechazo = (codigo, mensaje) => ({ ok: false, status: 422, codigo, mensaje });

/**
 * ¿Lo que trae el autoguardado respeta la configuración de la recepción?
 *
 * Solo mira lo que SUBE el cuerpo: descuento global y propio distintos de 0 /
 * vacío, cantidad devuelta o motivo de devolución con contenido. Vaciar o dejar
 * en 0 siempre se permite (así el cliente puede limpiar). El 422 tumba el
 * guardado entero: una pantalla bien hecha no manda esos campos.
 *
 * @param {object} config  `configDeProveedor(recepcion)`
 * @param {{descuento_pct?: *, items?: object[]}} cuerpo
 * @returns {{ok: true} | {ok: false, status: number, codigo: string, mensaje: string}}
 */
export function validarCuerpoContraConfig(config, cuerpo = {}) {
  const items = Array.isArray(cuerpo.items) ? cuerpo.items : [];
  if (config?.permite_descuentos === false) {
    if (pideDescuento(cuerpo.descuento_pct) || items.some((i) => pideDescuento(i?.descuento_pct))) {
      return rechazo("DESCUENTO_NO_PERMITIDO", MENSAJE_SIN_DESCUENTOS);
    }
  }
  if (config?.permite_devoluciones === false) {
    if (items.some((i) => pideDevolucion(i?.cantidad_devuelta) || !esVacio(i?.motivo_devolucion))) {
      return rechazo("DEVOLUCION_NO_PERMITIDA", MENSAJE_SIN_DEVOLUCIONES);
    }
  }
  return { ok: true };
}

/** ¿Algún descuento (global o propio) quedó guardado en la recepción? */
export function tieneDescuentos(recepcion, items = []) {
  const alguno = (v) => !esVacio(v) && Number(v) > 0;
  return alguno(recepcion?.descuento_pct) || (items || []).some((i) => alguno(i?.descuento_pct));
}

/** ¿Algún renglón con cantidad tiene devolución guardada? */
export function tieneDevoluciones(items = []) {
  return (items || []).some((i) => Number(i?.cantidad) > 0 && Number(i?.cantidad_devuelta) > 0);
}

/**
 * Lo GUARDADO contra la configuración de la recepción: la última guarda antes de
 * firmar y de armar los documentos de SIESA (por si una fila se tocó a mano).
 *
 * @returns {{ok: true} | {ok: false, status: number, codigo: string, mensaje: string}}
 */
export function validarRecepcionContraConfig(recepcion, items = []) {
  const config = configDeProveedor(recepcion);
  if (!config.permite_descuentos && tieneDescuentos(recepcion, items)) {
    return rechazo("DESCUENTO_NO_PERMITIDO", MENSAJE_SIN_DESCUENTOS);
  }
  if (!config.permite_devoluciones && tieneDevoluciones(items)) {
    return rechazo("DEVOLUCION_NO_PERMITIDA", MENSAJE_SIN_DEVOLUCIONES);
  }
  return { ok: true };
}

// ─── Alta y edición del proveedor (admin) ──────────────────────────────────

/** Los campos de configuración que vinieron en el cuerpo, listos para escribir. */
export function cambiosDeConfig(cuerpo = {}) {
  const cambios = {};
  if (cuerpo.tipo_docto !== undefined) cambios.tipo_docto = String(cuerpo.tipo_docto).trim().toUpperCase();
  for (const c of ["permite_descuentos", "permite_devoluciones", "plantilla_libre"]) {
    if (cuerpo[c] !== undefined) cambios[c] = cuerpo[c] === true;
  }
  return cambios;
}
