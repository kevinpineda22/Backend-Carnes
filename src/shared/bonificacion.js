/**
 * Bonificación de chorizos: reglas puras (sin Supabase, sin red).
 *
 * El documento es el de las transformaciones de `siesa-pos-sync`
 * (`construirPayloads` de transformacionCarnes.js, la entrada CEI), con una sola
 * diferencia: el MOTIVO es "04". Mismo conector (259946), misma forma:
 *   Documentos[0]  { TIPO_DTO, "FECHA_DOCUMENTO=8 (AAAAMMDD)", CLASE_DTO, NOTA, CONCEPTO }
 *   Movimientos[0] { TIPO_DTO, CONSECUTIVO "0", NRO_REGISTRO "1", BODEGA, CONCEPTO, MOTIVO,
 *                    CENTRO_OPERA_MOVIMIENTO, UNIDAD_MEDIDA, CANTIDAD, ITEM, UNIDAD_NEGOCIO,
 *                    COSTO_PROMEDIO_UNITARIO }
 */

import { coMovimiento } from "./siesaEntrada.js";

export const ESTADOS_BONIFICACION = {
  ENVIANDO: "enviando",
  OK: "ok",
  ERROR: "error",
  SIN_CONFIRMAR: "sin_confirmar",
  /** `CARNES_SIESA_ACTIVO` apagado: quedó registrada pero NO se mandó. */
  APAGADO: "apagado",
  /** El admin verificó en SIESA que el documento no se creó. */
  NO_LLEGO: "no_llego",
};

/** Estados desde los que la MISMA clave de idempotencia puede volver a intentar el envío (no salió nada a SIESA). */
export const ESTADOS_REINTENTABLES = [ESTADOS_BONIFICACION.ERROR, ESTADOS_BONIFICACION.APAGADO];

/** Mismo formato que `formatDecimal` de siesa-pos-sync: 4 decimales, 20 caracteres con ceros a la izquierda. */
export function formatDecimal(n) {
  if (n === null || n === undefined) return "000000000000000.0000";
  return parseFloat(n).toFixed(4).padStart(20, "0");
}

/** Código del ítem a 7 dígitos, como en siesa-pos-sync (`padItem`). */
export function padItem(id) {
  return String(id).trim().padStart(7, "0");
}

/** `YYYY-MM-DD` → `AAAAMMDD`. */
function fechaSiesa(fecha) {
  return String(fecha).replace(/-/g, "");
}

/** Texto de la nota del documento (corto: SIESA la guarda en un campo limitado). */
export function notaBonificacion({ fecha, cantidad, referencia }) {
  return `Bonificacion chorizos ${fecha} ${referencia ? `${referencia} ` : ""}- ${cantidad} und`.slice(0, 150);
}

/** Referencia legible de la bonificación (rótulo en la nota y en pantalla; el conector no la lee). */
export function referenciaBonificacion(id) {
  return `BON${id}`;
}

/**
 * Arma el JSON del conector. No valida: `bloqueosBonificacion` lo hace antes.
 *
 * @param {{fecha: string, codigoCo: string, bodega: string, cantidad: number,
 *          costoUnitario: number, item: string, motivo: string, um: string,
 *          documento: {tipoDto, claseDto, concepto, unidadNegocio}, referencia?: string}} p
 */
export function construirPayloadBonificacion({
  fecha,
  codigoCo,
  bodega,
  cantidad,
  costoUnitario,
  item,
  motivo,
  um,
  documento,
  referencia,
}) {
  const nota = notaBonificacion({ fecha, cantidad, referencia });
  return {
    Documentos: [
      {
        TIPO_DTO: documento.tipoDto,
        "FECHA_DOCUMENTO=8 (AAAAMMDD)": fechaSiesa(fecha),
        CLASE_DTO: documento.claseDto,
        NOTA: nota,
        CONCEPTO: documento.concepto,
      },
    ],
    Movimientos: [
      {
        TIPO_DTO: documento.tipoDto,
        CONSECUTIVO: "0",
        NRO_REGISTRO: "1",
        BODEGA: bodega,
        CONCEPTO: documento.concepto,
        MOTIVO: motivo,
        CENTRO_OPERA_MOVIMIENTO: coMovimiento(codigoCo),
        UNIDAD_MEDIDA: um,
        CANTIDAD: formatDecimal(cantidad),
        ITEM: padItem(item),
        UNIDAD_NEGOCIO: documento.unidadNegocio,
        COSTO_PROMEDIO_UNITARIO: formatDecimal(costoUnitario),
      },
    ],
  };
}

/** Lo que impide mandar, dicho para una persona. `[]` si está todo. */
export function bloqueosBonificacion({ sede, cantidad }) {
  const bloqueos = [];
  if (!Number.isInteger(cantidad) || cantidad < 1) bloqueos.push("La cantidad debe ser un entero mayor que cero.");
  if (!String(sede?.bodega_siesa ?? "").trim()) {
    bloqueos.push(`La sede ${sede?.nombre ?? ""} no tiene bodega de SIESA configurada. Avisale al administrador.`.replace("  ", " "));
  }
  if (!coMovimiento(sede?.codigo_co)) {
    bloqueos.push(`La sede ${sede?.nombre ?? ""} no tiene centro de operación configurado. Avisale al administrador.`.replace("  ", " "));
  }
  return bloqueos;
}
