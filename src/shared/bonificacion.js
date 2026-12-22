/**
 * Bonificación (chorizos y jamonada): reglas puras (sin Supabase, sin red).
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
import { COLUMNAS_COSTO, PRODUCTOS_BONIFICACION, productoBonificacion } from "../config/bonificacion.js";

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

/** Cantidad como texto para la nota y los mensajes: sin ceros de más ("2.5", "12"). */
export function textoCantidad(cantidad) {
  const n = Number(cantidad);
  return Number.isFinite(n) ? String(Number(n.toFixed(3))) : String(cantidad);
}

/** Texto de la nota del documento (corto: SIESA la guarda en un campo limitado). */
export function notaBonificacion({ fecha, cantidad, referencia, producto = PRODUCTOS_BONIFICACION.chorizo }) {
  const { nombre, unidad } = producto.nota;
  return `Bonificacion ${nombre} ${fecha} ${referencia ? `${referencia} ` : ""}- ${textoCantidad(cantidad)} ${unidad}`.slice(0, 150);
}

/**
 * Por qué la cantidad no sirve para ese producto, dicho para una persona; `null` si sirve.
 * Enteros para el chorizo; para la jamonada, kilos con hasta 3 decimales y mayor que cero.
 */
export function mensajeCantidad(producto, cantidad) {
  const p = typeof producto === "string" ? productoBonificacion(producto) : producto;
  if (!p) return "El producto no es válido.";
  if (typeof cantidad !== "number" || !Number.isFinite(cantidad)) return "Escribí la cantidad.";
  if (p.entero) {
    if (!Number.isInteger(cantidad) || cantidad < p.min || cantidad > p.max) {
      return `La cantidad debe ser un entero entre ${p.min} y ${p.max}.`;
    }
    return null;
  }
  const escala = 10 ** p.decimales;
  const enEscala = cantidad * escala;
  if (cantidad < p.min || cantidad > p.max || Math.abs(enEscala - Math.round(enEscala)) > 1e-6) {
    return `La cantidad debe estar entre ${p.min} y ${p.max} ${p.nota.unidad}, con hasta ${p.decimales} decimales.`;
  }
  return null;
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
  producto,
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
  const nota = notaBonificacion({ fecha, cantidad, referencia, producto });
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
export function bloqueosBonificacion({ sede, cantidad, producto = PRODUCTOS_BONIFICACION.chorizo }) {
  const bloqueos = [];
  const msg = mensajeCantidad(producto, cantidad);
  if (msg) bloqueos.push(msg);
  if (!String(sede?.bodega_siesa ?? "").trim()) {
    bloqueos.push(`La sede ${sede?.nombre ?? ""} no tiene bodega de SIESA configurada. Avisale al administrador.`.replace("  ", " "));
  }
  if (!coMovimiento(sede?.codigo_co)) {
    bloqueos.push(`La sede ${sede?.nombre ?? ""} no tiene centro de operación configurado. Avisale al administrador.`.replace("  ", " "));
  }
  return bloqueos;
}

// ─── Costo promedio de SIESA ───────────────────────────────────────────────

/** '0015238', 15238 y ' 15238 ' → 15238. Lo que no sea un entero no negativo → `null`. */
export function itemComoEntero(valor) {
  const t = String(valor ?? "").trim();
  return /^\d+$/.test(t) ? Number(t) : null;
}

const bodegaNorm = (v) => String(v ?? "").trim().toUpperCase();

/** Misma bodega: igual como texto o, si ambas son solo dígitos, igual como número ("501" = "00501"). */
function mismaBodega(a, b) {
  const x = bodegaNorm(a);
  const y = bodegaNorm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  return /^\d+$/.test(x) && /^\d+$/.test(y) && Number(x) === Number(y);
}

/**
 * Costo promedio unitario del ítem en la bodega, a partir de las filas de la consulta de
 * inventario de Connekta. SIN respaldo: si no hay fila, si hay varias con costos distintos
 * o si el costo no es mayor que cero, no hay costo y el envío se bloquea.
 *
 * El ítem se compara como entero (llega como 15238 o "0015238") y la bodega como texto.
 *
 * @returns {{ok: true, costo: number, filas: number} | {ok: false, motivo: "sin_fila"|"ambiguo"|"invalido", mensaje: string}}
 */
export function costoPromedioDeInventario(filas, { bodega, item }) {
  const itemBuscado = itemComoEntero(item);
  const bodegaBuscada = bodegaNorm(bodega);
  const propias = (Array.isArray(filas) ? filas : []).filter(
    (f) => f && mismaBodega(f[COLUMNAS_COSTO.bodega], bodegaBuscada) && itemComoEntero(f[COLUMNAS_COSTO.item]) === itemBuscado,
  );
  if (!propias.length) {
    return {
      ok: false,
      motivo: "sin_fila",
      mensaje: `SIESA no tiene costo promedio del ítem ${item} en la bodega ${bodega}. No se puede registrar la bonificación; avisale al administrador.`,
    };
  }
  const costos = propias.map((f) => {
    const crudo = f[COLUMNAS_COSTO.costo];
    return crudo === null || crudo === undefined || String(crudo).trim() === "" ? NaN : Number(crudo);
  });
  if (new Set(costos.map((c) => String(c))).size > 1) {
    return {
      ok: false,
      motivo: "ambiguo",
      filasConflicto: propias,
      mensaje: `SIESA devolvió costos promedio distintos del ítem ${item} en la bodega ${bodega}. No se puede registrar la bonificación; avisale al administrador.`,
    };
  }
  const costo = Math.round(costos[0] * 100) / 100;
  if (!Number.isFinite(costo) || costo <= 0) {
    return {
      ok: false,
      motivo: "invalido",
      mensaje: `El costo promedio del ítem ${item} en la bodega ${bodega} es cero o no es válido en SIESA. No se puede registrar la bonificación; avisale al administrador.`,
    };
  }
  return { ok: true, costo, filas: propias.length };
}
