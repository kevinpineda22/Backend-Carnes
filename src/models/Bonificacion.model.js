import { supabase } from "../config/supabase.js";
import { createError } from "../middleware/errorHandler.js";
import { esViolacionUnica } from "../shared/aperturaProveedor.js";
import { ESTADOS_BONIFICACION as E } from "../shared/bonificacion.js";
import { ENVIANDO_ABANDONADO_MS, productoPorItem } from "../config/bonificacion.js";

const TABLE = "carnes_bonificaciones";
const COLUMNAS =
  "id, idempotency_key, sede_id, bodega_siesa, codigo_co, item, cantidad, costo_unitario, " +
  "fecha_documento, recibido_por, estado, referencia, error, enviado_at, resuelto_por, resuelto_at, " +
  "created_at, updated_at";

function fallo(error, contexto) {
  throw new Error(`${contexto}: ${error.message}`);
}

/** La sede con la bodega de SIESA (`verificarQr` no la trae). */
export async function leerSede(id) {
  const { data, error } = await supabase
    .from("carnes_sedes")
    .select("id, nombre, codigo_co, bodega_siesa")
    .eq("id", id)
    .maybeSingle();
  if (error) fallo(error, "Error al leer la sede");
  return data;
}

/** Error 409 cuando la sede ya tiene una bonificación del ítem pendiente de confirmar en SIESA. */
export function errorBonificacionPendiente() {
  return createError(
    409,
    "Hay una bonificación de esta sede pendiente de confirmar en SIESA. Pida al administrador que la resuelva antes de registrar otra.",
    "BONIFICACION_PENDIENTE",
  );
}

/**
 * ¿La sede ya tiene una bonificación de ese ítem pendiente en SIESA (`enviando` o `sin_confirmar`)?
 * Es solo una revisión temprana para no consultar el costo en vano: la autoridad es el índice
 * parcial `uq_carnes_bonificaciones_pendiente`, que sigue resolviendo la carrera al insertar.
 */
export async function hayPendiente(sedeId, item) {
  const { data, error } = await supabase
    .from(TABLE)
    .select("id")
    .eq("sede_id", sedeId)
    .eq("item", item)
    .in("estado", [E.ENVIANDO, E.SIN_CONFIRMAR])
    .limit(1);
  if (error) fallo(error, "Error al revisar bonificaciones pendientes");
  return (data || []).length > 0;
}

export async function buscarPorClave(clave) {
  const { data, error } = await supabase
    .from(TABLE)
    .select(COLUMNAS)
    .eq("idempotency_key", clave)
    .maybeSingle();
  if (error) fallo(error, "Error al leer la bonificación");
  return data;
}

/**
 * Reserva la fila. La clave de idempotencia es UNIQUE: si ya existía, devuelve la
 * existente con `creada: false` (doble toque o reintento) en vez de crear otra.
 *
 * @returns {Promise<{fila: object, creada: boolean}>}
 */
export async function insertar(fila) {
  const { data, error } = await supabase.from(TABLE).insert(fila).select(COLUMNAS).single();
  if (esViolacionUnica(error)) {
    const existente = await buscarPorClave(fila.idempotency_key);
    // Sin fila con esa clave: chocó el índice parcial (sede + ítem con una pendiente en SIESA).
    if (!existente) throw errorBonificacionPendiente();
    return { fila: existente, creada: false };
  }
  if (error) fallo(error, "Error al registrar la bonificación");
  return { fila: data, creada: true };
}

/**
 * Pasa de `desde` a `enviando` de forma atómica. `null` si otra petición ganó la
 * carrera (o el estado ya no es reintentable).
 */
export async function reclamar(id, desde) {
  const { data, error } = await supabase
    .from(TABLE)
    .update({ estado: E.ENVIANDO, error: null })
    .eq("id", id)
    .in("estado", desde)
    .select(COLUMNAS)
    .maybeSingle();
  // Volver a `enviando` choca con el índice parcial si la sede ya tiene otra pendiente.
  if (esViolacionUnica(error)) throw errorBonificacionPendiente();
  if (error) fallo(error, "Error al reservar el envío");
  return data;
}

/** Guarda el resultado del envío. */
export async function finalizar(id, cambios) {
  const { data, error } = await supabase
    .from(TABLE)
    .update(cambios)
    .eq("id", id)
    .select(COLUMNAS)
    .single();
  if (error) fallo(error, "Error al guardar el resultado");
  return data;
}

/** Las más recientes primero (admin). */
export async function listar({ limite = 100, estado } = {}) {
  let q = supabase
    .from(TABLE)
    .select(`${COLUMNAS}, sede:carnes_sedes(nombre)`)
    .order("created_at", { ascending: false })
    .limit(limite);
  if (estado) q = q.eq("estado", estado);
  const { data, error } = await q;
  if (error) fallo(error, "Error al listar las bonificaciones");
  // Producto y unidad salen del catálogo por el código de ítem (la tabla solo guarda el ítem).
  return (data || []).map((f) => {
    const p = productoPorItem(f.item);
    return { ...f, producto: p?.clave ?? null, producto_nombre: p?.nombre ?? f.item, unidad: p?.um ?? null };
  });
}

/**
 * Resolución manual del admin de lo que quedó sin confirmar (o trabado en
 * `enviando`): `ok` = lo verificó en SIESA; `no_llego` = verificó que no se creó.
 * El UPDATE es condicional al estado, así que dos admins no se pisan.
 */
export async function resolver(id, { resultado, por, referencia }) {
  const limite = new Date(Date.now() - ENVIANDO_ABANDONADO_MS).toISOString();
  const cambios = {
    estado: resultado === "ok" ? E.OK : E.NO_LLEGO,
    resuelto_por: por ?? null,
    resuelto_at: new Date().toISOString(),
    error: null,
  };
  if (resultado === "ok" && referencia) cambios.referencia = referencia;

  // sin_confirmar, o enviando abandonado (la función murió sin guardar el resultado).
  const { data, error } = await supabase
    .from(TABLE)
    .update(cambios)
    .eq("id", id)
    .or(`estado.eq.${E.SIN_CONFIRMAR},and(estado.eq.${E.ENVIANDO},updated_at.lt.${limite})`)
    .select(COLUMNAS)
    .maybeSingle();
  if (error) fallo(error, "Error al resolver la bonificación");
  if (data) return data;

  const { data: actual, error: e2 } = await supabase.from(TABLE).select("id, estado").eq("id", id).maybeSingle();
  if (e2) fallo(e2, "Error al leer la bonificación");
  if (!actual) throw createError(404, "Bonificación no encontrada.");
  throw createError(
    409,
    `Esta bonificación está en estado "${actual.estado}": solo se resuelven las que quedaron sin confirmar.`,
    "BONIFICACION_NO_RESOLVIBLE",
  );
}
