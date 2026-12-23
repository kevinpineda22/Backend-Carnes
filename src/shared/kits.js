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

/** costo_inicial es NUMERIC(14,2): hasta 2 decimales y 12 dígitos enteros. */
export const DECIMALES_COSTO_INICIAL = 2;
export const LIMITE_COSTO_INICIAL = 1e12;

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
 * Interpreta un monto en pesos (COP) digitado. Acepta "70000", "70.000", "$ 70.000,50", "70,5" y "70.5".
 * Reglas (formato colombiano): el punto seguido de EXACTAMENTE 3 dígitos es separador de miles ("70.000" = 70000;
 * un monto admite 2 decimales, así que un punto con 3 dígitos nunca es decimal); la coma es el decimal. Si trae
 * ambos solo vale "1.000,5" (puntos de miles y una coma decimal al final); "1,000.5" se rechaza.
 *
 * @returns {{ ok: true, valor: number, decimales: number } | { ok: false, mezcla?: boolean }}
 */
export function parsearMoneda(entrada) {
  // Un número JS se toma tal cual: no hay heurística de miles (12.345 es 12.345).
  if (typeof entrada === "number") {
    if (!Number.isFinite(entrada)) return { ok: false };
    const texto = String(entrada);
    if (/e/i.test(texto)) return { ok: false };
    return { ok: true, valor: entrada, decimales: (texto.split(".")[1] || "").replace(/0+$/, "").length };
  }
  if (typeof entrada !== "string") return { ok: false };
  let t = entrada.trim().replace(/^\$\s*/, "").replace(/\s+/g, "");
  if (!t) return { ok: false };
  if (t.includes(",") && t.includes(".")) {
    if (!/^[1-9]\d{0,2}(\.\d{3})+,\d+$/.test(t)) return { ok: false, mezcla: true };
    t = t.replace(/\./g, "").replace(",", ".");
  } else if (/^[1-9]\d{0,2}(\.\d{3})+$/.test(t)) {
    t = t.replace(/\./g, "");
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
 * Valida el costo inicial de un kit (COP). Es OPCIONAL: vacío / null = sin costo inicial ({ ok: true, valor: null }).
 * Con valor debe ser > 0, con hasta 2 decimales y caber en NUMERIC(14,2).
 *
 * @param {unknown} entrada
 * @returns {{ ok: true, valor: number | null } | { ok: false, mensaje: string }}
 */
export function validarCostoInicial(entrada) {
  if (entrada === null || entrada === undefined || (typeof entrada === "string" && !entrada.trim())) {
    return { ok: true, valor: null };
  }
  const r = parsearMoneda(entrada);
  if (!r.ok && r.mezcla) {
    return {
      ok: false,
      mensaje: "El costo inicial no tiene un formato válido. Use punto para miles y coma para decimales (por ejemplo, 70.000,50).",
    };
  }
  if (!r.ok) return { ok: false, mensaje: "El costo inicial no es un valor válido." };
  if (r.valor <= 0) return { ok: false, mensaje: "El costo inicial debe ser mayor que cero." };
  if (r.valor >= LIMITE_COSTO_INICIAL) return { ok: false, mensaje: "El costo inicial es demasiado grande." };
  if (r.decimales > DECIMALES_COSTO_INICIAL) {
    return { ok: false, mensaje: `El costo inicial admite hasta ${DECIMALES_COSTO_INICIAL} decimales.` };
  }
  return { ok: true, valor: r.valor };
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
  const { componentes, costo_inicial, ...kit } = fila;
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
  // NUMERIC llega como texto desde PostgREST según el cliente: siempre número o null.
  const costo = costo_inicial === null || costo_inicial === undefined ? null : Number(costo_inicial);
  return {
    ...kit,
    costo_inicial: Number.isFinite(costo) ? costo : null,
    componentes: lista,
    total_componentes: lista.length,
  };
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
