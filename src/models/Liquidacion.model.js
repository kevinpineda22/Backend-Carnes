import { supabase } from "../config/supabase.js";
import { createError } from "../middleware/errorHandler.js";
import {
  consolidarLiquidacion,
  puedeCerrarCosteo,
} from "../shared/consolidado.js";
import { ESTADOS } from "../shared/estados.js";
import { hoyBogota } from "../shared/fechaBogota.js";
import { calcularValorGasto } from "../shared/gastos.js";
import {
  CONCEPTO_RETOMAS,
  ORIGEN_RETOMAS,
  armarFilasRetomas,
  motivoBonificacionBloqueada,
  totalKilosRetomas,
  totalRetomas,
  validarFilasRetomas,
} from "../shared/retomasLiquidacion.js";
import * as PlantillaModel from "./Plantilla.model.js";
import { preliquidacionIdsDeRecepciones } from "./PreliquidacionGuardas.model.js";
import {
  fallarSiFaltaMigracion,
  esMigracionFaltante,
} from "../shared/migraciones.js";
import { COLUMNAS_RECEPCION } from "../shared/recepcionColumnas.js";
import {
  armarSedesFaltantes,
  ventanaBusqueda,
} from "../shared/sedesFaltantes.js";

const TABLE = "carnes_liquidaciones";
const TABLE_GASTOS = "carnes_liquidacion_gastos";
const TABLE_PAGOS = "carnes_liquidacion_pagos";
const TABLE_RECEPCIONES = "carnes_recepciones";
const TABLE_ITEMS = "carnes_recepcion_items";
const TABLE_RETOMAS = "carnes_liquidacion_retomas";

const MIGRACION_RETOMAS = "sql/024_retomas_liquidacion.sql";

export const ESTADOS_LIQUIDACION = {
  ABIERTA: "Abierta",
  COSTEADA: "Costeada",
  CERRADA: "Cerrada",
};

// ─── Lectura ───────────────────────────────────────────────────────────────

/** Cabecera + gastos + recepciones con sus renglones. Todo lo que necesita el costeo. */
export async function obtener(id) {
  const { data: cabecera, error } = await supabase
    .from(TABLE)
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(`Error al leer la liquidación: ${error.message}`);
  if (!cabecera) throw createError(404, "Liquidación no encontrada.");

  const { data: gastos, error: errorGastos } = await supabase
    .from(TABLE_GASTOS)
    .select("*")
    .eq("liquidacion_id", id)
    .order("id");
  if (errorGastos)
    throw new Error(`Error al leer los gastos: ${errorGastos.message}`);

  // Los pagos pueden no existir todavía (migración 008 sin correr): se degrada
  // a lista vacía en vez de tumbar la pantalla entera de la liquidación.
  const { data: pagos, error: errorPagos } = await supabase
    .from(TABLE_PAGOS)
    .select("*")
    .eq("liquidacion_id", id)
    .order("orden")
    .order("id");
  if (errorPagos && !esMigracionFaltante(errorPagos)) {
    throw new Error(`Error al leer los pagos: ${errorPagos.message}`);
  }

  const { data: recepciones, error: errorRec } = await supabase
    .from(TABLE_RECEPCIONES)
    .select(`${COLUMNAS_RECEPCION}, sede:carnes_sedes ( id, codigo_co, nombre )`)
    .eq("liquidacion_id", id)
    .order("id");
  if (errorRec)
    throw new Error(`Error al leer las recepciones: ${errorRec.message}`);

  // Los renglones de TODAS las recepciones en UNA consulta, no una por sede: son
  // nueve sedes por 38 ítems, y nueve viajes extra por cada vez que el admin
  // abre la pantalla se notan.
  const ids = (recepciones || []).map((r) => r.id);
  let items = [];
  if (ids.length) {
    const { data, error: errorItems } = await supabase
      .from(TABLE_ITEMS)
      .select("*")
      .in("recepcion_id", ids)
      .order("orden")
      .order("id");
    if (errorItems)
      throw new Error(`Error al leer los renglones: ${errorItems.message}`);
    items = data || [];
  }

  const porRecepcion = new Map(ids.map((i) => [i, []]));
  for (const item of items) porRecepcion.get(item.recepcion_id)?.push(item);

  return {
    ...cabecera,
    // Solo cerdo: dice si el gasto «Retomas» lo deriva el panel de retomas (fila
    // con `origen = 'retomas'`), para que el front lo bloquee en la grilla. En res
    // la clave ni existe: su payload queda exactamente como estaba.
    ...(cabecera.especie === "cerdo" && {
      usa_retomas: (gastos || []).some((g) => g.origen === ORIGEN_RETOMAS),
    }),
    gastos: gastos || [],
    pagos: pagos || [],
    recepciones: (recepciones || []).map((r) => ({
      ...r,
      items: porRecepcion.get(r.id) || [],
    })),
  };
}

export async function listar({
  especie,
  estado,
  desde,
  hasta,
  limite = 100,
} = {}) {
  let q = supabase
    .from(TABLE)
    .select("*")
    .order("fecha", { ascending: false })
    .order("id", { ascending: false })
    .limit(Math.min(Number(limite) || 100, 500));

  if (especie) q = q.eq("especie", especie);
  if (estado) q = q.eq("estado", estado);
  if (desde) q = q.gte("fecha", desde);
  if (hasta) q = q.lte("fecha", hasta);

  const { data, error } = await q;
  if (error) throw new Error(`Error al listar liquidaciones: ${error.message}`);
  return data || [];
}

// ─── Cabecera ──────────────────────────────────────────────────────────────

export async function crear({
  especie,
  fecha,
  proveedor,
  viceras_bonificacion = false,
}) {
  const { data, error } = await supabase
    .from(TABLE)
    .insert({
      especie,
      fecha: fecha || hoyBogota(),
      proveedor,
      viceras_bonificacion,
      estado: ESTADOS_LIQUIDACION.ABIERTA,
    })
    .select("*")
    .single();
  if (error) throw new Error(`Error al crear la liquidación: ${error.message}`);
  return data;
}

/**
 * Falla si la liquidación ya no admite cambios.
 *
 * `Costeada` SÍ admite: el admin corrige un gasto y vuelve a costear, que es el
 * caso normal, no la excepción. `Cerrada` no: ya se subió a SIESA.
 */
async function exigirEditable(id) {
  const { data, error } = await supabase
    .from(TABLE)
    .select("id, estado, especie, viceras_bonificacion")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(`Error al leer la liquidación: ${error.message}`);
  if (!data) throw createError(404, "Liquidación no encontrada.");

  if (data.estado === ESTADOS_LIQUIDACION.CERRADA) {
    throw createError(
      409,
      "La liquidación está cerrada: ya se subió a SIESA y no se puede modificar.",
    );
  }
  return data;
}

export async function actualizar(id, cambios) {
  const liquidacion = await exigirEditable(id);

  // Encender la bonificación en un cerdo con el gasto de retomas derivado resta las
  // retomas dos veces. Solo se consulta si de verdad se intenta encender.
  if (liquidacion.especie === "cerdo" && cambios.viceras_bonificacion === true) {
    const motivo = motivoBonificacionBloqueada({
      especie: liquidacion.especie,
      encender: true,
      tieneGastoDerivado: (await idsGastosDerivados(id)).length > 0,
    });
    if (motivo) throw createError(409, motivo);
  }

  const permitidas = [
    "fecha",
    "proveedor",
    "viceras_bonificacion",
    "observaciones",
  ];
  const limpio = {};
  for (const c of permitidas)
    if (cambios[c] !== undefined) limpio[c] = cambios[c];

  if (Object.keys(limpio).length === 0) {
    throw createError(400, "No hay campos válidos para actualizar.");
  }

  const { data, error } = await supabase
    .from(TABLE)
    .update(limpio)
    .eq("id", id)
    .select("*")
    .maybeSingle();
  if (error)
    throw new Error(`Error al actualizar la liquidación: ${error.message}`);
  return data;
}

// ─── Gastos ────────────────────────────────────────────────────────────────

/**
 * Guarda la grilla de gastos completa.
 *
 * Mismo orden que `Plantilla.guardarLote` y por la misma razón: primero se
 * escribe lo que debe existir y recién después se borra lo que el admin sacó. Sin
 * transacción, un corte en el medio deja gastos de más —visibles y corregibles—
 * en vez de gastos de menos, que abaratan el costo de cada corte sin que nada lo
 * diga.
 *
 * `concepto` y `signo` se COPIAN del catálogo a la fila. Si mañana alguien
 * cambia el signo de "Retomas Desposte", una liquidación vieja tiene que seguir
 * sumando lo que sumó el día que se cerró.
 *
 * `peso` y `precio_kilo` son opcionales. Cuando llegan los dos cargados, acá —
 * y no en el navegador — se recalcula `valor = peso × precio_kilo` con
 * `calcularValorGasto` (ver `shared/gastos.js`): el cliente no es una fuente
 * confiable para el número que después arma el costeo. Si falta cualquiera de
 * los dos, `valor` es el que tipeó el admin, igual que siempre.
 */
export async function guardarGastos(id, filasRecibidas = []) {
  const liquidacion = await exigirEditable(id);

  // La fila de «Retomas» que deriva el panel de retomas (cerdo) NO se edita ni se
  // borra desde esta grilla: se ignora lo que llegue de ella —aunque el cliente la
  // mande con otro valor— y se la protege del borrado de más abajo. Solo cerdo:
  // en res no se consulta nada y el flujo es el de siempre.
  const derivadas =
    liquidacion.especie === "cerdo" ? await idsGastosDerivados(id) : [];
  const idsDerivados = new Set(derivadas.map(String));
  await exigirSinRetomasDuplicada(id, filasRecibidas, idsDerivados);
  const filas = filasRecibidas.filter((f) => !f.id || !idsDerivados.has(String(f.id)));

  const nuevas = filas.filter((f) => !f.id);
  const existentes = filas.filter((f) => f.id);

  const fila = (f) => ({
    liquidacion_id: id,
    concepto_id: f.concepto_id ?? null,
    concepto: f.concepto,
    signo: f.signo === -1 ? -1 : 1,
    peso: f.peso ?? null,
    precio_kilo: f.precio_kilo ?? null,
    valor: calcularValorGasto(f),
    observaciones: f.observaciones ?? null,
  });

  // `select("id")` NO es decorativo: los ids de las filas recién creadas TIENEN
  // que entrar en `conservados`. Sin eso, el borrado de abajo —que elimina todo
  // lo que no vino en el envío— se lleva puesto lo que se acaba de insertar, y
  // el primer guardado (donde TODAS las filas son nuevas) deja la liquidación
  // sin un solo gasto. Respondía 200 y el total daba 0.
  const idsNuevos = [];
  if (nuevas.length) {
    const { data, error } = await supabase
      .from(TABLE_GASTOS)
      .insert(nuevas.map(fila))
      .select("id");
    if (error) throw new Error(`Error al crear gastos: ${error.message}`);
    idsNuevos.push(...(data || []).map((f) => f.id));
  }

  for (const f of existentes) {
    const { error } = await supabase
      .from(TABLE_GASTOS)
      .update(fila(f))
      .eq("id", f.id);
    if (error)
      throw new Error(
        `Error al actualizar el gasto #${f.id}: ${error.message}`,
      );
  }

  const conservados = [...existentes.map((f) => f.id), ...idsNuevos, ...derivadas];
  let q = supabase.from(TABLE_GASTOS).delete().eq("liquidacion_id", id);
  if (conservados.length) q = q.not("id", "in", `(${conservados.join(",")})`);

  const { error: errorBorra } = await q;
  if (errorBorra)
    throw new Error(`Error al borrar gastos: ${errorBorra.message}`);

  return obtener(id);
}

/**
 * Ids de las filas de gasto que deriva el panel de retomas (`origen = 'retomas'`).
 *
 * Tolera que sql/024 no haya corrido (la columna `origen` no existe): sin la
 * migración no puede haber filas derivadas, y guardar la grilla tiene que seguir
 * funcionando.
 */
async function idsGastosDerivados(id) {
  const { data, error } = await supabase
    .from(TABLE_GASTOS)
    .select("id")
    .eq("liquidacion_id", id)
    .eq("origen", ORIGEN_RETOMAS);
  if (error) {
    // Solo "falta la columna origen" cuenta como migración pendiente. Un error
    // opaco NO: devolver [] acá dejaría que guardarGastos borre la fila derivada.
    const faltaOrigen =
      error.code === "42703" || /column.*origen/i.test(String(error.message || ""));
    if (faltaOrigen) return [];
    throw new Error(`Error al leer los gastos derivados: ${error.message}`);
  }
  return (data || []).map((g) => g.id);
}

/**
 * Con el gasto «Retomas» derivado del panel, la grilla no puede sumar OTRA fila
 * «Retomas»: restaría las retomas dos veces. 409 claro en vez de descartarla en
 * silencio.
 */
async function exigirSinRetomasDuplicada(id, filas, idsDerivados) {
  if (idsDerivados.size === 0) return;
  const { data, error } = await supabase
    .from("carnes_conceptos_gasto")
    .select("id")
    .eq("especie", "cerdo")
    .eq("nombre", CONCEPTO_RETOMAS);
  if (error) throw new Error(`Error al leer el concepto: ${error.message}`);
  const idsConcepto = new Set((data || []).map((c) => String(c.id)));
  const duplicada = filas.some(
    (f) =>
      !(f.id && idsDerivados.has(String(f.id))) &&
      ((f.concepto_id && idsConcepto.has(String(f.concepto_id))) ||
        String(f.concepto || "").trim() === CONCEPTO_RETOMAS),
  );
  if (duplicada) {
    throw createError(
      409,
      "Las retomas de esta liquidación se cargan en el panel «Retomas de la entrega»: " +
        "el gasto «Retomas» se calcula desde ahí y no se puede agregar otro a mano.",
    );
  }
}

// ─── Retomas (solo cerdo) ──────────────────────────────────────────────────

/** Lee la cabecera y exige cerdo. `escritura` además exige que no esté congelada. */
async function exigirCerdo(id, { escritura = false } = {}) {
  const { data, error } = await supabase
    .from(TABLE)
    .select("id, estado, especie, viceras_bonificacion")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(`Error al leer la liquidación: ${error.message}`);
  if (!data) throw createError(404, "Liquidación no encontrada.");
  if (data.especie !== "cerdo") {
    throw createError(400, "Las retomas de la entrega son solo de cerdo.");
  }
  if (escritura && data.estado !== ESTADOS_LIQUIDACION.ABIERTA) {
    throw createError(
      409,
      data.estado === ESTADOS_LIQUIDACION.CERRADA
        ? "La liquidación está cerrada: ya se subió a SIESA y no se pueden cambiar las retomas."
        : "La liquidación está costeada. Reabrila para cambiar las retomas.",
    );
  }
  return data;
}

/**
 * Las retomas del catálogo de cerdo: bloque 'bonificacion' y sin factor por
 * novillo. Las 'informativo' o por factor no son retomas y no deben aparecer.
 */
export async function listarCatalogoRetomas() {
  const todas = await PlantillaModel.listar("viceras", "cerdo");
  return todas.filter(
    (v) =>
      v.bloque === "bonificacion" &&
      (v.factor_novillo === null || v.factor_novillo === undefined),
  );
}

async function leerRetomasGuardadas(id) {
  const { data, error } = await supabase
    .from(TABLE_RETOMAS)
    .select("*")
    .eq("liquidacion_id", id)
    .order("orden")
    .order("id");
  if (error) fallarSiFaltaMigracion(error, "Error al leer las retomas", [MIGRACION_RETOMAS]);
  return data || [];
}

async function leerGastoDerivado(id) {
  const { data, error } = await supabase
    .from(TABLE_GASTOS)
    .select("*")
    .eq("liquidacion_id", id)
    .eq("origen", ORIGEN_RETOMAS)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer el gasto de retomas", [MIGRACION_RETOMAS]);
  return data || null;
}

function respuestaRetomas(cabecera, catalogo, guardadas, gasto, extra = {}) {
  const congelada = cabecera.estado !== ESTADOS_LIQUIDACION.ABIERTA;
  const filas = armarFilasRetomas({ catalogo, guardadas, congelada });
  return {
    liquidacion_id: cabecera.id,
    estado: cabecera.estado,
    editable: !congelada,
    filas,
    total: totalRetomas(filas),
    total_kilos: totalKilosRetomas(filas),
    gasto,
    ...extra,
  };
}

/**
 * Las filas del panel «Retomas de la entrega»: catálogo activo de retomas de
 * cerdo + lo guardado, con el precio KL del catálogo como valor por defecto.
 */
export async function obtenerRetomas(id) {
  const cabecera = await exigirCerdo(id);
  const [catalogo, guardadas, gasto] = await Promise.all([
    listarCatalogoRetomas(),
    leerRetomasGuardadas(id),
    leerGastoDerivado(id),
  ]);
  return respuestaRetomas(cabecera, catalogo, guardadas, gasto);
}

/**
 * Guarda las retomas y deriva el gasto «Retomas».
 *
 * `filas` ES la lista completa: lo que no vino (o vino en 0 kilos) se borra, como
 * en `guardarGastos`. Orden: primero se escribe lo que debe existir, después se
 * borra lo que sobra, y recién ahí se toca el gasto. Sin transacción, un corte en
 * el medio deja las retomas guardadas con el gasto viejo —visible: el panel y la
 * grilla no coinciden— y repetir el guardado lo arregla.
 *
 * Todas las filas del upsert llevan LAS MISMAS claves (supabase-js manda NULL, no
 * el DEFAULT, a la columna que le falta a una fila de un lote).
 *
 * El gasto derivado: concepto «Retomas» de cerdo, signo -1 (resta), valor = total,
 * `origen = 'retomas'`. Si el total es 0 se quita (solo la fila derivada: un
 * gasto «Retomas» tipeado a mano antes de este panel no se toca). Si ya había un
 * «Retomas» manual y todavía no hay derivado, se ADOPTA —se convierte en el
 * derivado— para no restar las retomas dos veces.
 */
export async function guardarRetomas(id, { por, filas = [] } = {}) {
  const cabecera = await exigirCerdo(id, { escritura: true });

  const [catalogo, guardadas] = await Promise.all([
    listarCatalogoRetomas(),
    leerRetomasGuardadas(id),
  ]);

  const guardadaPorItem = new Map(
    guardadas
      .filter((g) => g.vicera_item_id !== null && g.vicera_item_id !== undefined)
      .map((g) => [String(g.vicera_item_id), g]),
  );
  const catalogoPorId = new Map(catalogo.map((c) => [String(c.id), c]));
  const permitidos = new Set([...catalogoPorId.keys(), ...guardadaPorItem.keys()]);

  const validacion = validarFilasRetomas(filas, permitidos);
  if (!validacion.ok) throw createError(400, validacion.errores[0]);

  const aGuardar = validacion.filas
    .filter((f) => f.kilos > 0)
    .map((f, i) => {
      const c = catalogoPorId.get(String(f.vicera_item_id));
      const g = guardadaPorItem.get(String(f.vicera_item_id));
      return {
        liquidacion_id: id,
        vicera_item_id: f.vicera_item_id,
        nombre: c?.nombre ?? g.nombre,
        unidad: c?.unidad || g?.unidad || "KL",
        kilos: f.kilos,
        precio: f.precio,
        precio_catalogo: c ? Number(c.precio) || 0 : Number(g?.precio_catalogo) || 0,
        orden: c?.orden ?? g?.orden ?? i,
      };
    });

  // Precondición ANTES de escribir nada: si el total va a quedar > 0 hace falta el
  // concepto «Retomas» activo. Sin esta lectura previa, el 409 salía DESPUÉS de
  // guardar las retomas y apagar la bonificación: datos a medias y sin gasto.
  // Las filas huérfanas (sin ítem) no se tocan, así que cuentan en el total futuro.
  const huerfanas = guardadas.filter(
    (g) => g.vicera_item_id === null || g.vicera_item_id === undefined,
  );
  const totalEsperado = totalRetomas([...aGuardar, ...huerfanas]);
  const concepto = totalEsperado > 0 ? await leerConceptoRetomas() : null;

  if (aGuardar.length) {
    const { error } = await supabase
      .from(TABLE_RETOMAS)
      .upsert(aGuardar, { onConflict: "liquidacion_id,vicera_item_id" });
    if (error) fallarSiFaltaMigracion(error, "Error al guardar las retomas", [MIGRACION_RETOMAS]);
  }

  // Se borra lo que ya no está (o quedó en 0 kilos). Las filas sin ítem
  // (`vicera_item_id` NULL, el ítem del catálogo se borró) no se tocan desde acá.
  const conservadas = aGuardar.map((f) => f.vicera_item_id);
  let q = supabase
    .from(TABLE_RETOMAS)
    .delete()
    .eq("liquidacion_id", id)
    .not("vicera_item_id", "is", null);
  if (conservadas.length) q = q.not("vicera_item_id", "in", `(${conservadas.join(",")})`);
  const { error: errorBorra } = await q;
  if (errorBorra) fallarSiFaltaMigracion(errorBorra, "Error al borrar retomas", [MIGRACION_RETOMAS]);

  // El total sale de lo que quedó en la base (incluye filas huérfanas, si las hay),
  // no de lo que mandó el cliente.
  const finales = await leerRetomasGuardadas(id);
  const total = totalRetomas(finales);

  // Primero el gasto, después apagar la bonificación: si derivar falla, la
  // liquidación queda como estaba (bonificación encendida, sin gasto) y repetir el
  // guardado lo arregla. Al revés quedaba SIN descuento alguno y sin aviso.
  const { gasto, manualReemplazado, manualesEliminados, manualesSinConcepto } =
    await derivarGastoRetomas(id, total, concepto);

  // Una liquidación vieja de cerdo puede tener el descuento de las retomas del
  // recibidor encendido (viceras_bonificacion): el costeo las restaría de nuevo
  // además del gasto derivado.
  let bonificacionDesactivada = false;
  if (total > 0 && cabecera.viceras_bonificacion) {
    const { error: errorBonif } = await supabase
      .from(TABLE)
      .update({ viceras_bonificacion: false })
      .eq("id", id);
    if (errorBonif) throw new Error(`Error al desactivar el descuento: ${errorBonif.message}`);
    bonificacionDesactivada = true;
  }

  console.log(
    `🐖 Retomas de la liquidación #${id} guardadas por ${por || "?"} · total ${total}.`,
  );

  return respuestaRetomas(cabecera, catalogo, finales, gasto, {
    bonificacion_desactivada: bonificacionDesactivada,
    gasto_manual_reemplazado: manualReemplazado,
    gastos_manuales_eliminados: manualesEliminados,
    gastos_manuales_sin_concepto: manualesSinConcepto,
  });
}

/** Concepto «Retomas» activo del catálogo de cerdo; 409 si no existe. */
async function leerConceptoRetomas() {
  const { data: conceptos, error } = await supabase
    .from("carnes_conceptos_gasto")
    .select("id, nombre")
    .eq("especie", "cerdo")
    .eq("nombre", CONCEPTO_RETOMAS)
    .eq("activo", true)
    .order("id")
    .limit(1);
  if (error) throw new Error(`Error al leer el concepto: ${error.message}`);
  const concepto = conceptos?.[0];
  if (!concepto) {
    throw createError(
      409,
      "Falta el concepto de gasto «Retomas» activo en el catálogo de cerdo.",
    );
  }
  return concepto;
}

/**
 * Crea, actualiza o quita la fila de gasto «Retomas» derivada.
 * Devuelve {gasto, manualReemplazado, manualesEliminados, manualesSinConcepto}.
 */
async function derivarGastoRetomas(id, total, conceptoLeido = null) {
  let derivado = await leerGastoDerivado(id);
  const sinManuales = { manualReemplazado: false, manualesEliminados: 0, manualesSinConcepto: 0 };

  if (total <= 0) {
    if (derivado) {
      const { error } = await supabase.from(TABLE_GASTOS).delete().eq("id", derivado.id);
      if (error) throw new Error(`Error al quitar el gasto de retomas: ${error.message}`);
    }
    return { gasto: null, ...sinManuales };
  }

  const concepto = conceptoLeido || (await leerConceptoRetomas());

  // Sin derivado todavía: si el admin ya había tipeado «Retomas» a mano, se ADOPTA
  // una fila en vez de dejar manual + derivada (restarían dos veces). Una liquidación
  // vieja puede tener VARIAS manuales: se adopta la primera y se borran las demás
  // (después de escribir la derivada, no antes). Las filas sin `concepto_id` cuyo
  // texto dice «Retomas» NO se adivinan: no se tocan y se cuentan en la respuesta
  // para que el admin las revise.
  let manualReemplazado = false;
  let sobrantes = [];
  let manualesSinConcepto = 0;
  if (!derivado) {
    const { data: manuales, error } = await supabase
      .from(TABLE_GASTOS)
      .select("id")
      .eq("liquidacion_id", id)
      .eq("concepto_id", concepto.id)
      .is("origen", null)
      .order("id");
    if (error) throw new Error(`Error al leer los gastos: ${error.message}`);
    derivado = manuales?.[0] || null;
    sobrantes = (manuales || []).slice(1).map((g) => g.id);
    manualReemplazado = Boolean(derivado);

    const { count, error: errorTexto } = await supabase
      .from(TABLE_GASTOS)
      .select("id", { count: "exact", head: true })
      .eq("liquidacion_id", id)
      .is("concepto_id", null)
      .is("origen", null)
      .eq("concepto", CONCEPTO_RETOMAS);
    if (errorTexto) throw new Error(`Error al leer los gastos: ${errorTexto.message}`);
    manualesSinConcepto = count || 0;
  }

  const fila = {
    liquidacion_id: id,
    concepto_id: concepto.id,
    concepto: concepto.nombre,
    signo: -1,
    peso: null,
    precio_kilo: null,
    valor: total,
    observaciones: "Calculado desde Retomas de la entrega",
    origen: ORIGEN_RETOMAS,
  };

  const consulta = derivado
    ? supabase.from(TABLE_GASTOS).update(fila).eq("id", derivado.id)
    : supabase.from(TABLE_GASTOS).insert(fila);
  const { data, error } = await consulta.select("*").single();
  if (error) throw new Error(`Error al guardar el gasto de retomas: ${error.message}`);

  if (sobrantes.length) {
    const { error: errorSobrantes } = await supabase
      .from(TABLE_GASTOS)
      .delete()
      .in("id", sobrantes);
    if (errorSobrantes)
      throw new Error(`Error al quitar los gastos de retomas repetidos: ${errorSobrantes.message}`);
  }
  return {
    gasto: data,
    manualReemplazado,
    manualesEliminados: sobrantes.length,
    manualesSinConcepto,
  };
}

/**
 * Guarda la lista de beneficiarios de una liquidación.
 *
 * Mismo patrón que `guardarGastos`: lo que llega ES la lista completa, y lo que
 * no vino se borra. Incluido el `select("id")` de las filas nuevas — sin eso el
 * primer guardado se borra a sí mismo (ver el comentario de allá).
 *
 * La suma de estos pagos tiene que dar el total de los gastos. No se valida
 * acá: se valida al costear, porque mientras el admin digita es normal que no
 * cuadre — está a mitad de cargar la lista.
 */
export async function guardarPagos(id, filas = []) {
  await exigirEditable(id);

  const nuevas = filas.filter((f) => !f.id);
  const existentes = filas.filter((f) => f.id);

  const fila = (f, i) => ({
    liquidacion_id: id,
    nombre: String(f.nombre ?? "").trim(),
    cuenta: f.cuenta ? String(f.cuenta).trim() : null,
    valor: Number(f.valor) || 0,
    orden: Number.isInteger(f.orden) ? f.orden : i,
  });

  const idsNuevos = [];
  if (nuevas.length) {
    const { data, error } = await supabase
      .from(TABLE_PAGOS)
      .insert(nuevas.map(fila))
      .select("id");
    if (error)
      fallarSiFaltaMigracion(error, "Error al guardar los pagos", [
        "sql/008_pagos_y_tercero.sql",
      ]);
    idsNuevos.push(...(data || []).map((f) => f.id));
  }

  for (const [i, f] of existentes.entries()) {
    const { error } = await supabase
      .from(TABLE_PAGOS)
      .update({ ...fila(f, i), updated_at: new Date().toISOString() })
      .eq("id", f.id);
    if (error)
      fallarSiFaltaMigracion(error, "Error al guardar los pagos", [
        "sql/008_pagos_y_tercero.sql",
      ]);
  }

  const conservados = [...existentes.map((f) => f.id), ...idsNuevos];
  let q = supabase.from(TABLE_PAGOS).delete().eq("liquidacion_id", id);
  if (conservados.length) q = q.not("id", "in", `(${conservados.join(",")})`);

  const { error: errorBorra } = await q;
  if (errorBorra)
    fallarSiFaltaMigracion(errorBorra, "Error al borrar pagos", [
      "sql/008_pagos_y_tercero.sql",
    ]);

  return obtener(id);
}

/**
 * Borra una liquidación creada por error.
 *
 * ─── Por qué SOLO cuando está Abierta ─────────────────────────────────────
 *
 * La FK de `carnes_recepciones.liquidacion_id` es `ON DELETE SET NULL`: al
 * borrar la liquidación, sus recepciones se DESVINCULAN pero siguen existiendo
 * con el estado que tenían.
 *
 * Si estaba Costeada, esas recepciones están en `Costeado` — y quedarían en
 * `Costeado` sin ninguna liquidación detrás, con costos congelados que ya no
 * corresponden a ningún cálculo. Un estado del que no se sale.
 *
 * La salida existe y está probada: `reabrir` devuelve las recepciones a
 * `Aprobado` y limpia los costos. Después de eso, borrar es seguro. Se obliga a
 * pasar por ahí en vez de replicar esa lógica acá.
 *
 * Los gastos se van solos por el `ON DELETE CASCADE` de su FK.
 */
export async function eliminar(id) {
  await exigirSinDocumentosEnSiesa(id, "borrarla");
  const { data, error } = await supabase
    .from(TABLE)
    .select("id, estado, especie")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(`Error al leer la liquidación: ${error.message}`);
  if (!data) throw createError(404, "Liquidación no encontrada.");

  if (data.estado === ESTADOS_LIQUIDACION.CERRADA) {
    throw createError(
      409,
      "La liquidación ya se subió a SIESA: no se puede borrar.",
    );
  }
  if (data.estado === ESTADOS_LIQUIDACION.COSTEADA) {
    throw createError(
      409,
      "Esta liquidación ya está costeada. Reabrila primero —eso devuelve las " +
        "recepciones a Aprobado y limpia los costos— y ahí sí se puede borrar.",
    );
  }

  // Se desvinculan a mano y no por la FK: así el conteo que se devuelve es real
  // y el admin sabe cuántas recepciones quedaron libres.
  const { data: liberadas, error: errorDesv } = await supabase
    .from(TABLE_RECEPCIONES)
    .update({ liquidacion_id: null })
    .eq("liquidacion_id", id)
    .select("id");
  if (errorDesv) throw new Error(`Error al desvincular: ${errorDesv.message}`);

  const { error: errorBorrar } = await supabase
    .from(TABLE)
    .delete()
    .eq("id", id);
  if (errorBorrar)
    throw new Error(`Error al borrar la liquidación: ${errorBorrar.message}`);

  console.log(
    `🗑️  Liquidación #${id} borrada · ${liberadas?.length || 0} recepción(es) liberada(s).`,
  );
  return { eliminada: id, recepcionesLiberadas: liberadas?.length || 0 };
}

// ─── Recepciones vinculadas ────────────────────────────────────────────────

/**
 * Vincula recepciones a la liquidación.
 *
 * Rechaza las de otra especie y las que ya cuelgan de OTRA liquidación. Lo
 * segundo importa: si una recepción estuviera en dos, sus kilos contarían dos
 * veces en el reparto y las dos liquidaciones darían costos distintos para el
 * mismo corte.
 *
 * Se valida todo ANTES de escribir. Vincular la mitad y fallar dejaría el
 * consolidado a medias sin que el admin sepa cuáles entraron.
 */
export async function vincular(id, recepcionIds = []) {
  // Con documentos vigentes en SIESA la recepción nueva no estaría en ellos, y su
  // kilaje cambiaría el reparto de costos que ya se mandó.
  await exigirSinDocumentosEnSiesa(id, "vincular recepciones");
  const liquidacion = await exigirEditable(id);

  const { data: candidatas, error } = await supabase
    .from(TABLE_RECEPCIONES)
    .select("id, especie, estado, liquidacion_id, solo_visceras, sede:carnes_sedes ( nombre )")
    .in("id", recepcionIds);
  if (error) throw new Error(`Error al leer las recepciones: ${error.message}`);

  const problemas = [];
  const encontradas = new Set((candidatas || []).map((r) => String(r.id)));

  for (const pedido of recepcionIds) {
    if (!encontradas.has(String(pedido))) {
      problemas.push(`La recepción #${pedido} no existe.`);
    }
  }

  // Una recepción de una preliquidación de talleres no entra a una liquidación legada:
  // iría dos veces a SIESA (CHECK de sql/038 como segunda defensa).
  const enPreliquidacion = await preliquidacionIdsDeRecepciones(recepcionIds);

  for (const r of candidatas || []) {
    const nombre = r.sede?.nombre || `#${r.id}`;
    if (enPreliquidacion.has(String(r.id))) {
      problemas.push(`${nombre}: ya está en la preliquidación #${enPreliquidacion.get(String(r.id))}.`);
    }
    if (r.solo_visceras) {
      problemas.push(`${nombre}: es de solo vísceras (ya están en SIESA); se suma en la preliquidación de res.`);
    }
    if (r.especie !== liquidacion.especie) {
      problemas.push(
        `${nombre}: es de ${r.especie} y la liquidación es de ${liquidacion.especie}.`,
      );
    }
    if (r.liquidacion_id && String(r.liquidacion_id) !== String(id)) {
      problemas.push(
        `${nombre}: ya está en la liquidación #${r.liquidacion_id}.`,
      );
    }
    if (r.estado === ESTADOS.BORRADOR) {
      problemas.push(
        `${nombre}: todavía está en borrador, el recibidor no la cerró.`,
      );
    }
    if (r.estado === ESTADOS.RECHAZADO) {
      problemas.push(`${nombre}: está rechazada.`);
    }
  }

  if (problemas.length) throw createError(409, problemas.join(" "));

  const { error: errorUpdate } = await supabase
    .from(TABLE_RECEPCIONES)
    .update({ liquidacion_id: id })
    .in("id", recepcionIds);
  if (errorUpdate) throw new Error(`Error al vincular: ${errorUpdate.message}`);

  return obtener(id);
}

/**
 * Frena (409) si la liquidación tiene algún documento de SIESA vigente —enviando,
 * ok o sin_confirmar— de los que postean inventario: la oficial (una por fecha de
 * ingreso desde sql/033, así que puede estar Costeada con unas fechas ya en SIESA),
 * el ajuste de vísceras y su compensación por faltante.
 *
 * Reabrir limpiaría el costo de recepciones que ya entraron a SIESA, volver a
 * costear lo cambiaría, y borrar liberaría recepciones para vincularlas a otra
 * liquidación (la carne entraría dos veces). Primero se anula en SIESA y se
 * registra la anulación; `anularOficiales` deja la liquidación lista.
 */
export async function exigirSinDocumentosEnSiesa(id, accion) {
  const { data, error } = await supabase
    .from("carnes_siesa_envios")
    .select("referencia, estado, tipo")
    .eq("liquidacion_id", id)
    .is("recepcion_id", null)
    .in("tipo", ["oficial", "ajuste_visceras", "ajuste_faltante"])
    .in("estado", ["enviando", "ok", "sin_confirmar"]);
  if (error) throw new Error(`Error al leer los envíos: ${error.message}`);
  if (data?.length) {
    throw createError(
      409,
      `Esta liquidación tiene documentos en SIESA (${data.map((e) => `${e.referencia}, ${e.estado}`).join("; ")}). ` +
        `Anulalos en SIESA y registrá la anulación en Envíos a SIESA antes de ${accion}, o los costos ` +
        "quedarían distintos a los de SIESA y la carne podría entrar dos veces.",
    );
  }
}

export async function desvincular(id, recepcionId) {
  await exigirEditable(id);

  // Con una CEA consolidada vigente (enviando, ok o sin confirmar), la
  // recepción ya está —o puede estar— en SIESA dentro de ese documento. Si se
  // la sacara y se vinculara a otra liquidación, entraría dos veces. Primero se
  // anula la CEA; después se reordena.
  const { data: cea, error: errorCea } = await supabase
    .from("carnes_siesa_envios")
    .select("referencia, estado")
    .eq("liquidacion_id", id)
    .is("recepcion_id", null)
    .eq("tipo", "oficial")
    .in("estado", ["enviando", "ok", "sin_confirmar"])
    .limit(1)
    .maybeSingle();
  if (errorCea) throw new Error(`Error al leer los envíos: ${errorCea.message}`);
  if (cea) {
    throw createError(
      409,
      `Esta liquidación tiene la entrada oficial ${cea.referencia} en SIESA (${cea.estado}). ` +
        "Anulala en SIESA y registralo antes de sacar recepciones, o la carne entraría dos veces.",
    );
  }

  const { data, error } = await supabase
    .from(TABLE_RECEPCIONES)
    .update({ liquidacion_id: null })
    .eq("id", recepcionId)
    .eq("liquidacion_id", id)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`Error al desvincular: ${error.message}`);
  if (!data)
    throw createError(404, "Esa recepción no está en esta liquidación.");

  return obtener(id);
}

// ─── Costeo ────────────────────────────────────────────────────────────────

/**
 * Corre el consolidado SIN escribir nada.
 *
 * Es la pantalla de "así va a quedar". Existe separado de `costear` porque el
 * admin tiene que poder mirar el factor y las advertencias antes de congelar
 * nada — y porque previsualizar tiene que MOSTRAR todos los problemas mientras
 * que cerrar solo bloquea los que invalidan el documento.
 */
export async function previsualizar(id) {
  const liquidacion = await obtener(id);

  const consolidado = consolidarLiquidacion({
    recepciones: liquidacion.recepciones,
    gastos: liquidacion.gastos,
    bonificacionViceras: liquidacion.viceras_bonificacion,
    pagos: liquidacion.pagos,
  });

  const sedesFaltantes = await buscarSedesFaltantes(liquidacion);

  return {
    liquidacion,
    consolidado,
    sedesFaltantes,
    cierre: puedeCerrarCosteo(consolidado),
  };
}

/**
 * Qué sedes activas NO están en esta liquidación.
 *
 * La operación reparte a TODAS las sedes el mismo día. Entonces una liquidación
 * a la que le falta una sede casi siempre es una liquidación a la que se le
 * olvidó vincular una recepción — y si se costea así, esa sede queda sin costo y
 * las demás absorben un gasto que no era solo de ellas.
 *
 * Es un AVISO, no un bloqueo: a veces de verdad no se mandó a una sede. La
 * decisión es del admin; lo que no puede pasar es que no se entere.
 *
 * Para cada sede que falta se busca si hay una recepción de esa especie, en
 * cualquier estado, en los días de la entrega (`shared/sedesFaltantes.js`). Cambia por completo qué hacer: "hay una cerrada sin
 * vincular" se resuelve vinculándola; "no hay ninguna" es preguntar si de
 * verdad no se mandó.
 *
 * Con cero recepciones vinculadas no se avisa nada: ahí faltan todas, y ya lo
 * dice el estado vacío del paso 1.
 */
async function buscarSedesFaltantes(liquidacion) {
  if (!liquidacion.recepciones?.length) return [];

  const { data: sedes, error } = await supabase
    .from("carnes_sedes")
    .select("id, nombre")
    .eq("activo", true)
    .order("nombre");
  if (error) throw new Error(`Error al leer sedes: ${error.message}`);

  const vinculadas = new Set(liquidacion.recepciones.map((r) => r.sede_id));
  const faltantes = (sedes || []).filter((s) => !vinculadas.has(s.id));
  if (faltantes.length === 0) return [];

  // Una sola consulta para todas las sedes que faltan, no una por sede. La
  // ventana cubre los días de lo ya vinculado (una entrega puede recibirse en
  // días distintos), no solo la fecha de la liquidación.
  const { desde, hasta } = ventanaBusqueda(liquidacion);
  const { data: candidatas } = await supabase
    .from("carnes_recepciones")
    .select("id, sede_id, estado, liquidacion_id, fecha_ingreso")
    .eq("especie", liquidacion.especie)
    .gte("fecha_ingreso", desde)
    .lte("fecha_ingreso", hasta)
    .in(
      "sede_id",
      faltantes.map((s) => s.id),
    );

  return armarSedesFaltantes(liquidacion, faltantes, candidatas || []);
}

/**
 * Corre el consolidado y lo ESCRIBE: `costo_ajustado` y `costo_total` en cada
 * renglón, las recepciones a "Costeado", la liquidación a "Costeada".
 *
 * Los costos quedan CONGELADOS en la fila. No se recalculan al leer, y esa es la
 * diferencia entre un documento y una vista: lo que se aprobó y lo que se sube a
 * SIESA tiene que seguir diciendo lo mismo dentro de un año, aunque para
 * entonces el catálogo de precios haya cambiado tres veces.
 */
export async function costear(id) {
  await exigirSinDocumentosEnSiesa(id, "volver a costearla");
  const { liquidacion, consolidado, cierre } = await previsualizar(id);

  if (!cierre.ok) {
    const e = createError(409, "La liquidación todavía no se puede costear.");
    e.bloqueos = cierre.bloqueos;
    throw e;
  }

  // Se arman las filas completas porque el upsert necesita las columnas
  // obligatorias. Los datos ya están en memoria: no hace falta releer.
  const filas = [];
  for (const sede of consolidado.sedes) {
    for (const item of sede.costeo.items) {
      filas.push({
        id: item.id,
        recepcion_id: sede.recepcion_id,
        tipo: item.tipo,
        plantilla_item_id: item.plantilla_item_id ?? null,
        vicera_item_id: item.vicera_item_id ?? null,
        codigo_item: item.codigo_item ?? null,
        codigo_tabla: item.codigo_tabla ?? null,
        descripcion: item.descripcion,
        orden: item.orden ?? 0,
        cantidad: item.cantidad,
        costo_base: item.costo_base,
        costo_ajustado: item.costo_ajustado,
        costo_total: item.costo_total,
      });
    }
  }

  if (filas.length) {
    const { error } = await supabase.from(TABLE_ITEMS).upsert(filas);
    if (error) throw new Error(`Error al guardar el costeo: ${error.message}`);
  }

  const ahora = new Date().toISOString();
  const idsRecepciones = liquidacion.recepciones.map((r) => r.id);

  if (idsRecepciones.length) {
    const { error } = await supabase
      .from(TABLE_RECEPCIONES)
      .update({ estado: ESTADOS.COSTEADO, costeado_at: ahora })
      .in("id", idsRecepciones);
    if (error)
      throw new Error(`Error al marcar las recepciones: ${error.message}`);
  }

  const { error: errorEstado } = await supabase
    .from(TABLE)
    .update({ estado: ESTADOS_LIQUIDACION.COSTEADA })
    .eq("id", id);
  if (errorEstado)
    throw new Error(`Error al cerrar la liquidación: ${errorEstado.message}`);

  return previsualizar(id);
}

/**
 * Costeada → Abierta, para corregir un gasto y volver a costear.
 *
 * Limpia `costo_ajustado` y `costo_total`. Dejarlos sería peor que borrarlos: la
 * pantalla mostraría costos que ya no corresponden a los gastos cargados, y
 * nadie distingue un costo viejo de uno vigente mirándolo.
 */
export async function reabrir(id) {
  await exigirSinDocumentosEnSiesa(id, "reabrirla");
  const liquidacion = await obtener(id);

  if (liquidacion.estado === ESTADOS_LIQUIDACION.CERRADA) {
    throw createError(409, "La liquidación está cerrada: ya se subió a SIESA.");
  }
  if (liquidacion.estado === ESTADOS_LIQUIDACION.ABIERTA) {
    throw createError(409, "La liquidación ya está abierta.");
  }

  const ids = liquidacion.recepciones.map((r) => r.id);

  if (ids.length) {
    const { error } = await supabase
      .from(TABLE_ITEMS)
      .update({ costo_ajustado: null, costo_total: null })
      .in("recepcion_id", ids);
    if (error) throw new Error(`Error al limpiar el costeo: ${error.message}`);

    // Solo las que están en "Costeado": si alguna ya se subió a SIESA, no se
    // toca. Ese documento ya existe en el ERP.
    const { error: errorEstado } = await supabase
      .from(TABLE_RECEPCIONES)
      .update({ estado: ESTADOS.APROBADO, costeado_at: null })
      .in("id", ids)
      .eq("estado", ESTADOS.COSTEADO);
    if (errorEstado) {
      throw new Error(
        `Error al revertir las recepciones: ${errorEstado.message}`,
      );
    }
  }

  const { error } = await supabase
    .from(TABLE)
    .update({ estado: ESTADOS_LIQUIDACION.ABIERTA })
    .eq("id", id);
  if (error) throw new Error(`Error al reabrir: ${error.message}`);

  return previsualizar(id);
}
