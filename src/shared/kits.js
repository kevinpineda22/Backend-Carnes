/**
 * Reglas puras de los Kits (sql/056): un combo del POS armado con otros ítems.
 *
 * La composición replica la pantalla de kits de SIESA: por componente, ítem,
 * "cantidad base", unidad de medida y "cantidad requerida". Se guarda TAL CUAL se
 * digita y NO se calcula ninguna cantidad derivada: la fórmula (requerida / base o
 * solo requerida) la define el negocio y vive en el flujo que consuma esto.
 *
 * Módulo PURO (sin Supabase ni Express). El gemelo del frontend
 * (`Pagina-web_React/src/pages/Carnes/utils/kits.js`) repite estas reglas solo para
 * validar antes de enviar; el backend es la autoridad.
 */

export const UNIDADES_KIT = Object.freeze(["KL", "UND"]);

/** Decimales que admiten las columnas: NUMERIC(12,4) la base y NUMERIC(14,6) la requerida. */
export const DECIMALES_BASE = 4;
export const DECIMALES_REQUERIDA = 6;

/** Ambas columnas admiten 8 dígitos enteros: un valor igual o mayor a esto ya no cabe. */
export const LIMITE_CANTIDAD_KIT = 1e8;

export const MAX_COMPONENTES = 60;
export const LARGO_CODIGO_ITEM = 20;
export const LARGO_DESCRIPCION = 160;

/**
 * Código de ítem como lo guarda la base: texto recortado y SIN ceros a la
 * izquierda ("0018045" → "18045"). Un código con letras solo se recorta.
 * Devuelve "" si no queda nada utilizable ("", "000").
 */
export function normalizarCodigoItem(valor) {
  if (valor === null || valor === undefined) return "";
  const t = String(valor).trim();
  if (/^\d+$/.test(t)) return t.replace(/^0+/, "");
  return t;
}

/**
 * Interpreta una cantidad digitada: acepta coma o punto como separador decimal.
 * Si trae ambos solo vale el formato colombiano: puntos de miles con grupos de 3
 * dígitos y UNA coma decimal al final ("1.000,5" → 1000.5). "1,000.5" se rechaza:
 * leerlo como 1.0005 o 1000.5 según el caso sería adivinar.
 *
 * @returns {{ ok: true, valor: number, decimales: number } | { ok: false, mezcla?: boolean }}
 */
export function parsearCantidad(entrada) {
  if (typeof entrada === "number") {
    if (!Number.isFinite(entrada)) return { ok: false };
    // Un número con exponente ("1e-7") no se acepta: se rechaza por forma, no por valor.
    entrada = String(entrada);
  }
  if (typeof entrada !== "string") return { ok: false };
  let t = entrada.trim();
  if (!t) return { ok: false };
  if (t.includes(",") && t.includes(".")) {
    if (!/^\d{1,3}(\.\d{3})+,\d+$/.test(t)) return { ok: false, mezcla: true };
    t = t.replace(/\./g, "").replace(",", ".");
  } else {
    t = t.replace(",", ".");
  }
  if (!/^(\d+\.?\d*|\.\d+)$/.test(t)) return { ok: false };
  const valor = Number(t);
  if (!Number.isFinite(valor)) return { ok: false };
  const decimales = (t.split(".")[1] || "").replace(/0+$/, "").length;
  return { ok: true, valor, decimales };
}

/**
 * Valida una cantidad (> 0, con los decimales y el tope de su columna).
 *
 * @param {unknown} entrada
 * @param {{ decimales: number, etiqueta: string }} opciones
 * @returns {{ ok: true, valor: number } | { ok: false, mensaje: string }}
 */
export function validarCantidad(entrada, { decimales, etiqueta }) {
  if (entrada === null || entrada === undefined || (typeof entrada === "string" && !entrada.trim())) {
    return { ok: false, mensaje: `Falta la ${etiqueta}.` };
  }
  const r = parsearCantidad(entrada);
  if (!r.ok && r.mezcla) {
    return {
      ok: false,
      mensaje: `La ${etiqueta} no tiene un formato válido. Use punto para miles y coma para decimales (por ejemplo, 1.000,5).`,
    };
  }
  if (!r.ok) return { ok: false, mensaje: `La ${etiqueta} no es un número válido.` };
  if (r.valor <= 0) return { ok: false, mensaje: `La ${etiqueta} debe ser mayor que cero.` };
  if (r.valor >= LIMITE_CANTIDAD_KIT) return { ok: false, mensaje: `La ${etiqueta} es demasiado grande.` };
  if (r.decimales > decimales) {
    return { ok: false, mensaje: `La ${etiqueta} admite hasta ${decimales} decimales.` };
  }
  return { ok: true, valor: r.valor };
}

export const validarCantidadBase = (entrada) =>
  validarCantidad(entrada, { decimales: DECIMALES_BASE, etiqueta: "cantidad base" });

export const validarCantidadRequerida = (entrada) =>
  validarCantidad(entrada, { decimales: DECIMALES_REQUERIDA, etiqueta: "cantidad requerida" });

/** Una fila de la base (con `componentes` embebidos) → la forma que ve el cliente, componentes por `orden`. */
export function formatearKit(fila) {
  if (!fila) return null;
  const { componentes, ...kit } = fila;
  const lista = [...(componentes || [])]
    .sort((a, b) => (a.orden ?? 0) - (b.orden ?? 0) || (a.id ?? 0) - (b.id ?? 0))
    .map((c) => ({
      id: c.id,
      codigo_item: c.codigo_item,
      descripcion: c.descripcion ?? null,
      unidad_medida: c.unidad_medida,
      cantidad_base: Number(c.cantidad_base),
      cantidad_requerida: Number(c.cantidad_requerida),
      orden: c.orden,
    }));
  return { ...kit, componentes: lista, total_componentes: lista.length };
}

/** Mensajes para los resultados de `carnes_kit_guardar`. */
export const ERRORES_GUARDAR_KIT = Object.freeze({
  no_encontrado: { status: 404, mensaje: "Kit no encontrado.", codigo: "KIT_NO_ENCONTRADO" },
  kit_duplicado: {
    status: 409,
    mensaje: "Ya existe un kit activo con ese ítem.",
    codigo: "KIT_YA_EXISTE",
  },
  componente_duplicado: {
    status: 409,
    mensaje: "Un ítem no puede repetirse como componente del mismo kit.",
    codigo: "COMPONENTE_REPETIDO",
  },
  kit_circular: {
    status: 400,
    mensaje: "Un kit no puede contenerse a sí mismo como componente.",
    codigo: "KIT_CIRCULAR",
  },
  datos_invalidos: { status: 400, mensaje: "Los datos del kit no son válidos.", codigo: "KIT_DATOS_INVALIDOS" },
});
