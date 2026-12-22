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

/** Producto por defecto: los clientes viejos no mandan `producto` y siempre fueron chorizos. */
export const PRODUCTO_DEFECTO = "chorizo";

/**
 * Catálogo de productos que se pueden bonificar.
 *
 *   · `item`      código SIESA sin relleno (el payload lo rellena a 7 con `padItem`).
 *   · `um`        unidad de medida del movimiento.
 *   · `entero`    true = unidades enteras; false = admite decimales (hasta `decimales`).
 *   · `min/max`   rango de la cantidad por envío.
 *   · `costo`     "fijo" = `costoUnitarioBonificacion()`; "siesa" = costo promedio de la
 *                 consulta de inventario de Connekta, por la bodega de la sede.
 *   · `nota`      textos de la nota del documento (sin tildes, como el resto de la nota).
 */
export const PRODUCTOS_BONIFICACION = Object.freeze({
  chorizo: Object.freeze({
    clave: "chorizo",
    item: ITEM_BONIFICACION,
    nombre: NOMBRE_ITEM_BONIFICACION,
    um: UNIDAD_MEDIDA_BONIFICACION,
    entero: true,
    decimales: 0,
    min: CANTIDAD_MIN,
    max: CANTIDAD_MAX,
    costo: "fijo",
    nota: Object.freeze({ nombre: "chorizos", unidad: "und" }),
  }),
  jamonada: Object.freeze({
    clave: "jamonada",
    item: "15238",
    nombre: "JAMONADA KILO",
    um: "KL",
    entero: false,
    decimales: 3,
    min: 0.001,
    max: 200,
    costo: "siesa",
    nota: Object.freeze({ nombre: "jamonada", unidad: "kg" }),
  }),
});

export const CLAVES_PRODUCTO_BONIFICACION = Object.keys(PRODUCTOS_BONIFICACION);

/** El producto del catálogo, o `undefined` si la clave no existe. Sin clave → el de defecto. */
export function productoBonificacion(clave) {
  const k = clave === undefined || clave === null || clave === "" ? PRODUCTO_DEFECTO : String(clave);
  return Object.hasOwn(PRODUCTOS_BONIFICACION, k) ? PRODUCTOS_BONIFICACION[k] : undefined;
}

/** Producto de una fila ya guardada (por su código de ítem). Ítem desconocido → `undefined`. */
export function productoPorItem(item) {
  const i = String(item ?? "").trim();
  return Object.values(PRODUCTOS_BONIFICACION).find((p) => p.item === i);
}

/**
 * Consulta de Connekta con el inventario y el costo promedio por bodega (la misma que usan
 * los flujos de transformaciones de siesa-pos-sync). Se puede cambiar por entorno sin redesplegar.
 */
export const CONSULTA_COSTO_DEFECTO = "merkahorro_items_inventario_costo_dev_transformaciones";
export function consultaCostoBonificacion() {
  return leer("BONIFICACION_CONSULTA_COSTO") || CONSULTA_COSTO_DEFECTO;
}

/** Columnas de esa consulta. */
export const COLUMNAS_COSTO = Object.freeze({ bodega: "IdBodega", item: "CodigoItem", costo: "CostoPromUnitInst" });

/** Filas por página al leer el inventario (Connekta acepta hasta 1000; son ~1200 filas en total). */
export const TAM_PAGINA_COSTO = 1000;

/**
 * Presupuesto para leer el costo en Connekta, antes de mandar el CEI (ms). Sumado al envío a SIESA
 * (`TIMEOUT_BONIFICACION_MS`, 40 s) tiene que quedar debajo del timeout del cliente (55 s).
 */
export const PRESUPUESTO_COSTO_MS = 10_000;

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
