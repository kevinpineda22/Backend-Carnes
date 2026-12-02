/**
 * Recepción de talleres "solo vísceras" (sql/049): a una sede de res llegaron solo las vísceras y el taller
 * (los cortes) llega en otra entrega. Regla pura de cierre: sin Supabase ni Express.
 *
 * @param {{especie: string, items?: Array<{tipo: string, cantidad: *}>}} recepcion
 * @returns {string|null} el problema que impide cerrarla, o `null`
 */
export function validarSoloVisceras(recepcion) {
  if (recepcion?.especie !== "res") return "Solo las recepciones de res pueden ser de solo vísceras.";
  const items = recepcion.items ?? [];
  if (items.some((i) => i.tipo !== "vicera" && Number(i.cantidad) > 0)) {
    return "Una recepción de solo vísceras no lleva cortes: deje los cortes en 0 o quite la marca de solo vísceras.";
  }
  if (!items.some((i) => i.tipo === "vicera" && Number(i.cantidad) > 0)) {
    return "Digite las vísceras que llegaron antes de cerrar.";
  }
  return null;
}
