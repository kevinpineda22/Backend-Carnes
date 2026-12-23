import { supabase } from "../config/supabase.js";
import { createError } from "../middleware/errorHandler.js";
import { fallarSiFaltaMigracion } from "../shared/migraciones.js";
import { esViolacionUnica } from "../shared/aperturaProveedor.js";
import { ERRORES_GUARDAR_KIT, formatearKit } from "../shared/kits.js";

/* =============================================
   Kits (combos) y su composición (sql/056).

   Solo datos: guardar, leer y activar/desactivar. Lo que consumirá estas filas
   (las salidas de componentes en siesa-pos-sync) NO vive acá.

   Crear y editar pasan por la función SQL `carnes_kit_guardar`, que escribe el kit
   y reemplaza su composición COMPLETA en una sola transacción: un fallo a la mitad
   no deja el kit sin componentes. Un kit no se borra: se desactiva.
   ============================================= */

const TABLE = "carnes_kits";
const MIGRACIONES = ["sql/056_kits.sql", "sql/057_kits_costo_inicial.sql"];
const COLUMNAS_KIT =
  "id, codigo_item, descripcion, activo, costo_inicial, creado_por, actualizado_por, created_at, updated_at";
const COLUMNAS_COMPONENTE = "id, codigo_item, descripcion, unidad_medida, cantidad_base, cantidad_requerida, orden";
const SELECCION = `${COLUMNAS_KIT}, componentes:carnes_kit_componentes(${COLUMNAS_COMPONENTE})`;

function fallo(error, contexto) {
  return fallarSiFaltaMigracion(error, contexto, MIGRACIONES);
}

/**
 * Kits con sus componentes (por `orden`). `activo` true/false filtra; sin él salen todos.
 * Primero los activos, luego por descripción.
 */
export async function listar({ activo } = {}) {
  let consulta = supabase.from(TABLE).select(SELECCION);
  if (activo !== undefined) consulta = consulta.eq("activo", activo);
  const { data, error } = await consulta
    .order("activo", { ascending: false })
    .order("descripcion")
    .order("id");
  if (error) fallo(error, "Error al leer los kits");
  return (data || []).map(formatearKit);
}

/** Un kit con sus componentes. 404 si no existe. */
export async function obtener(id) {
  const { data, error } = await supabase.from(TABLE).select(SELECCION).eq("id", id).maybeSingle();
  if (error) fallo(error, "Error al leer el kit");
  if (!data) throw createError(404, "Kit no encontrado.", "KIT_NO_ENCONTRADO");
  return formatearKit(data);
}

/**
 * Crea (`id` null) o reemplaza (`id`) un kit con su composición completa.
 * 404 si no existe; 409 si ya hay un kit ACTIVO con ese ítem o un componente repetido.
 * @returns {Promise<object>} el kit guardado, con sus componentes
 */
export async function guardar(id, { por, ...datos }) {
  const { data, error } = await supabase.rpc("carnes_kit_guardar", {
    p_id: id ?? null,
    p_datos: { ...datos, por },
  });
  if (error) fallo(error, "No se pudo guardar el kit");
  if (data?.resultado !== "ok") {
    const e = ERRORES_GUARDAR_KIT[data?.resultado];
    if (!e) throw new Error(`No se pudo guardar el kit: resultado inesperado (${data?.resultado}).`);
    if (data?.detalle) console.warn(`⚠️ Kit rechazado por la base: ${data.detalle}`);
    throw createError(e.status, e.mensaje, e.codigo);
  }
  console.log(`🧩 Kit #${data.kit_id} (${datos.codigo_item}) ${id ? "editado" : "creado"} por ${por}: ${datos.componentes.length} componente(s)`);
  return obtener(data.kit_id);
}

/**
 * Activa o desactiva un kit. Desactivarlo detiene sus salidas automáticas. 404 si no existe;
 * 409 si se reactiva y otro kit activo ya usa ese ítem.
 */
export async function cambiarActivo(id, { activo, por }) {
  const { data, error } = await supabase
    .from(TABLE)
    .update({ activo, actualizado_por: por })
    .eq("id", id)
    .select("id")
    .maybeSingle();
  if (esViolacionUnica(error)) {
    throw createError(409, ERRORES_GUARDAR_KIT.kit_duplicado.mensaje, ERRORES_GUARDAR_KIT.kit_duplicado.codigo);
  }
  if (error) fallo(error, "No se pudo cambiar el estado del kit");
  if (!data) throw createError(404, "Kit no encontrado.", "KIT_NO_ENCONTRADO");
  console.log(`🧩 Kit #${id} ${activo ? "activado" : "desactivado"} por ${por}`);
  return obtener(id);
}

/**
 * Descripción de un ítem según el catálogo de SIESA ya sincronizado (sql/030), para autocompletar.
 * No llama a Connekta. `null` si el ítem no está en el catálogo (el usuario la escribe a mano).
 */
export async function descripcionDeItem(codigo) {
  // El catálogo de SIESA puede guardar el código con o sin ceros a la izquierda (7 dígitos): se prueban ambos.
  const candidatos = [...new Set([codigo, /^\d+$/.test(codigo) ? codigo.padStart(7, "0") : codigo])];
  const { data, error } = await supabase
    .from("carnes_items_grupo_impositivo")
    .select("codigo_item, descripcion_item")
    .in("codigo_item", candidatos);
  if (error) fallarSiFaltaMigracion(error, "Error al leer el catálogo de ítems", ["sql/030_grupos_impositivos.sql"]);
  const fila = (data || []).find((f) => f.codigo_item === codigo) || (data || [])[0];
  if (!fila) return null;
  // Siempre se devuelve el código normalizado (sin ceros), el que guarda el kit.
  return { codigo_item: codigo, descripcion_item: fila.descripcion_item ?? null };
}
