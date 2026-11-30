/**
 * Configuración de la bonificación de chorizos.
 *
 * El recibidor escanea el QR de la sede, escribe cuántas unidades llegaron y el
 * backend manda AL INSTANTE un CEI (ajuste de inventario, entrada) con motivo 04
 * al conector de transformaciones (ver `documentoTransformaciones()` en
 * `config/siesa.js`).
 *
 * Se lee por llamada y no al arrancar, igual que `config/siesa.js`: en Vercel las
 * variables se cambian sin redesplegar.
 */

const leer = (k) => String(process.env[k] ?? "").trim();

/** CHORIZO DE CERDO CERDELI CASERO X 6 UND. */
export const ITEM_BONIFICACION = "17053";
export const NOMBRE_ITEM_BONIFICACION = "CHORIZO DE CERDO CERDELI CASERO X 6 UND";
export const UNIDAD_MEDIDA_BONIFICACION = "UND";
/** Motivo del CEI en SIESA. El resto de la forma del documento es la de las transformaciones. */
export const MOTIVO_BONIFICACION = "04";

/** Tope de unidades por envío: un número tecleado de más no puede inflar el inventario. */
export const CANTIDAD_MIN = 1;
export const CANTIDAD_MAX = 500;

/** Costo unitario por defecto (COP por unidad). Se puede cambiar con `BONIFICACION_COSTO_UNITARIO`. */
export const COSTO_UNITARIO_DEFECTO = 6500;

/**
 * Espera máxima por la respuesta de SIESA. Es una petición desde un celular: tiene
 * que quedar debajo de la inicial de talleres (45 s). Un timeout NO es un error:
 * queda `sin_confirmar` y no se reintenta solo.
 */
export const TIMEOUT_BONIFICACION_MS = 40_000;

/**
 * Un `enviando` más viejo que esto está trabado (la función murió): el admin lo puede resolver.
 * 15 min: la función de Vercel puede vivir hasta `maxDuration` (300 s = 5 min) y el reclamo
 * es por `updated_at`; con 6 min un envío legítimo lento podía parecer abandonado. Se deja
 * margen sobre los 5 min para no resolver a mano algo que todavía puede terminar.
 */
export const ENVIANDO_ABANDONADO_MS = 15 * 60 * 1000;

/** Costo unitario efectivo: el de entorno si es un número positivo, si no el de defecto. */
export function costoUnitarioBonificacion() {
  const crudo = leer("BONIFICACION_COSTO_UNITARIO");
  const n = Number(crudo);
  return crudo && Number.isFinite(n) && n > 0 ? n : COSTO_UNITARIO_DEFECTO;
}
