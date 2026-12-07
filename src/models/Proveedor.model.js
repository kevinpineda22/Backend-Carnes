import { supabase } from "../config/supabase.js";
import { createError } from "../middleware/errorHandler.js";
import { fallarSiFaltaMigracion } from "../shared/migraciones.js";
import { formatearProveedores } from "../shared/equivalenciasProveedor.js";
import {
  filasAGuardar,
  idsADesactivarDelPlan,
  planearCargaPlantilla,
  planearCorteManual,
  planearEdicionEquivalencia,
  planearEquivalenciaAdicional,
  validarFormaFilas,
} from "../shared/plantillaProveedor.js";
import { COLUMNAS_CONFIG_PROVEEDOR, cambiosDeConfig, configDeProveedor } from "../shared/configProveedor.js";
import * as CatalogoModel from "./Catalogo.model.js";

/* =============================================
   Catálogo de proveedores del recibidor.

   Lectura (`listar`, `obtenerPlantilla`) y la carga de plantilla del admin
   (`cargarPlantilla`, al final del archivo); la primera carga masiva la hizo
   `scripts/seed-proveedores.js`. Las tablas viven en sql/022; si esa migración no
   se corrió, `fallarSiFaltaMigracion` responde 503 con el nombre del archivo en
   vez de un 500 opaco.
   ============================================= */

const MIGRACIONES = ["sql/022_proveedores.sql", "sql/052_proveedor_configuracion.sql"];

/**
 * Lo que el front necesita de un proveedor. `desc_sucursal` y las fechas no
 * viajan: el selector solo muestra razón social y NIT, más la configuración
 * por proveedor (sql/052): tipo de documento, descuentos, devoluciones y plantilla libre.
 */
const CAMPOS_PROVEEDOR = `id, nit, sucursal, razon_social, ${COLUMNAS_CONFIG_PROVEEDOR}`;

/** Columnas de una fila de plantilla que ve el recibidor. */
const CAMPOS_EQUIVALENCIA = "id, codigo_item, descripcion_item, unidad, equivalencia, orden";

/**
 * Proveedores activos, por razón social.
 *
 * Con `conPlantilla` solo los que se pueden recibir: los que tienen al menos una equivalencia
 * ACTIVA o trabajan en plantilla libre EFECTIVA (marcada por el admin, o plantilla vacía: se
 * comportan como libres hasta que se cargue una). Es el selector del recibidor. Sin la bandera
 * salen todos, con su conteo (puede ser 0) — es lo que necesita el admin para ver a quién le
 * falta cargar la plantilla.
 *
 * El filtro va sobre el conteo y NO con `!inner(count)`: con un agregado,
 * PostgREST devuelve siempre una fila `{ count: 0 }`, así que el `!inner` nunca
 * excluye a nadie y el selector mostraba los 16 proveedores.
 */
export async function listar({ conPlantilla = false } = {}) {
  const { data, error } = await supabase
    .from("carnes_proveedores")
    .select(`${CAMPOS_PROVEEDOR}, carnes_proveedor_equivalencias(count)`)
    .eq("activo", true)
    // Sin este filtro el conteo incluiría las filas dadas de baja.
    .eq("carnes_proveedor_equivalencias.activo", true)
    .order("razon_social")
    .order("id");
  if (error) fallarSiFaltaMigracion(error, "Error al leer los proveedores", MIGRACIONES);
  const proveedores = formatearProveedores(data || []);
  return conPlantilla
    ? proveedores.filter((p) => p.equivalencias_activas > 0 || p.plantilla_libre_efectiva)
    : proveedores;
}

/* =============================================
   Alta y edición del proveedor desde el admin
   (POST /proveedores y PATCH /proveedores/:id).

   El NIT y la sucursal identifican al tercero en SIESA: se escriben al crear y no
   se editan (un NIT mal escrito se corrige dando de baja y creando de nuevo). Lo
   editable es la razón social, la configuración (sql/052) y `activo`. La
   configuración rige las recepciones que se abran DESPUÉS: las ya abiertas
   conservan la foto con la que nacieron.
   ============================================= */

const SUCURSAL_DEFECTO = "001";

/**
 * Crea un proveedor. 409 si ya existe el NIT con esa sucursal.
 * @returns {Promise<object>} la fila creada (con su configuración)
 */
export async function crear({ nit, sucursal = SUCURSAL_DEFECTO, razon_social, por, ...config }) {
  const fila = {
    nit,
    sucursal,
    razon_social,
    activo: true,
    ...configDeProveedor(config),
  };
  const { data, error } = await supabase.from("carnes_proveedores").insert(fila).select(CAMPOS_PROVEEDOR).single();
  if (error?.code === "23505") {
    throw createError(409, "Ya existe un proveedor con ese NIT y sucursal.", "PROVEEDOR_YA_EXISTE");
  }
  if (error) fallarSiFaltaMigracion(error, "No se pudo crear el proveedor", MIGRACIONES);
  console.log(
    `➕ Proveedor #${data.id} (${nit}/${sucursal}) creado por ${por}: tipo ${data.tipo_docto}, ` +
      `descuentos ${data.permite_descuentos}, devoluciones ${data.permite_devoluciones}, libre ${data.plantilla_libre}`,
  );
  return data;
}

/**
 * Edita razón social, configuración y/o `activo` de un proveedor. 404 si no existe.
 * Solo se escribe lo que vino en el cuerpo.
 * @returns {Promise<object>} la fila resultante
 */
export async function actualizar(id, { razon_social, activo, por, ...config }) {
  const cambios = cambiosDeConfig(config);
  if (razon_social !== undefined) cambios.razon_social = razon_social;
  if (activo !== undefined) cambios.activo = activo;

  const { data, error } = await supabase
    .from("carnes_proveedores")
    .update(cambios)
    .eq("id", id)
    .select(CAMPOS_PROVEEDOR)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "No se pudo actualizar el proveedor", MIGRACIONES);
  if (!data) throw createError(404, "Proveedor no encontrado.");
  console.log(`✏️ Proveedor #${id} editado por ${por}: ${Object.keys(cambios).join(", ")}`);
  return data;
}

/**
 * La plantilla de un proveedor: sus equivalencias activas en el orden de la hoja.
 *
 * Se ordena por `orden`, nunca alfabéticamente: es la secuencia en la que el
 * proveedor baja la mercancía y la que el recibidor sigue con la factura en la
 * mano. Una plantilla vacía es una respuesta válida (200 con lista vacía); quien
 * abre la recepción es el que la rechaza.
 */
export async function obtenerPlantilla(id) {
  const { data: proveedor, error: errorProveedor } = await supabase
    .from("carnes_proveedores")
    .select(CAMPOS_PROVEEDOR)
    .eq("id", id)
    .eq("activo", true)
    .maybeSingle();
  if (errorProveedor) {
    fallarSiFaltaMigracion(errorProveedor, "Error al leer el proveedor", MIGRACIONES);
  }
  if (!proveedor) throw createError(404, "Proveedor no encontrado.");

  const { data, error } = await supabase
    .from("carnes_proveedor_equivalencias")
    .select(CAMPOS_EQUIVALENCIA)
    .eq("proveedor_id", id)
    .eq("activo", true)
    .order("orden")
    .order("id");
  if (error) fallarSiFaltaMigracion(error, "Error al leer la plantilla", MIGRACIONES);

  return { proveedor, equivalencias: data || [] };
}

/* =============================================
   Carga de la plantilla desde el admin (PUT /proveedores/:id/plantilla).

   Las reglas viven en `shared/plantillaProveedor.js` (puro, probado sin Supabase);
   acá solo está la lectura de lo existente y las escrituras.
   ============================================= */

/** Filas por lote de upsert. Igual que la siembra. */
const LOTE_ESCRITURA = 500;
/** Ids por `.in()` al desactivar: la lista viaja en la URL y 2000 ids la desbordan. */
const LOTE_DESACTIVAR = 200;
/** PostgREST responde como máximo 1000 filas por consulta sin avisar. */
const PAGINA_LECTURA = 1000;
const MAX_PAGINAS = 50;

const CAMPOS_EXISTENTES = "id, codigo_item, descripcion_item, unidad, equivalencia, orden, activo";

/** El proveedor, solo si está activo (cargarle plantilla a uno dado de baja no tiene sentido). */
async function leerProveedorActivo(id) {
  const { data, error } = await supabase
    .from("carnes_proveedores")
    .select(CAMPOS_PROVEEDOR)
    .eq("id", id)
    .eq("activo", true)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer el proveedor", MIGRACIONES);
  if (!data) throw createError(404, "Proveedor no encontrado.");
  return data;
}

/**
 * TODAS las filas de plantilla del proveedor, activas e inactivas, paginando: una
 * lectura sin paginar se corta en 1000 sin error y el plan creería que lo que no
 * llegó "no existe" (lo trataría como nuevo y no lo desactivaría).
 */
async function leerEquivalenciasExistentes(proveedorId) {
  const todas = [];
  for (let pagina = 0; pagina < MAX_PAGINAS; pagina++) {
    const desde = pagina * PAGINA_LECTURA;
    const { data, error } = await supabase
      .from("carnes_proveedor_equivalencias")
      .select(CAMPOS_EXISTENTES)
      .eq("proveedor_id", proveedorId)
      .order("id")
      .range(desde, desde + PAGINA_LECTURA - 1);
    if (error) fallarSiFaltaMigracion(error, "Error al leer la plantilla", MIGRACIONES);
    todas.push(...(data || []));
    if (!data || data.length < PAGINA_LECTURA) return todas;
  }
  throw new Error("La plantilla del proveedor tiene demasiadas filas para leerla completa.");
}

/**
 * Vista previa o carga de la plantilla de un proveedor.
 *
 * `aplicar: false` NO escribe nada. `aplicar: true` recalcula el plan contra la base
 * en ese momento (no confía en una vista previa anterior: otro admin pudo cambiar la
 * plantilla entre medio) y escribe:
 *   1. upsert de las filas nuevas y las que cambian, por la llave del UNIQUE;
 *   2. desactivación de las activas que ya no vienen (solo si la hoja no tuvo
 *      rechazadas). Nunca se borra.
 * No es transaccional (Supabase REST): si algo falla a la mitad, volver a cargar la
 * misma hoja es seguro porque el upsert es idempotente.
 *
 * @returns {Promise<{ proveedor: object, plan: object, aplicado: boolean,
 *                     guardadas: number, desactivadas: number }>}
 */
export async function cargarPlantilla(id, { filas, aplicar = false, por }) {
  // La forma se revisa ANTES de ir a la base: una petición mal formada no gasta lecturas.
  const forma = validarFormaFilas(filas);
  if (!forma.ok) throw createError(400, forma.mensaje);

  const proveedor = await leerProveedorActivo(id);
  const existentes = await leerEquivalenciasExistentes(id);
  const plan = planearCargaPlantilla({ filas, existentes, proveedor });

  if (!aplicar) {
    return { proveedor, plan, aplicado: false, guardadas: 0, desactivadas: 0 };
  }
  if (!plan.aplicable) {
    throw createError(
      422,
      plan.motivo_no_aplicable || "La hoja no se puede aplicar.",
      "PLANTILLA_NO_APLICABLE",
    );
  }

  const aGuardar = filasAGuardar(plan, id);
  for (let i = 0; i < aGuardar.length; i += LOTE_ESCRITURA) {
    const { error } = await supabase
      .from("carnes_proveedor_equivalencias")
      .upsert(aGuardar.slice(i, i + LOTE_ESCRITURA), {
        onConflict: "proveedor_id,codigo_item,unidad,equivalencia",
      });
    if (error) fallarSiFaltaMigracion(error, "No se pudo guardar la plantilla", MIGRACIONES);
  }

  const aDesactivar = idsADesactivarDelPlan(plan);
  for (let i = 0; i < aDesactivar.length; i += LOTE_DESACTIVAR) {
    const { error } = await supabase
      .from("carnes_proveedor_equivalencias")
      .update({ activo: false })
      .eq("proveedor_id", id)
      .in("id", aDesactivar.slice(i, i + LOTE_DESACTIVAR));
    if (error) fallarSiFaltaMigracion(error, "No se pudieron desactivar filas", MIGRACIONES);
  }

  console.log(
    `📋 Plantilla del proveedor #${id} cargada por ${por}: ${aGuardar.length} guardadas, ` +
      `${aDesactivar.length} desactivadas, ${plan.rechazadas.length} rechazadas`,
  );
  return {
    proveedor,
    plan,
    aplicado: true,
    guardadas: aGuardar.length,
    desactivadas: aDesactivar.length,
  };
}

/* =============================================
   "Agregar corte" desde el admin (POST /proveedores/:id/plantilla/cortes).

   Suma UNA fila a la plantilla sin pasar por el Excel. El corte se resuelve en el
   catálogo (`Catalogo.model.js`): la descripción sale de ahí, no del cliente, y un
   código que el sistema no conoce se rechaza. La regla (duplicado / reactivar /
   crear) vive en `planearCorteManual`.
   ============================================= */

/**
 * @returns {Promise<{ fila: object, reactivada: boolean }>}
 */
export async function agregarCorte(id, { codigo_item, unidad, descripcion_item, por }) {
  await leerProveedorActivo(id);

  const corte = await CatalogoModel.obtenerCorte({ codigo_item, unidad, descripcion_item });
  if (!corte) {
    throw createError(404, "Ese corte no está en el catálogo.", "CORTE_NO_ENCONTRADO");
  }

  const existentes = await leerEquivalenciasExistentes(id);
  const plan = planearCorteManual({ existentes, corte });
  if (plan.accion === "duplicado") throw createError(409, plan.mensaje, "CORTE_YA_EXISTE");

  let fila;
  if (plan.accion === "reactivar") {
    const { data, error } = await supabase
      .from("carnes_proveedor_equivalencias")
      .update({ activo: true, orden: plan.orden, descripcion_item: corte.descripcion_item })
      .eq("id", plan.id)
      .eq("proveedor_id", id)
      .select(CAMPOS_EQUIVALENCIA)
      .single();
    if (error) fallarSiFaltaMigracion(error, "No se pudo agregar el corte", MIGRACIONES);
    fila = data;
  } else {
    const { data, error } = await supabase
      .from("carnes_proveedor_equivalencias")
      .insert({ proveedor_id: id, ...plan.fila })
      .select(CAMPOS_EQUIVALENCIA)
      .single();
    // 23505: otro admin agregó el mismo corte entre la lectura y la escritura.
    if (error?.code === "23505") throw createError(409, "Ese corte ya está en la plantilla del proveedor.", "CORTE_YA_EXISTE");
    if (error) fallarSiFaltaMigracion(error, "No se pudo agregar el corte", MIGRACIONES);
    fila = data;
  }

  console.log(
    `➕ Corte ${corte.codigo_item} (${corte.unidad}) agregado a la plantilla del proveedor #${id} por ${por}` +
      (plan.accion === "reactivar" ? " (reactivado)" : ""),
  );
  return { fila, reactivada: plan.accion === "reactivar" };
}

/* =============================================
   Editar / agregar una equivalencia de un corte desde el admin
   (PATCH /proveedores/:id/plantilla/:equivalencia_id y
    POST  /proveedores/:id/plantilla/:equivalencia_id/equivalencias).

   Las reglas viven en `planearEdicionEquivalencia` y `planearEquivalenciaAdicional`.
   Toda lectura y escritura va por (proveedor_id, id): un id de otro proveedor es 404.
   Las recepciones ya hechas guardan el TEXTO de la equivalencia, así que editar la
   fila no cambia lo recibido.
   ============================================= */

const MENSAJE_FILA_NO_ENCONTRADA = "La fila de la plantilla no existe o ya no está activa.";

/** La fila de plantilla del proveedor y sus hermanas de corte (mismo código y unidad). */
async function leerFilaYHermanas(proveedorId, equivalenciaId) {
  const { data: origen, error } = await supabase
    .from("carnes_proveedor_equivalencias")
    .select(CAMPOS_EXISTENTES)
    .eq("proveedor_id", proveedorId)
    .eq("id", equivalenciaId)
    .maybeSingle();
  if (error) fallarSiFaltaMigracion(error, "Error al leer la plantilla", MIGRACIONES);
  if (!origen || !origen.activo) throw createError(404, MENSAJE_FILA_NO_ENCONTRADA);

  const { data: existentes, error: errorHermanas } = await supabase
    .from("carnes_proveedor_equivalencias")
    .select(CAMPOS_EXISTENTES)
    .eq("proveedor_id", proveedorId)
    .eq("codigo_item", origen.codigo_item)
    .eq("unidad", origen.unidad);
  if (errorHermanas) fallarSiFaltaMigracion(errorHermanas, "Error al leer la plantilla", MIGRACIONES);
  return { origen, existentes: existentes || [] };
}

/** 23505: otro admin tomó esa equivalencia entre la lectura y la escritura. */
function fallarSiChoque(error) {
  if (error?.code === "23505") {
    throw createError(409, "Este corte ya tiene esa equivalencia.", "EQUIVALENCIA_YA_EXISTE");
  }
}

/**
 * Cambia la equivalencia de una fila activa de la plantilla.
 * @returns {Promise<{ fila: object, cambiada: boolean }>}
 */
export async function editarEquivalencia(id, equivalenciaId, { equivalencia, por }) {
  await leerProveedorActivo(id);
  const { origen, existentes } = await leerFilaYHermanas(id, equivalenciaId);
  const plan = planearEdicionEquivalencia({ origen, existentes, equivalencia });

  if (plan.accion === "no_encontrada") throw createError(404, plan.mensaje);
  if (plan.accion === "invalida") throw createError(400, plan.mensaje);
  if (plan.accion === "conflicto") throw createError(409, plan.mensaje, plan.codigo);
  if (plan.accion === "sin_cambios") {
    const { id: filaId, codigo_item, descripcion_item, unidad, equivalencia: actual, orden } = origen;
    return {
      fila: { id: filaId, codigo_item, descripcion_item, unidad, equivalencia: actual, orden },
      cambiada: false,
    };
  }

  const { data, error } = await supabase
    .from("carnes_proveedor_equivalencias")
    .update({ equivalencia: plan.equivalencia })
    .eq("proveedor_id", id)
    .eq("id", equivalenciaId)
    .eq("activo", true)
    .select(CAMPOS_EQUIVALENCIA)
    .maybeSingle();
  fallarSiChoque(error);
  if (error) fallarSiFaltaMigracion(error, "No se pudo editar la equivalencia", MIGRACIONES);
  if (!data) throw createError(404, MENSAJE_FILA_NO_ENCONTRADA);

  console.log(
    `✏️ Equivalencia de la fila #${equivalenciaId} (corte ${origen.codigo_item} ${origen.unidad}) del proveedor #${id} ` +
      `editada por ${por}: "${origen.equivalencia ?? ""}" -> "${plan.equivalencia}"`,
  );
  return { fila: data, cambiada: true };
}

/**
 * Suma otra equivalencia al mismo corte que una fila activa de la plantilla.
 * @returns {Promise<{ fila: object, reactivada: boolean }>}
 */
export async function agregarEquivalencia(id, equivalenciaId, { equivalencia, por }) {
  await leerProveedorActivo(id);
  const { origen, existentes } = await leerFilaYHermanas(id, equivalenciaId);
  const plan = planearEquivalenciaAdicional({ origen, existentes, equivalencia });

  if (plan.accion === "no_encontrada") throw createError(404, plan.mensaje);
  if (plan.accion === "invalida") throw createError(400, plan.mensaje);
  if (plan.accion === "duplicada") throw createError(409, plan.mensaje, plan.codigo);

  let fila;
  if (plan.accion === "reactivar") {
    const { data, error } = await supabase
      .from("carnes_proveedor_equivalencias")
      .update({ activo: true, orden: plan.orden, descripcion_item: origen.descripcion_item ?? null })
      .eq("proveedor_id", id)
      .eq("id", plan.id)
      .select(CAMPOS_EQUIVALENCIA)
      .single();
    fallarSiChoque(error);
    if (error) fallarSiFaltaMigracion(error, "No se pudo agregar la equivalencia", MIGRACIONES);
    fila = data;
  } else {
    const { data, error } = await supabase
      .from("carnes_proveedor_equivalencias")
      .insert({ proveedor_id: id, ...plan.fila })
      .select(CAMPOS_EQUIVALENCIA)
      .single();
    fallarSiChoque(error);
    if (error) fallarSiFaltaMigracion(error, "No se pudo agregar la equivalencia", MIGRACIONES);
    fila = data;
  }

  console.log(
    `➕ Equivalencia "${fila.equivalencia}" agregada al corte ${origen.codigo_item} (${origen.unidad}) del proveedor #${id} por ${por}` +
      (plan.accion === "reactivar" ? " (reactivada)" : ""),
  );
  return { fila, reactivada: plan.accion === "reactivar" };
}
