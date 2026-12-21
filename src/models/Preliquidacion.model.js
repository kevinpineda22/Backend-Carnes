import { supabase } from "../config/supabase.js";
import { createError } from "../middleware/errorHandler.js";
import {
  aCentavos,
  aMilesimas,
  centavosATexto,
  costearSede,
  desbloqueaServicioCero,
  ErrorDatosCosteo,
  ESPECIES_SERVICIO_GLOBAL,
  gastoTotal,
  milesimasATexto,
  montoSedes,
  montoSedesPorKilos,
  servicioCompraGlobal,
  utilidadDeSede,
} from "../shared/preliquidacionCosteo.js";
import { valorRetomasSedes, valorVicerasSede } from "../shared/preliquidacionFuentes.js";
import { randomUUID } from "node:crypto";
import { siesaActivo, viscerasPreliquidacionDesde } from "../config/siesa.js";
import { alertaDeViscerasSede, MAX_INTENTOS_VISCERAS_AUTOMATICOS } from "../shared/viscerasPreliquidacion.js";
import { encolarAlerta } from "../services/preliquidacionAlertas.js";
import {
  AVISO_SERVICIO_DESBLOQUEO,
  AVISO_SERVICIO_TARDIO,
  AVISO_SERVICIO_TARDIO_REINTENTO,
  AVISO_SERVICIO_TARDIO_SALDO_CORREGIDO,
  AVISO_SERVICIO_TARDIO_SALDO_AJUSTE_PENDIENTE,
  AVISO_SERVICIO_TARDIO_SIN_DIFERENCIA,
  AVISO_SERVICIO_TARDIO_SIN_LIQUIDAR,
  registrarAlterna,
  registrarAlternaTardia,
} from "./PreliquidacionAlterna.model.js";
import { cerrarPreliquidacion, intentarAutocierre as intentarAutocierreDefecto } from "./PreliquidacionCierre.model.js";
import { abrirCorrida, registrarProgreso, terminarCorrida } from "./PreliquidacionCorrida.model.js";
import {
  ESPERA_MINIMA_CIERRE_MS,
  MINIMO_CEI_PRELIQUIDACION_MS,
  PRESUPUESTO_CIERRE_RECEPCION_MS,
  armarViscerasRecepcion,
  esperaParaEnvio,
} from "../shared/siesaAjusteVisceras.js";
import { TIMEOUT_OFICIAL_MS } from "../services/siesa.service.js";
import { costeoVigente, mapearEnvio, puedeReclamar, transicionSede } from "../shared/preliquidacionEstados.js";
import { planearEnvios } from "../shared/preliquidacionPlan.js";
import { corteDePreliquidacion, debeLiquidar, enVentana, vinculaHastaAgotar } from "../shared/preliquidacionTiempo.js";
import { validarCorteManual } from "../shared/preliquidacionCorte.js";
import { restantesDe } from "../shared/preliquidacionCierre.js";
import { ESTADOS } from "../shared/estados.js";
import { motivoApagado } from "../config/preliquidacion.js";
import {
  corteCerroElVinculo,
  elegirPreliquidacion,
  planearDesvinculacion,
  planearVentana,
  planearVinculacion,
} from "../shared/preliquidacionVinculacion.js";

/**
 * Modelo de la preliquidación de talleres.
 *
 * Las decisiones (a quién se vincula, cuánto toca a cada sede, qué se bloquea) las
 * toman las funciones puras de `src/shared/preliquidacion*.js`. Aquí solo se LEE,
 * se arma el plan que esas funciones devuelven con el contrato de sql/039 y se
 * llama a la RPC, que bloquea las filas, valida las versiones leídas y escribe.
 * Si la versión cambió (`version_cambiada`) se vuelve a leer y recalcular, hasta
 * 3 intentos.
 *
 * Res y cerdo (`vinculaHastaAgotar`): el corte (21:30 o manual) solo decide cuándo se liquida; ni el corte ni la
 * ventana cierran el vínculo, que sigue hasta agotar los animales, y cada taller vinculado tras liquidar se envía al
 * instante. Como las RPC (sql/039-048) exigen una `ventana_fin` y cierran el vínculo con `auto_instante` (el corte
 * de una especie sin esa regla), aquí se les da lo que esperan: `VENTANA_FIN_SIN_LIMITE` como ventana y sin
 * `auto_instante`.
 *
 * Reparto del gasto: por animales (`montoSedes`) o, en res con `kilos_totales`, por kilos (`montoSedesPorKilos`).
 */

const T_PRELIQ = "carnes_preliquidaciones";
const T_SEDES = "carnes_preliquidacion_sedes";
const T_GASTOS = "carnes_preliquidacion_gastos";
const T_SALDOS = "carnes_preliquidacion_saldos";
const T_RETOMAS = "carnes_preliquidacion_retomas";
const T_CONFIG = "carnes_preliquidacion_config";
const T_RECEPCIONES = "carnes_recepciones";
const T_ITEMS = "carnes_recepcion_items";

const ESPECIES = ["res", "cerdo"];
const MAX_INTENTOS_VERSION = 3;
const VENTANA_DIAS = 2;

// ─── Código de resultado de la RPC -> error HTTP ───────────────────────────

/** Resultados que no son error (el primero es el caso normal; `excede` y `tardio` son avisos). */
const RESULTADOS_OK = new Set(["ok", "vinculada", "excede", "tardio", "sin_cambios", "ya_omitida"]);

/** Resultado de negocio -> [HTTP, mensaje]. Los mensajes llegan al navegador. */
const ERRORES_RESULTADO = {
  abierta_en_curso: [
    409,
    "Ya hay una preliquidación de esta especie recibiendo recepciones: se puede crear otra cuando llegue su cierre.",
  ],
  corte_cerrado: [
    409,
    "El cierre de la preliquidación ya pasó: la recepción no se vincula sola y queda pendiente de vincular. Un administrador puede vincularla a mano o extender el cierre.",
  ],
  corte_solapa: [
    409,
    "No se puede extender el cierre: otra preliquidación de la misma especie, creada después, sigue recibiendo recepciones.",
  ],
  config_servicio_cero: [409, "Configure el servicio por animal de la especie antes de crear la preliquidación."],
  version_cambiada: [409, "Los datos cambiaron mientras se procesaba. Recargue e intente de nuevo."],
  ya_vinculada: [409, "La recepción ya está vinculada a una preliquidación."],
  oficial_legacy: [409, "La recepción ya está en una liquidación o tiene un envío oficial vigente en SIESA."],
  sede_enviada: [409, "La sede ya se envió a SIESA y no se puede desvincular."],
  sede_no_editable: [409, "La sede ya no admite cambios en sus animales."],
  ya_liquidada: [409, "La preliquidación ya fue liquidada."],
  no_liberada: [409, "La sede excede los animales de la preliquidación y no se ha liberado."],
  desde_invalido: [409, "La sede cambió de estado y la operación ya no aplica."],
  no_liquidable: [409, "La preliquidación no se puede liquidar en su estado actual."],
  no_vinculada: [409, "La recepción no está vinculada a una preliquidación."],
  sin_preliquidacion: [409, "No hay una preliquidación abierta para esta especie."],
  fuera_ventana: [422, "La fecha de ingreso queda fuera de la ventana de la preliquidación."],
  especie_recepcion_distinta: [422, "La recepción es de una especie distinta a la de la preliquidación."],
  excede_capacidad: [409, "Con esos animales la sede supera los de la preliquidación."],
  novillos_invalido: [422, "Los novillos o canales deben ser un entero mayor que cero."],
  invalido: [422, "Los datos enviados no son válidos."],
  datos_invalidos: [422, "Los datos enviados no son válidos."],
  servicio_invalido: [422, "El servicio debe ser un valor mayor o igual que cero."],
  recepcion_estado_invalido: [422, "El estado de recepción indicado no es válido."],
  no_reclamada: [409, "La sede cambió de estado y otra corrida la tomó o ya no aplica."],
  costeo_desactualizado: [409, "Los montos de la sede están desactualizados: hay que recalcularlos."],
  inicial_pendiente: [409, "La CEA inicial de la recepción aún no está enviada a SIESA."],
  inicial_vigente: [409, "La recepción ya tiene una CEA inicial en SIESA o en curso: no se puede omitir."],
  oficial_enviada: [409, "La CEA oficial de la sede ya se envió a SIESA: no se puede omitir la inicial."],
  sede_no_enviable: [409, "La sede está anulada o bloqueada y no puede enviarse: no se puede omitir la inicial."],
  no_pertenece: [409, "La sede no pertenece a esta preliquidación."],
  token_invalido: [409, "El envío de la sede fue tomado por otra instancia."],
  siesa_apagado: [409, "El envío a SIESA está apagado."],
  no_abierta: [409, "La preliquidación no está abierta."],
  no_liquidada: [409, "La preliquidación aún no se ha liquidado."],
  cambios_invalidos: [422, "Alguno de los campos a cambiar no se puede modificar al recalcular."],
  motivo_requerido: [422, "Indique el motivo del cambio."],
  animales_insuficientes: [409, "Los animales no alcanzan para las sedes que ya se enviaron a SIESA."],
  servicio_cero: [422, "Con ese cambio el servicio de la preliquidación quedaría en cero."],
  retomas_solo_cerdo: [422, "Las retomas solo aplican a la preliquidación de cerdo."],
  kilos_solo_res: [422, "Los kilos totales solo aplican a la preliquidación de res."],
  kilos_invalido: [422, "Los kilos totales deben ser un número mayor que cero, con hasta dos decimales."],
  no_cerrable: [409, "La preliquidación tiene sedes pendientes o por corregir y no se puede cerrar."],
  monto_invalido: [422, "El monto no asignado no es válido."],
  no_anulable: [409, "La preliquidación no se puede anular."],
  saldo_alterna_vigente: [
    409,
    "El cambio modifica el servicio aplicado y hay un saldo pendiente de una liquidación alterna calculado con el valor anterior: " +
      "descarte o mueva ese saldo pendiente antes de recalcular.",
  ],
  no_pendiente: [409, "El saldo ya no está pendiente (se aplicó, se movió o se quitó): no se puede cambiar."],
  valor_invalido: [422, "El valor del saldo no es válido."],
  destino_invalido: [422, "La preliquidación destino no existe o no está abierta."],
  especie_distinta: [422, "El saldo solo se puede mover a una preliquidación de la misma especie."],
  destino_liquidada: [409, "La preliquidación destino ya se liquidó: el saldo no entraría en su gasto."],
  sede_no_enviada: [409, "Solo se puede anular una sede que ya se envió a SIESA (estado enviada)."],
  sin_correccion: [409, "La sede no tiene una corrección pendiente."],
  corte_sin_primer_ingreso: [
    409,
    "La preliquidación aún no tiene recepciones vinculadas: el cierre se puede cambiar cuando entre la primera.",
  ],
  corte_pasado: [422, "El cierre debe ser una fecha y hora futuras."],
  corte_excede_limite: [422, "El cierre no puede pasar de 7 días después del cierre automático."],
  corte_automatico_pasado: [409, "El cierre automático ya pasó: indique una nueva fecha y hora futuras."],
  no_encontrada: [404, "No se encontró el registro."],
  sin_recepcion: [404, "Recepción no encontrada."],
};

/** Por qué no se puede anular la preliquidación completa (`no_anulable.motivo`, R12). */
const MENSAJES_NO_ANULABLE = {
  no_abierta: "La preliquidación no está abierta: ya se cerró o se anuló.",
  sede_enviada:
    "Ya hay sedes enviadas a SIESA: la preliquidación no se puede anular. Corrija cada sede con la anulación por sede.",
  saldo_aplicado: "Un saldo generado por esta preliquidación ya se aplicó en otra: no se puede anular.",
  // Anulación de una preliquidación ya enviada (sql/046).
  ya_anulada: "La preliquidación ya está anulada.",
  sede_ambigua:
    "Hay sedes enviando o sin confirmar en SIESA (estado ambiguo): resuélvalas antes de anular la preliquidación.",
  visceras_vigentes:
    "Alguna recepción tiene una CEI de vísceras vigente en SIESA: anúlela por su propio flujo antes de anular la preliquidación.",
  envio_compartido:
    "Un envío oficial vigente cubre también recepciones de otra preliquidación o liquidación: no se puede anular desde aquí.",
};

/**
 * Convierte la respuesta de una RPC en un error HTTP, o `null` si fue exitosa.
 * Un código que no se conoce es un 500 sin `expose`: no se le muestra al cliente.
 */
export function resultadoAError(respuesta) {
  const codigo = respuesta?.resultado;
  if (codigo && RESULTADOS_OK.has(codigo)) return null;
  const conocido = codigo ? ERRORES_RESULTADO[codigo] : null;
  if (!conocido) {
    const inesperado = new Error(`Respuesta inesperada de la base: ${JSON.stringify(respuesta)}`);
    inesperado.statusCode = 500;
    return inesperado;
  }
  const [estado, base] = conocido;
  const mensaje = (codigo === "no_anulable" && MENSAJES_NO_ANULABLE[respuesta.motivo]) || base;
  const error = createError(estado, mensaje, codigo);
  if (respuesta.motivo) error.motivo = respuesta.motivo;
  if (respuesta.detalle) error.detalle = respuesta.detalle;
  return error;
}

/** `resultadoAError` y lanza. Devuelve la respuesta si fue exitosa. */
function exigirOk(respuesta) {
  const error = resultadoAError(respuesta);
  if (error) throw error;
  return respuesta;
}

/**
 * Ejecuta `fn(intento)` (leer -> calcular -> RPC) hasta 3 veces mientras la RPC
 * responda `version_cambiada`. Cualquier otro resultado se devuelve tal cual.
 */
export async function conReintentoVersion(fn, { max = MAX_INTENTOS_VERSION } = {}) {
  for (let intento = 0; intento < max; intento += 1) {
    const respuesta = await fn(intento);
    if (respuesta?.resultado !== "version_cambiada") return respuesta;
  }
  throw resultadoAError({ resultado: "version_cambiada" });
}

async function llamarRpc(nombre, args) {
  const { data, error } = await supabase.rpc(nombre, args);
  if (error) throw new Error(`Error en ${nombre}: ${error.message}`);
  return data;
}

// ─── Lectura ───────────────────────────────────────────────────────────────

const noEncontrada = () => createError(404, "Preliquidación no encontrada.", "no_encontrada");

async function leerCabecera(id) {
  const { data, error } = await supabase.from(T_PRELIQ).select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(`Error al leer la preliquidación: ${error.message}`);
  if (!data) throw noEncontrada();
  return data;
}

async function leerLista(tabla, filtros, { orden = "id" } = {}) {
  let q = supabase.from(tabla).select("*");
  for (const [columna, valor] of Object.entries(filtros)) q = q.eq(columna, valor);
  const { data, error } = await q.order(orden);
  if (error) throw new Error(`Error al leer ${tabla}: ${error.message}`);
  return data || [];
}

async function leerRecepciones(ids) {
  if (!ids.length) return [];
  const { data, error } = await supabase.from(T_RECEPCIONES).select("*").in("id", ids);
  if (error) throw new Error(`Error al leer las recepciones: ${error.message}`);
  return data || [];
}

/** Sedes de la preliquidación con los datos de su recepción que usa el plan. */
async function leerSedesConRecepcion(preliquidacionId) {
  const sedes = await leerLista(T_SEDES, { preliquidacion_id: preliquidacionId }, { orden: "orden" });
  const recepciones = await leerRecepciones(sedes.map((s) => s.recepcion_id));
  const porId = new Map(recepciones.map((r) => [String(r.id), r]));
  return sedes.map((s) => ({ ...s, recepcion: porId.get(String(s.recepcion_id)) || null }));
}

/** Fila de sede -> la forma que esperan `planearVinculacion` y `planearDesvinculacion`. */
function aSedePlan(s) {
  return {
    recepcionId: s.recepcion_id,
    animales: Number(s.animales),
    orden: s.orden,
    estado: s.estado,
    motivoBloqueo: s.motivo_bloqueo,
    liberadaAt: s.liberada_at,
    fechaIngreso: s.recepcion?.fecha_ingreso ?? null,
    recibidoAt: s.recepcion?.recibido_at ?? null,
  };
}

const particionar = (sedes) => ({
  sedesFijas: sedes.filter((s) => s.estado !== "vinculada"),
  sedesVinculadas: sedes.filter((s) => s.estado === "vinculada"),
});

/** `reordenar` solo con las vinculadas cuyo slot cambió (la RPC rechaza mover otras). */
function reordenarCambiadas(orden, sedesVinculadas, excluirRecepcionId = null) {
  const actual = new Map(sedesVinculadas.map((s) => [String(s.recepcionId), s.orden]));
  return orden
    .filter((o) => String(o.recepcionId) !== String(excluirRecepcionId))
    .filter((o) => actual.has(String(o.recepcionId)) && actual.get(String(o.recepcionId)) !== o.orden)
    .map((o) => ({ recepcion_id: o.recepcionId, orden: o.orden }));
}

const esEnteroPositivo = (n) => typeof n === "number" && Number.isInteger(n) && n > 0;

// ─── Constructores de plan (contrato de sql/039) ───────────────────────────

/**
 * Plan de `carnes_preliq_vincular`. Puro.
 *
 * `permitirAnterior` (vínculo manual del admin): una preliquidación liquidada acepta un ingreso hasta 2 días
 * antes de su primer ingreso sin mover fecha, corte ni ventana; el plan lleva `anterior: true`. Exige la misma
 * especie (`recepcion.especie`). Sin la bandera el plan es el de siempre.
 *
 * `instante` (solo el vínculo automático y el barrido del corte): momento contra el que se mide el cierre del
 * vínculo. Si la cabecera ya pasó su corte efectivo en ese instante el resultado es `corte_cerrado`; si no, el plan
 * lleva `auto_instante` para que la RPC lo revalide bajo el lock de la cabecera.
 *
 * @param {{cabecera: object, recepcion: {id, fechaIngreso: string, recibidoAt: *, animales: number, especie?: string},
 *   sedes: Array<object>, permitirAnterior?: boolean, instante?: Date|string|null}} p `sedes` ya en la forma de `aSedePlan`
 * @returns {{ok: true, plan: object, ordenVersion: number} | {ok: false, resultado: string}}
 */
export function armarPlanVincular({ cabecera, recepcion, sedes, permitirAnterior = false, instante = null }) {
  if (!esEnteroPositivo(recepcion.animales)) return { ok: false, resultado: "novillos_invalido" };

  const ventana = planearVentana({
    fechaPrimerIngreso: cabecera.fecha_primer_ingreso,
    liquidadaAt: cabecera.liquidada_at,
    fechaIngreso: recepcion.fechaIngreso,
    dias: VENTANA_DIAS,
    corteManual: cabecera.corte_manual ?? null,
    permitirAnterior,
    especie: cabecera.especie,
  });
  if (ventana.anterior && recepcion.especie !== cabecera.especie) return { ok: false, resultado: "especie_recepcion_distinta" };
  // El corte que cuenta es el que RESULTA del vínculo: si fija o adelanta el primer ingreso, el de esa fecha.
  if (instante != null && corteCerroElVinculo(cabecera, instante, recepcion.fechaIngreso)) {
    return { ok: false, resultado: "corte_cerrado" };
  }
  // Res y cerdo no cierran el vínculo por corte: no se manda `auto_instante` y la base no revalida nada.
  const cierraElCorte = !vinculaHastaAgotar(cabecera.especie);

  const { sedesFijas, sedesVinculadas } = particionar(sedes);
  const plan = planearVinculacion({
    animales: Number(cabecera.animales),
    sedesFijas,
    sedesVinculadas,
    candidata: {
      recepcionId: recepcion.id,
      animales: recepcion.animales,
      fechaIngreso: recepcion.fechaIngreso,
      recibidoAt: recepcion.recibidoAt,
    },
  });

  const ordenCandidata = plan.orden.find((o) => String(o.recepcionId) === String(recepcion.id)).orden;
  const excede = plan.candidata === "excede";
  const candidata = { animales: recepcion.animales, orden: ordenCandidata, estado: excede ? "bloqueada" : "vinculada" };
  if (excede) candidata.motivo_bloqueo = "excede_animales";

  return {
    ok: true,
    ordenVersion: cabecera.orden_version,
    plan: {
      fecha_primer_ingreso: ventana.fechaPrimerIngreso,
      ventana_fin: ventana.ventanaFin.toISOString(),
      mueve_fecha: ventana.cambia,
      ...(ventana.anterior ? { anterior: true } : {}),
      ...(instante != null && cierraElCorte ? { auto_instante: new Date(instante).toISOString() } : {}),
      candidata,
      reordenar: reordenarCambiadas(plan.orden, sedesVinculadas, recepcion.id),
      excede: plan.excede.filter((id) => String(id) !== String(recepcion.id)),
      liberadas: plan.liberadas,
      restantes: plan.restantes,
    },
  };
}

/** Plan de `carnes_preliq_desvincular` (M4: incluye `liberadas`). Puro. */
export function armarPlanDesvincular({ cabecera, sedes, recepcionId }) {
  const { sedesFijas, sedesVinculadas } = particionar(sedes);
  const plan = planearDesvinculacion({
    animales: Number(cabecera.animales),
    sedesFijas,
    sedesVinculadas,
    recepcionId,
  });
  if (!plan.ok) return { ok: false, resultado: plan.motivo };
  return {
    ok: true,
    ordenVersion: cabecera.orden_version,
    plan: {
      reordenar: reordenarCambiadas(plan.orden, sedesVinculadas),
      liberadas: plan.liberadas,
      restantes: plan.restantes,
    },
  };
}

/** Plan de `carnes_preliq_actualizar_novillos`: la sede se reubica con los animales nuevos. Puro. */
export function armarPlanNovillos({ cabecera, sedes, recepcionId, animales }) {
  if (!esEnteroPositivo(animales)) return { ok: false, resultado: "novillos_invalido" };
  const conCambio = sedes.map((s) => (String(s.recepcionId) === String(recepcionId) ? { ...s, animales } : s));
  const { sedesFijas, sedesVinculadas } = particionar(conCambio);
  const plan = planearVinculacion({ animales: Number(cabecera.animales), sedesFijas, sedesVinculadas });
  // Una sede ya costeada (fija) consume siempre: si con los animales nuevos el lote
  // se pasa, no hay a quién desbordar; se rechaza en vez de dejar capacidad negativa.
  if (plan.restantes < 0) return { ok: false, resultado: "excede_capacidad" };
  return {
    ok: true,
    ordenVersion: cabecera.orden_version,
    plan: {
      reordenar: reordenarCambiadas(plan.orden, sedesVinculadas),
      excede: plan.excede,
      liberadas: plan.liberadas,
      restantes: plan.restantes,
    },
  };
}

// ─── Operaciones de vinculación ────────────────────────────────────────────

async function leerRecepcion(id) {
  const [recepcion] = await leerRecepciones([id]);
  if (!recepcion) throw createError(404, "Recepción no encontrada.", "sin_recepcion");
  return recepcion;
}

/**
 * Preliquidaciones abiertas de la especie. Para res y cerdo (que eligen la más antigua con animales por vincular) cada
 * una trae `restantes`, calculado con sus sedes en una sola consulta; una especie sin esa regla no lo necesita.
 */
async function leerAbiertasConRestantes(especie) {
  const abiertas = (await leerLista(T_PRELIQ, { especie, estado: "abierta" })) || [];
  if (!vinculaHastaAgotar(especie) || abiertas.length === 0) return abiertas;
  const { data, error } = await supabase.from(T_SEDES).select("*").in("preliquidacion_id", abiertas.map((p) => p.id));
  if (error) throw new Error(`Error al leer las sedes: ${error.message}`);
  return abiertas.map((p) => ({
    ...p,
    restantes: restantesDe(p, (data || []).filter((s) => String(s.preliquidacion_id) === String(p.id))),
  }));
}

/**
 * Instante contra el que se mide el cierre del vínculo automático: el momento en que se cerró la recepción
 * (`recibido_at`), que es el único que trae hora (`fecha_ingreso` es solo el día). Sin él, ahora.
 */
export function instanteDeCierre(recepcion, ahora = new Date()) {
  return recepcion?.recibido_at ?? ahora;
}

/**
 * Vincula una recepción de taller a la preliquidación que le corresponde (o a la
 * indicada). Lee, planea y llama a `carnes_preliq_vincular`; relee si la versión cambió.
 *
 * El vínculo AUTOMÁTICO (sin `preliquidacionId`) se cierra en el corte de la preliquidación: se mide con
 * `instanteDeCierre` y una preliquidación ya pasada de su corte no recibe la recepción (`corte_cerrado`).
 * El vínculo a una preliquidación indicada (el manual del admin) no mira el corte, salvo con `cierraEnCorte`
 * (lo usa el barrido al extender el corte, con `instante` = ahora).
 */
export async function vincularRecepcion(
  recepcionId,
  { preliquidacionId = null, permitirAnterior = false, cierraEnCorte = !preliquidacionId, instante = null } = {},
) {
  const recepcion = await leerRecepcion(recepcionId);
  if (recepcion.preliquidacion_id) throw resultadoAError({ resultado: "ya_vinculada" });
  if (recepcion.solo_visceras) {
    // Sin sede: se asocia por `preliquidacion_id` (ver `vincularViscerasAnticipada`). Solo a mano o por el barrido.
    if (!preliquidacionId) throw resultadoAError({ resultado: "sin_preliquidacion" });
    return vincularViscerasAnticipada(preliquidacionId, recepcion.id);
  }
  const medirEn = cierraEnCorte ? (instante ?? instanteDeCierre(recepcion)) : null;

  return conReintentoVersion(async () => {
    let destino = preliquidacionId;
    if (!destino) {
      const abiertas = await leerAbiertasConRestantes(recepcion.especie);
      const elegida = elegirPreliquidacion({
        abiertas,
        especie: recepcion.especie,
        fechaIngreso: recepcion.fecha_ingreso,
        instante: medirEn,
      });
      if (!elegida.ok) throw resultadoAError({ resultado: elegida.motivo });
      destino = elegida.preliquidacionId;
    }

    const cabecera = await leerCabecera(destino);
    const sedes = (await leerSedesConRecepcion(destino)).map(aSedePlan);
    const armado = armarPlanVincular({
      cabecera,
      recepcion: {
        id: recepcion.id,
        fechaIngreso: recepcion.fecha_ingreso,
        recibidoAt: recepcion.recibido_at,
        animales: Number(recepcion.novillos),
        especie: recepcion.especie,
      },
      sedes,
      permitirAnterior,
      instante: medirEn,
    });
    if (!armado.ok) throw resultadoAError({ resultado: armado.resultado });

    const respuesta = await llamarRpc("carnes_preliq_vincular", {
      p_recepcion_id: recepcion.id,
      p_preliquidacion_id: destino,
      p_orden_version: armado.ordenVersion,
      p_plan: armado.plan,
    });
    return respuesta?.resultado === "version_cambiada" ? respuesta : exigirOk(respuesta);
  });
}

/**
 * ¿Hay una preliquidación abierta de la especie que recibiría esta recepción? Misma regla de elección que
 * `vincularRecepcion` (`elegirPreliquidacion`), SOLO lectura. Sirve para decidir al cerrar la recepción si sus
 * vísceras las lleva la preliquidación; el vínculo real puede fallar después por otros motivos, y quien llama
 * lo comprueba contra la base antes de dar por hecho que no se mandan al cierre.
 *
 * @param {{especie: string, fecha_ingreso: string}} recepcion
 */
export async function recepcionSeVincularia(recepcion) {
  // Solo vísceras: sus vísceras salen al cierre (no esperan una oficial que esa recepción no tiene).
  if (recepcion?.solo_visceras) return false;
  const abiertas = await leerAbiertasConRestantes(recepcion.especie);
  return elegirPreliquidacion({
    abiertas,
    especie: recepcion.especie,
    fechaIngreso: recepcion.fecha_ingreso,
    instante: instanteDeCierre(recepcion),
  }).ok;
}

/** Desvincula una sede que nunca se envió. Las sedes de desborde que ahora caben salen en `liberadas`. */
export async function desvincularSede(sedeId, { preliquidacionId = null } = {}) {
  return conReintentoVersion(async () => {
    const [sede] = await leerLista(T_SEDES, { id: sedeId });
    // Una sede que no es de la preliquidación de la URL se trata como inexistente.
    if (!sede || (preliquidacionId && String(sede.preliquidacion_id) !== String(preliquidacionId))) {
      throw resultadoAError({ resultado: "no_encontrada" });
    }

    const cabecera = await leerCabecera(sede.preliquidacion_id);
    const sedes = (await leerSedesConRecepcion(sede.preliquidacion_id)).map(aSedePlan);
    const armado = armarPlanDesvincular({ cabecera, sedes, recepcionId: sede.recepcion_id });
    if (!armado.ok) throw resultadoAError({ resultado: armado.resultado });

    const respuesta = await llamarRpc("carnes_preliq_desvincular", {
      p_sede_id: sede.id,
      p_orden_version: armado.ordenVersion,
      p_plan: armado.plan,
    });
    return respuesta?.resultado === "version_cambiada" ? respuesta : exigirOk(respuesta);
  });
}

/** Cambia los novillos de una recepción vinculada pasando por la RPC (la sede se reubica). */
export async function actualizarNovillos(recepcionId, novillos) {
  const animales = typeof novillos === "number" ? novillos : Number(novillos);
  if (!esEnteroPositivo(animales)) throw resultadoAError({ resultado: "novillos_invalido" });

  return conReintentoVersion(async () => {
    const recepcion = await leerRecepcion(recepcionId);
    if (!recepcion.preliquidacion_id) throw resultadoAError({ resultado: "no_vinculada" });

    const cabecera = await leerCabecera(recepcion.preliquidacion_id);
    const sedes = (await leerSedesConRecepcion(recepcion.preliquidacion_id)).map(aSedePlan);
    const armado = armarPlanNovillos({ cabecera, sedes, recepcionId, animales });
    if (!armado.ok) throw resultadoAError({ resultado: armado.resultado });

    const respuesta = await llamarRpc("carnes_preliq_actualizar_novillos", {
      p_recepcion_id: recepcionId,
      p_novillos: animales,
      p_orden_version: armado.ordenVersion,
      p_plan: armado.plan,
    });
    return respuesta?.resultado === "version_cambiada" ? respuesta : exigirOk(respuesta);
  });
}

// ─── CRUD de cabecera ──────────────────────────────────────────────────────

export async function listar({ especie, estado } = {}) {
  const filtros = {};
  if (especie) filtros.especie = especie;
  if (estado) filtros.estado = estado;
  return (await leerLista(T_PRELIQ, filtros)).map(sinVentanaSiNoAplica);
}

/** Res y cerdo no tienen ventana: la `ventana_fin` guardada (un centinela, o la de antes de esta regla) no se muestra. */
function sinVentanaSiNoAplica(cabecera) {
  return vinculaHastaAgotar(cabecera?.especie) && cabecera.ventana_fin != null ? { ...cabecera, ventana_fin: null } : cabecera;
}

// `obtener` va más abajo, junto al cálculo que comparte con `previsualizar`.

/**
 * Kilos totales de la preliquidación (res) como texto NUMERIC(12,2): mayor que cero y con hasta dos decimales.
 * Lanza 422 `kilos_invalido` si no lo cumple.
 */
export function kilosTotalesTexto(valor) {
  const invalido = () => resultadoAError({ resultado: "kilos_invalido" });
  let milesimas;
  try {
    milesimas = aMilesimas(valor);
  } catch {
    throw invalido();
  }
  // Hasta dos decimales (milésimas múltiplo de 10) y dentro de NUMERIC(12,2).
  if (milesimas <= 0n || milesimas % 10n !== 0n || milesimas >= 10_000_000_000_000n) throw invalido();
  return milesimasATexto(milesimas).slice(0, -1);
}

/** Crea la cabecera con `carnes_preliq_crear` y devuelve la preliquidación completa. */
export async function crear(especie, datos = {}, { por = null, barrer = barrerAlCrear } = {}) {
  if (!ESPECIES.includes(especie)) throw createError(400, "La especie debe ser res o cerdo.");
  const pDatos = {
    animales: datos.animales,
    animal_en_pie: datos.animal_en_pie ?? 0,
    tercero_id: datos.tercero_id ?? "frigorifico",
    creado_por: por,
  };
  if (datos.kilos_totales !== undefined && datos.kilos_totales !== null) {
    if (especie !== "res") throw resultadoAError({ resultado: "kilos_solo_res" });
    pDatos.kilos_totales = kilosTotalesTexto(datos.kilos_totales);
  }
  if (datos.servicio !== undefined && datos.servicio !== null) {
    pDatos.servicio = datos.servicio;
    // Sin primer ingreso aún no hay corte: el servicio inicial vale como precorte.
    pDatos.servicio_precorte = datos.servicio;
  }
  const respuesta = exigirOk(await llamarRpc("carnes_preliq_crear", { p_especie: especie, p_datos: pDatos }));
  // Las recepciones que se cerraron cuando no había preliquidación abierta entran ahora (ver `barrerAlCrear`).
  const barrido = await barrer(respuesta.preliquidacion_id);
  return { ...(await obtener(respuesta.preliquidacion_id)), barrido };
}

// ─── Vísceras anticipadas (recepciones "solo vísceras", sql/049 + sql/051) ─
//
// A una sede de res pueden llegar solo las vísceras y el taller días después. La recepción de solo vísceras
// manda su CEI al cerrar y NO ocupa sede. Lo normal es que el recibidor la asocie a la recepción del taller
// de esa sede (`taller_recepcion_id`, ver Recepcion.model.js): la sede de ese taller suma esas vísceras
// (`leerViscerasDeTalleres`). Si eso no pasó (el taller no llegó a esa sede, se olvidó asociar), el admin
// puede asociarla a la preliquidación (`preliquidacion_id`, sin sede): su valor suma solo a la utilidad
// total. Nunca las dos (CHECK de sql/051). Se asocia o se suelta solo antes de liquidar.

/** Recepciones de solo vísceras asociadas a la preliquidación, con sus renglones. */
async function leerViscerasAnticipadas(id) {
  const { data, error } = await supabase
    .from(T_RECEPCIONES)
    .select("*")
    .eq("preliquidacion_id", id)
    .eq("solo_visceras", true)
    .order("id");
  if (error) throw new Error(`Error al leer las vísceras anticipadas: ${error.message}`);
  const recepciones = data || [];
  if (recepciones.length === 0) return [];
  const items = await leerRenglones(recepciones.map((r) => r.id));
  return recepciones.map((r) => ({ ...r, items: items.filter((i) => String(i.recepcion_id) === String(r.id)) }));
}

const noAsociable = (mensaje) => createError(409, mensaje, "visceras_anticipadas_no_asociable");

function exigirAsociable(cabecera) {
  if (cabecera.especie !== "res") throw noAsociable("Solo las preliquidaciones de res reciben vísceras anticipadas.");
  if (cabecera.estado !== "abierta" || cabecera.liquidada_at) {
    throw noAsociable("La preliquidación ya se liquidó: las vísceras anticipadas solo se asocian o se quitan antes.");
  }
}

/**
 * Asocia una recepción de solo vísceras (Aprobada, de res, sin preliquidación) a una preliquidación de res
 * abierta y sin liquidar. Si la preliquidación se liquidó mientras tanto, deshace la asociación (el servicio
 * ya se congeló sin ella).
 */
export async function vincularViscerasAnticipada(id, recepcionId) {
  exigirAsociable(await leerCabecera(id));
  const { data, error } = await supabase
    .from(T_RECEPCIONES)
    .update({ preliquidacion_id: id })
    .eq("id", recepcionId)
    .eq("solo_visceras", true)
    .eq("especie", "res")
    .eq("estado", ESTADOS.APROBADO)
    .is("preliquidacion_id", null)
    .is("taller_recepcion_id", null)
    .select("id");
  if (error) throw new Error(`Error al asociar las vísceras anticipadas: ${error.message}`);
  if (!data?.length) {
    throw noAsociable("La recepción no es de solo vísceras cerrada y pendiente (o ya está en otra preliquidación).");
  }
  const despues = await leerCabecera(id);
  if (despues.estado !== "abierta" || despues.liquidada_at) {
    await supabase.from(T_RECEPCIONES).update({ preliquidacion_id: null }).eq("id", recepcionId).eq("preliquidacion_id", id);
    exigirAsociable(despues);
  }
  return { resultado: "visceras_anticipadas", preliquidacion_id: Number(id), recepcion_id: Number(recepcionId) };
}

/**
 * Quita una recepción de solo vísceras de la preliquidación (antes de liquidar). De una anulada también: si la
 * liberación posterior a la anulación falló, la recepción no queda atrapada.
 */
export async function desvincularViscerasAnticipada(id, recepcionId) {
  const cabecera = await leerCabecera(id);
  if (cabecera.estado !== "anulada") exigirAsociable(cabecera);
  const { data, error } = await supabase
    .from(T_RECEPCIONES)
    .update({ preliquidacion_id: null })
    .eq("id", recepcionId)
    .eq("preliquidacion_id", id)
    .eq("solo_visceras", true)
    .select("id");
  if (error) throw new Error(`Error al quitar las vísceras anticipadas: ${error.message}`);
  if (!data?.length) throw resultadoAError({ resultado: "no_vinculada" });
  return { resultado: "desvinculada", preliquidacion_id: Number(id), recepcion_id: Number(recepcionId) };
}

/** Suelta las vísceras anticipadas de una preliquidación anulada: quedan pendientes para otra. Nunca lanza. */
export async function liberarViscerasAnticipadas(id, { log = console } = {}) {
  try {
    const { error } = await supabase
      .from(T_RECEPCIONES)
      .update({ preliquidacion_id: null })
      .eq("preliquidacion_id", id)
      .eq("solo_visceras", true);
    if (error) throw new Error(error.message);
  } catch (e) {
    log.error?.(`Preliquidación ${id}: no se pudieron liberar las vísceras anticipadas (${e?.message}).`);
  }
}

const CAMPOS_ANTES_DE_CONGELAR = ["animales", "animal_en_pie", "servicio_por_animal", "tercero_id", "kilos_totales"];

const congelada = () =>
  createError(
    409,
    "La preliquidación ya se liquidó: solo se puede cargar el servicio. Use recalcular las sedes no enviadas.",
    "preliquidacion_congelada",
  );

/**
 * Escribe campos de la cabecera con control de versión (CAS sobre `version`) y la
 * sube en uno. `permitirCongelada` es solo para el PATCH de servicio.
 */
export async function actualizarCabeceraConVersion(id, cambios, { alLeer } = {}) {
  for (let intento = 0; intento < MAX_INTENTOS_VERSION; intento += 1) {
    const cabecera = await leerCabecera(id);
    if (cabecera.liquidada_at) throw congelada();
    if (alLeer) await alLeer(cabecera);

    const { data, error } = await supabase
      .from(T_PRELIQ)
      .update({ ...cambios, version: cabecera.version + 1 })
      .eq("id", id)
      .eq("version", cabecera.version)
      .select();
    if (error) throw new Error(`Error al actualizar la preliquidación: ${error.message}`);
    if (data && data.length > 0) return data[0];
  }
  throw resultadoAError({ resultado: "version_cambiada" });
}

/** Aviso del PATCH según lo que pasó con la alterna y su saldo (diferencia 0: se corrigió un saldo vigente). */
function avisoDeAlterna(alterna) {
  if (Number(alterna.diferencia) !== 0) return AVISO_SERVICIO_TARDIO;
  return alterna.saldo?.accion === "crear_ajuste"
    ? AVISO_SERVICIO_TARDIO_SALDO_AJUSTE_PENDIENTE
    : AVISO_SERVICIO_TARDIO_SALDO_CORREGIDO;
}

/**
 * PATCH de la preliquidación.
 * - Antes de congelar: servicio (RPC, con corte y desbloqueo) y los campos de cabecera.
 * - Congelada: SOLO `servicio` (siempre tardío); lo demás es 409 `preliquidacion_congelada`.
 */
export async function actualizar(id, cambios = {}, { por = null, encolar = encolarAlerta, log = console } = {}) {
  const cabecera = await leerCabecera(id);
  const camposCabecera = Object.fromEntries(
    CAMPOS_ANTES_DE_CONGELAR.filter((c) => cambios[c] !== undefined).map((c) => [c, cambios[c]]),
  );
  const hayCampos = Object.keys(camposCabecera).length > 0;
  if (cabecera.liquidada_at && hayCampos) throw congelada();
  if (camposCabecera.kilos_totales !== undefined) {
    // null quita los kilos totales (vuelve el reparto por animales). Solo res.
    if (camposCabecera.kilos_totales !== null && cabecera.especie !== "res") throw resultadoAError({ resultado: "kilos_solo_res" });
    camposCabecera.kilos_totales = camposCabecera.kilos_totales === null ? null : kilosTotalesTexto(camposCabecera.kilos_totales);
  }

  if (hayCampos) {
    await actualizarCabeceraConVersion(id, camposCabecera, {
      alLeer: async (leida) => {
        if (camposCabecera.animales === undefined) return;
        const sedes = await leerLista(T_SEDES, { preliquidacion_id: id });
        const consumidas = sedes
          .filter((s) => !(s.estado === "bloqueada" && s.motivo_bloqueo === "excede_animales" && !s.liberada_at))
          .reduce((suma, s) => suma + Number(s.animales), 0);
        if (Number(camposCabecera.animales) < consumidas) {
          throw createError(
            409,
            `La preliquidación ya tiene ${consumidas} animales vinculados; no puede bajar a ${camposCabecera.animales}.`,
            "animales_insuficientes",
          );
        }
        return leida;
      },
    });
  }

  let respuesta = { resultado: "ok" };
  if (cambios.servicio !== undefined && cambios.servicio !== null) {
    respuesta = await conReintentoVersion(async () => {
      const actual = await leerCabecera(id);
      const fecha = actual.fecha_primer_ingreso ?? null;
      const r = await llamarRpc("carnes_preliq_actualizar_servicio", {
        p_id: id,
        p_servicio: cambios.servicio,
        p_por: por,
        p_fecha_primer_ingreso: fecha,
        p_corte: fecha ? corteDePreliquidacion(actual).toISOString() : null,
        p_desbloqueo: desbloqueaServicioCero({
          liquidadaAt: actual.liquidada_at,
          servicioPrecorte: actual.servicio_precorte,
          servicioPorAnimal: actual.servicio_por_animal,
        }),
      });
      return r?.resultado === "version_cambiada" ? r : exigirOk(r);
    });
  }

  // Servicio tardío (REQ-E1): se acepta con aviso y NUNCA se envía nada a SIESA. Con la preliquidación
  // ya liquidada se genera la alterna informativa y el saldo; si aún no se liquida, la alterna la
  // genera `procesarPreliquidacion` justo después de liquidar (R6).
  let alterna = null;
  let aviso = null;
  if (respuesta.resultado === "tardio") {
    if (respuesta.congelada) {
      // El aviso depende de lo que pasó de verdad con la alterna, no de que el servicio sea tardío.
      aviso = AVISO_SERVICIO_TARDIO_REINTENTO;
      try {
        const r = await registrarAlterna(id, { por, encolar, log });
        if (r.resultado === "ok") {
          alterna = r.alterna;
          aviso = avisoDeAlterna(r.alterna);
        } else if (r.resultado === "ya_registrada") {
          aviso = AVISO_SERVICIO_TARDIO;
        } else if (r.resultado === "sin_diferencia") {
          aviso = AVISO_SERVICIO_TARDIO_SIN_DIFERENCIA;
        }
      } catch (error) {
        // El servicio ya quedó guardado: la próxima corrida reintenta la alterna.
        log.error?.(`No se pudo registrar la alterna de la preliquidación ${id}: ${error?.message}`);
      }
    } else {
      aviso = respuesta.desbloqueo ? AVISO_SERVICIO_DESBLOQUEO : AVISO_SERVICIO_TARDIO_SIN_LIQUIDAR;
    }
  }

  return { ...respuesta, preliquidacion: await leerCabecera(id), alterna, aviso };
}

/** Tope de recepciones que revisa un barrido (el resto se vincula a mano o con el siguiente cambio de cierre). */
const MAX_BARRIDO = 200;

/**
 * Tiempo máximo que un barrido empieza vínculos nuevos: la petición de `fijarCorte` corre en una función
 * serverless con tope de duración, y el corte ya está guardado. Lo que no alcance queda sin revisar y se
 * informa para repetir el guardado del cierre (cada recepción vinculada sale de los pendientes).
 */
export const PRESUPUESTO_BARRIDO_MS = 20_000;

const MS_HORA = 60 * 60 * 1000;
/** `YYYY-MM-DD` (Bogotá, UTC-5 fijo) de un instante. */
const diaBogota = (instante) => new Date(new Date(instante).getTime() - 5 * MS_HORA).toISOString().slice(0, 10);

/**
 * Recepciones finalizadas de la especie que el cierre anterior dejó fuera: Aprobadas, sin `preliquidacion_id`
 * ni `liquidacion_id` (flujo anterior), cerradas (`recibido_at`) desde `desde` (el corte que ya había pasado cuando
 * se extendió por primera vez: `barrido_desde`, o el corte efectivo anterior; una anterior a él no la dejó fuera el cierre: la desvinculó un admin o nunca le
 * correspondió), con ingreso desde el primer ingreso hasta el fin de su ventana (nunca antes: el barrido no
 * mueve la fecha de inicio). Los filtros van en la consulta, antes del límite. Más antiguas primero.
 */
export async function leerPendientesDeVincular(cabecera, { limite = MAX_BARRIDO, desde = null } = {}) {
  if (!cabecera.fecha_primer_ingreso) return [];
  let consulta = supabase
    .from(T_RECEPCIONES)
    .select("*")
    .eq("especie", cabecera.especie)
    .eq("estado", ESTADOS.APROBADO)
    .is("preliquidacion_id", null)
    .is("liquidacion_id", null)
    .gte("fecha_ingreso", cabecera.fecha_primer_ingreso);
  const conVentana = !vinculaHastaAgotar(cabecera.especie);
  if (conVentana && cabecera.ventana_fin) consulta = consulta.lte("fecha_ingreso", diaBogota(cabecera.ventana_fin));
  if (desde) consulta = consulta.gte("recibido_at", new Date(desde).toISOString());
  const { data, error } = await consulta.order("fecha_ingreso").order("recibido_at").order("id").limit(limite);
  if (error) throw new Error(`Error al leer las recepciones pendientes: ${error.message}`);
  // Las de solo vísceras no ocupan sede: se asocian al taller (sql/051) o, a mano, a la preliquidación.
  return (data || []).filter(
    (r) => !r.solo_visceras && (!conVentana || enVentana({ ingreso: r.fecha_ingreso, ventanaFin: cabecera.ventana_fin })),
  );
}

/**
 * Barrido tras mover el corte: vincula a la preliquidación las recepciones que el cierre anterior dejó fuera y que
 * ahora caben (mismas guardas del vínculo automático: ventana, capacidad, legado, versiones y cierre en el corte
 * medido en `ahora`). Cada recepción pasa por `vincularRecepcion` (RPC bajo lock), así que dos barridos o un
 * finalizar concurrente no duplican: la que ya se vinculó responde `ya_vinculada` y se informa como rechazada.
 *
 * - Solo se revisan las recepciones cerradas desde `barrido_desde` (columna de la preliquidación: el corte que ya
 *   había pasado cuando se extendió por primera vez; no avanza, así que repetir el guardado reanuda lo que quedó:
 *   presupuesto agotado, tope de recepciones o rechazos transitorios). Sin ella, desde `corteAnterior` (corte
 *   efectivo previo al cambio). Las cerradas antes del primer cierre (p. ej. desvinculadas por un admin) no se tocan.
 * - Con el módulo apagado (`motivoApagado`) no se barre: se devuelve `omitido` con el motivo.
 * - Pasado `PRESUPUESTO_BARRIDO_MS` no se inician más vínculos: `presupuesto_agotado` y `pendientes_sin_revisar`.
 *
 * Una recepción que no entra no frena a las demás. Nunca lanza por una recepción; si la lectura de pendientes
 * falla se devuelve `error` (el corte ya quedó guardado).
 *
 * @returns {Promise<{revisadas: number, vinculadas: Array<{recepcion_id, resultado: string}>,
 *   rechazadas: Array<{recepcion_id, codigo: string|null, error: string}>, pendientes_sin_revisar: number,
 *   presupuesto_agotado: boolean, omitido?: string, error?: string}>}
 */
export async function barrerPendientes(
  id,
  {
    ahora = new Date(),
    corteAnterior = null,
    leerPendientes = leerPendientesDeVincular,
    vincular = vincularRecepcion,
    leerRestantes = leerRestantesDeLaPreliquidacion,
    apagado = () => motivoApagado(),
    reloj = () => Date.now(),
    presupuestoMs = PRESUPUESTO_BARRIDO_MS,
    log = console,
  } = {},
) {
  const resultado = { revisadas: 0, vinculadas: [], rechazadas: [], pendientes_sin_revisar: 0, presupuesto_agotado: false };
  const motivo = apagado();
  if (motivo) return { ...resultado, omitido: motivo };
  const inicio = reloj();
  try {
    const cabecera = await leerCabecera(id);
    if (cabecera.estado !== "abierta" || corteCerroElVinculo(cabecera, ahora)) return resultado;
    // Cota inferior: la persistida (`barrido_desde`, fijada por la base la primera vez que se extiende un corte ya
    // pasado y que nunca avanza) manda, para que guardar el cierre de nuevo reanude el barrido; sin ella, el
    // corte efectivo previo al cambio.
    const pendientes = await leerPendientes(cabecera, { desde: cabecera.barrido_desde ?? corteAnterior });
    resultado.revisadas = pendientes.length;
    for (const [i, recepcion] of pendientes.entries()) {
      if (reloj() - inicio >= presupuestoMs) {
        resultado.presupuesto_agotado = true;
        resultado.pendientes_sin_revisar = pendientes.length - i;
        break;
      }
      // Res vincula hasta agotar los animales: el barrido manda cada pendiente a ESTA preliquidación, así que al
      // quedarse sin cupo se detiene. Lo que sobra queda pendiente para otra abierta con cupo (el vínculo automático
      // la elige) en vez de crear sedes en desborde con alertas.
      if (vinculaHastaAgotar(cabecera.especie)) {
        let restantes = null;
        try {
          restantes = await leerRestantes(cabecera);
        } catch (error) {
          log.warn?.(`Barrido: no se pudieron leer los restantes de la preliquidación ${id}: ${error?.message}`);
        }
        if (restantes != null && restantes <= 0) {
          resultado.sin_cupo = pendientes.length - i;
          break;
        }
      }
      try {
        const r = await vincular(recepcion.id, { preliquidacionId: id, cierraEnCorte: true, instante: ahora });
        resultado.vinculadas.push({ recepcion_id: recepcion.id, resultado: r?.resultado ?? "vinculada" });
      } catch (error) {
        if (!error?.expose) log.error?.(`Barrido del corte: la recepción ${recepcion.id} falló: ${error?.message}`);
        resultado.rechazadas.push({
          recepcion_id: recepcion.id,
          codigo: error?.codigo ?? null,
          error: error?.expose ? error.message : "No se pudo vincular por un error inesperado.",
        });
      }
    }
  } catch (error) {
    log.error?.(`Barrido del corte de la preliquidación ${id} falló: ${error?.message}`);
    resultado.error = "No se pudieron revisar las recepciones pendientes; vincúlelas a mano.";
  }
  return resultado;
}

/** Animales por vincular de una preliquidación (sus sedes leídas ahora): para detener el barrido de res al llenarse. */
async function leerRestantesDeLaPreliquidacion(cabecera) {
  const { data, error } = await supabase.from(T_SEDES).select("*").eq("preliquidacion_id", cabecera.id);
  if (error) throw new Error(`Error al leer las sedes: ${error.message}`);
  return restantesDe(cabecera, data || []);
}

/**
 * Tope hacia atrás del cierre (`recibido_at`) que mira el barrido al crear. Manda el más reciente entre este tope y
 * el corte de la preliquidación anterior, así que nunca recoge lo que ya tuvo la suya; el tope solo evita recoger
 * recepciones viejas olvidadas cuando no hay anterior. Era 2 días: cuando se anulaba
 * y rehacía una preliquidación, sus recepciones pasaban el tope y había que vincularlas a mano (dic-2026, #39/#40 y
 * #41/#42).
 */
export const DIAS_BARRIDO_AL_CREAR = 30;

/**
 * Recepciones que el barrido al CREAR una preliquidación intenta vincular: las finalizadas de la especie sin
 * preliquidación ni liquidación, cerradas (`recibido_at`) después del corte efectivo de la preliquidación anterior
 * de la especie (no anulada; sin ella, en los últimos `DIAS_BARRIDO_AL_CREAR` días) y con ingreso HOY (Bogotá). Son
 * las que se cerraron cuando no había ninguna preliquidación abierta que las recibiera. Una cerrada antes de ese corte
 * ya tuvo su preliquidación (o un admin la desvinculó a propósito) y no se toca. Solo las de hoy: la de un día anterior
 * tendría como corte las 21:30 de ese día, ya pasado, y el vínculo la rechazaría (se vincula a mano). Más antiguas
 * primero, como el vínculo automático.
 *
 * Res (`vinculaHastaAgotar`): el corte ya no cierra el vínculo, así que entran también las de un ingreso anterior a hoy
 * (dentro de la cota de `recibido_at`); `armarPlanVincular` fija el primer ingreso con la más antigua y el resto se
 * vincula hasta agotar los animales.
 *
 * Límite conocido: una recepción cerrada después del corte de la anterior (hasta `DIAS_BARRIDO_AL_CREAR` días atrás)
 * que un admin desvinculó a propósito se vuelve a recoger (la base no guarda la desvinculación). Queda en
 * `barrido.vinculadas`; si sobra, se desvincula a mano.
 */
export async function leerPendientesAlCrear(cabecera, { limite = MAX_BARRIDO, ahora = new Date() } = {}) {
  const { data: previas, error: errorPrevia } = await supabase
    .from(T_PRELIQ)
    .select("*")
    .eq("especie", cabecera.especie)
    .neq("estado", "anulada")
    .lt("id", cabecera.id)
    .not("fecha_primer_ingreso", "is", null)
    .order("id", { ascending: false })
    .limit(1);
  if (errorPrevia) throw new Error(`Error al leer la preliquidación anterior: ${errorPrevia.message}`);

  const desdeFecha = new Date(new Date(ahora).getTime() - DIAS_BARRIDO_AL_CREAR * 24 * MS_HORA);
  const corteAnterior = previas?.[0] ? corteDePreliquidacion(previas[0]) : null;
  const desde = corteAnterior && corteAnterior.getTime() > desdeFecha.getTime() ? corteAnterior : desdeFecha;

  let consulta = supabase
    .from(T_RECEPCIONES)
    .select("*")
    .eq("especie", cabecera.especie)
    .eq("estado", ESTADOS.APROBADO)
    .is("preliquidacion_id", null)
    .is("liquidacion_id", null)
    .gte("recibido_at", desde.toISOString());
  if (!vinculaHastaAgotar(cabecera.especie)) consulta = consulta.gte("fecha_ingreso", diaBogota(ahora));
  const { data, error } = await consulta
    .order("fecha_ingreso")
    .order("recibido_at")
    .order("id")
    .limit(limite);
  if (error) throw new Error(`Error al leer las recepciones pendientes: ${error.message}`);
  return (data || []).filter((r) => !r.solo_visceras);
}

/**
 * Barrido al CREAR: vincula a la preliquidación nueva las recepciones que se cerraron antes de que existiera
 * (`leerPendientesAlCrear`). Es `barrerPendientes` con otra lectura: mismas guardas (capacidad, ventana, versión y
 * cierre del vínculo medido ahora: una recepción de un día cuyo corte de las 21:30 ya pasó no entra, se vincula a
 * mano). Nunca lanza: crear la preliquidación no falla por el barrido.
 */
export async function barrerAlCrear(id, { ahora = new Date(), ...opciones } = {}) {
  return barrerPendientes(id, {
    ahora,
    leerPendientes: (cabecera, { limite } = {}) => leerPendientesAlCrear(cabecera, { limite, ahora }),
    ...opciones,
  });
}

/**
 * Fija (`corte` = ISO con desfase) o restablece (`corte = null`) el corte manual de una preliquidación abierta,
 * liquidada o no (en una ya liquidada sirve para extenderlo y dejar entrar a las recepciones tardías). Valida con
 * `validarCorteManual` (pura) y persiste con `carnes_preliq_fijar_corte`, que revalida bajo el lock de la
 * cabecera: la corrida programada, un `crear` y este cambio no pueden pisarse.
 *
 * Con el corte ya guardado y en el futuro barre las recepciones pendientes (`barrerPendientes`); volver a guardar
 * el mismo cierre repite el barrido sobre lo que quedó sin vincular. Devuelve la
 * preliquidación como `obtener` (con `corte`, `corte_automatico` y `corte_manual`) más `barrido`.
 */
export async function fijarCorte(id, corte, { por = null, ahora = new Date(), barrer = barrerPendientes } = {}) {
  let corteAnterior = null;
  await conReintentoVersion(async () => {
    const cabecera = await leerCabecera(id);
    corteAnterior = corteDePreliquidacion(cabecera);
    const sedes = await leerSedesConRecepcion(id);
    const otras = await leerLista(T_PRELIQ, { especie: cabecera.especie, estado: "abierta" });
    const validado = validarCorteManual({ corte, preliq: cabecera, sedes, otras, ahora });
    if (!validado.ok) throw createError(validado.estado, validado.mensaje, validado.codigo);
    const r = await llamarRpc("carnes_preliq_fijar_corte", {
      p_id: id,
      p_version: cabecera.version,
      p_orden_version: cabecera.orden_version,
      p_corte: validado.corteManual ? validado.corteManual.toISOString() : null,
      p_corte_automatico: validado.corteAutomatico.toISOString(),
      p_ventana_fin: validado.ventanaFin.toISOString(),
      p_por: por,
    });
    return r?.resultado === "version_cambiada" ? r : exigirOk(r);
  });
  const barrido = await barrer(id, { ahora, corteAnterior });
  return { ...(await obtener(id)), barrido };
}

/** Reemplaza los gastos manuales (solo antes de congelar) y sube la versión al final. */
export async function guardarGastos(id, filas = []) {
  const cabecera = await leerCabecera(id);
  if (cabecera.liquidada_at) throw congelada();

  const anteriores = await leerLista(T_GASTOS, { preliquidacion_id: id });
  if (filas.length) {
    const nuevas = filas.map((f, i) => ({
      preliquidacion_id: id,
      concepto: f.concepto,
      valor: f.valor,
      signo: f.signo ?? 1,
      orden: i,
    }));
    const { error } = await supabase.from(T_GASTOS).insert(nuevas);
    if (error) throw new Error(`Error al guardar los gastos: ${error.message}`);
  }
  if (anteriores.length) {
    const { error } = await supabase
      .from(T_GASTOS)
      .delete()
      .in("id", anteriores.map((g) => g.id));
    if (error) throw new Error(`Error al reemplazar los gastos: ${error.message}`);
  }
  // La versión se sube DESPUÉS de escribir: una liquidación que leyó los gastos
  // viejos (o a medias) lleva la versión vieja y la RPC la rechaza.
  await actualizarCabeceraConVersion(id, {});
  return obtener(id);
}

// ─── Configuración por especie ─────────────────────────────────────────────

function exigirEspecie(especie) {
  if (!ESPECIES.includes(especie)) throw createError(400, "La especie debe ser res o cerdo.");
}

export async function obtenerConfig(especie) {
  exigirEspecie(especie);
  const [fila] = await leerLista(T_CONFIG, { especie }, { orden: "especie" });
  if (!fila) throw createError(404, "No hay configuración para esa especie.", "no_encontrada");
  return fila;
}

/** El servicio por animal predeterminado tiene que ser > 0 (T3). No toca preliquidaciones existentes. */
export async function guardarConfig(especie, { servicio_por_animal: servicio } = {}) {
  exigirEspecie(especie);
  let centavos;
  try {
    centavos = aCentavos(servicio);
  } catch {
    throw createError(422, "El servicio por animal debe ser un valor numérico.", "servicio_invalido");
  }
  if (centavos <= 0n) {
    throw createError(422, "El servicio por animal debe ser mayor que cero.", "servicio_invalido");
  }
  const { error } = await supabase
    .from(T_CONFIG)
    .update({ servicio_por_animal: centavosATexto(centavos) })
    .eq("especie", especie);
  if (error) throw new Error(`Error al guardar la configuración: ${error.message}`);
  return obtenerConfig(especie);
}

// ─── Cálculo (lectura de contexto + funciones puras; no escribe) ───────────

const ES_PRODUCTO = (i) => i.tipo === "carne" || i.tipo === "adicional";

/**
 * Reparto del gasto por kilos: solo res con `kilos_totales` cargado. Sin él (todas las anteriores a sql/053) el reparto
 * es por animales, exactamente como antes. Cerdo nunca reparte por kilos.
 */
export const repartePorKilos = (cabecera) =>
  cabecera?.especie === "res" && cabecera.kilos_totales != null && Number(cabecera.kilos_totales) > 0;
const ESTADOS_CON_MONTO_FIJO = new Set(["enviando", "enviada", "sin_confirmar"]);

/** Un desborde sin liberar no consume animales ni recibe monto. */
const esDesborde = (s) => s.estado === "bloqueada" && s.motivo_bloqueo === "excede_animales" && !s.liberada_at;
const desbordeLiberado = (s) => s.estado === "bloqueada" && s.motivo_bloqueo === "excede_animales" && Boolean(s.liberada_at);
const noCosteable = (s) => s.estado === "bloqueada" && !desbordeLiberado(s);

/**
 * Única regla para decidir si el costeo guardado de una sede es autoritativo (lo usan `obtener` y `hojaSede`).
 * Congelada: hay `gasto_sede` guardado Y la liquidación no lo va a cambiar: estado de monto fijo, o costeo
 * vigente (`costeoVigente`, la misma guarda de `planearEnvios`), salvo un desborde liberado, que `procesar`
 * recostea (`debeCostearse`). Una sede bloqueada con costeo vigente conserva lo guardado: `armarPlanCongelar`
 * guarda los montos también en los resultados bloqueados y ninguna ruta la recostea.
 * `guardadoDesactualizado`: hay costeo guardado que no se muestra por no ser vigente; quien lo expone como
 * `costeo_previo_obsoleto` debe exigir además que exista un plan vivo para la sede.
 *
 * @returns {{congelada: boolean, guardadoDesactualizado: boolean}}
 */
function estadoCosteoSede(fila, cabecera) {
  const tieneCosteoGuardado = fila.gasto_sede != null;
  const vigente = costeoVigente(fila, cabecera);
  const congelada = tieneCosteoGuardado && (ESTADOS_CON_MONTO_FIJO.has(fila.estado) || (vigente && !desbordeLiberado(fila)));
  return { congelada, guardadoDesactualizado: tieneCosteoGuardado && !congelada && !vigente };
}

/** Todo lo que el cálculo necesita de la preliquidación, leído una sola vez. */
async function leerContexto(id) {
  const cabecera = await leerCabecera(id);
  const [gastos, saldos, sedes, retomas, viscerasAnticipadas] = await Promise.all([
    leerLista(T_GASTOS, { preliquidacion_id: id }, { orden: "orden" }),
    leerLista(T_SALDOS, { destino_preliquidacion_id: id, estado: "pendiente" }),
    leerSedesConRecepcion(id),
    cabecera.especie === "cerdo" ? leerLista(T_RETOMAS, { preliquidacion_id: id }) : Promise.resolve([]),
    cabecera.especie === "res" ? leerViscerasAnticipadas(id) : Promise.resolve([]),
  ]);
  return { cabecera, gastos, saldos, sedes, retomas, viscerasAnticipadas };
}

/**
 * Gasto total de la cabecera. Ya liquidada, el gasto está CONGELADO en la cabecera
 * (`gasto_total_aplicado`): los saldos pasaron a `aplicado` y no se vuelven a sumar.
 * Sin liquidar se calcula con `gastoTotal` (única implementación de la fórmula).
 */
function gastoDeCabecera({ cabecera, gastos, saldos }) {
  if (cabecera.liquidada_at && cabecera.gasto_total_aplicado != null) {
    const gastoTotalCent = aCentavos(cabecera.gasto_total_aplicado);
    const servicioAplicadoCent = aCentavos(cabecera.servicio_aplicado ?? 0);
    const costoPorAnimalCent = aCentavos(cabecera.costo_por_animal ?? 0);
    return {
      servicioAplicadoCent,
      gastoTotalCent,
      costoPorAnimalCent,
      saldoIds: [],
      plan: {
        servicio_aplicado: centavosATexto(servicioAplicadoCent),
        gasto_total: centavosATexto(gastoTotalCent),
        costo_por_animal: centavosATexto(costoPorAnimalCent),
        saldo_ids: [],
      },
    };
  }
  return gastoTotal({
    animalEnPie: cabecera.animal_en_pie,
    servicioPrecorte: cabecera.servicio_precorte,
    servicioPorAnimal: cabecera.servicio_por_animal,
    animales: Number(cabecera.animales),
    gastos,
    saldos,
  });
}

/** Renglones de las recepciones, en una sola consulta. */
async function leerRenglones(recepcionIds) {
  const { data, error } = await supabase.from(T_ITEMS).select("*").in("recepcion_id", recepcionIds).order("orden");
  if (error) throw new Error(`Error al leer los renglones de las recepciones: ${error.message}`);
  return data || [];
}

/**
 * Gasto total, monto de cada sede y su costeo, con las funciones puras de
 * `src/shared` (única implementación: el frontend NO recalcula nada). Solo lee los
 * renglones de las sedes costeables.
 *
 * @param {object} contexto el de `leerContexto`; opcionalmente `items` (renglones ya leídos de las recepciones)
 * @returns {Promise<{gasto: object, resumen: object, porSede: Map<string, object>, detalle: Map<string, object>}>}
 *   `porSede` va vacío cuando hay un bloqueo de cabecera (`servicio_cero`). `detalle` guarda el
 *   costeo final (`calcularCosteo`) de cada sede: sus renglones son los que se congelan.
 */
async function calcular({
  cabecera,
  gastos,
  saldos,
  sedes: sedesTodas,
  retomas,
  items: itemsLeidos,
  viscerasAnticipadas = [],
}) {
  const gasto = gastoDeCabecera({ cabecera, gastos, saldos });

  const porKilos = repartePorKilos(cabecera);
  const resumen = {
    servicio_aplicado: centavosATexto(gasto.servicioAplicadoCent),
    gasto_total: centavosATexto(gasto.gastoTotalCent),
    costo_por_animal: centavosATexto(gasto.costoPorAnimalCent),
    bloqueo: gasto.bloqueo ?? null,
    base_reparto: porKilos ? "kilos" : "animales",
  };
  if (porKilos) resumen.kilos_totales = milesimasATexto(aMilesimas(cabecera.kilos_totales)).slice(0, -1);
  const porSede = new Map();
  const detalle = new Map();
  if (gasto.bloqueo) return { gasto, resumen, porSede, detalle };

  const sedes = sedesTodas.filter((s) => !esDesborde(s)).sort((a, b) => a.orden - b.orden);
  const montoFijo = (s) => (ESTADOS_CON_MONTO_FIJO.has(s.estado) && s.gasto_sede != null ? aCentavos(s.gasto_sede) : null);
  // Por kilos, además de las enviadas, es fijo el monto de toda sede con costeo guardado vigente: es el que se enviará
  // (`planearEnvios` usa el costeo guardado mientras sea vigente). Los kilos pueden cambiar sin subir `orden_version`,
  // así que volver a repartirla "en vivo" asignaría de más: sus vecinas se calculan sobre lo que ella ya tiene fijado.
  // Por animal no hace falta: los animales de una sede no cambian, el reparto vigente es siempre el mismo.
  const montoFijoKilos = (s) => (estadoCosteoSede(s, cabecera).congelada && s.gasto_sede != null ? aCentavos(s.gasto_sede) : null);

  // Reparto por kilos: `kilos` de cada sede son los cortes pesados en su recepción (carne + adicional, sin vísceras),
  // los mismos que muestra `consolidadoSede`. Hay que leer los renglones antes de repartir.
  let itemsReparto = itemsLeidos;
  let repartoKilos = null;
  let montos;
  if (porKilos) {
    if (!itemsReparto) {
      const ids = sedes.filter((s) => !noCosteable(s) && s.recepcion_id != null).map((s) => s.recepcion_id);
      itemsReparto = ids.length ? await leerRenglones(ids) : [];
    }
    repartoKilos = montoSedesPorKilos(
      sedes.map((s) => ({
        sedeId: s.id,
        kilos: consolidadoSede(s, itemsReparto).kilos,
        bloqueada: noCosteable(s),
        gastoSedeCentFijo: montoFijoKilos(s),
      })),
      { gastoTotalCent: gasto.gastoTotalCent, kilosTotales: cabecera.kilos_totales },
    );
    montos = repartoKilos.porSede;
    Object.assign(resumen, {
      kilos_asignados: milesimasATexto(repartoKilos.kilosRecibidosMil),
      kilos_pendientes: milesimasATexto(repartoKilos.kilosPendientesMil),
      kilos_excedentes: milesimasATexto(repartoKilos.kilosExcedentesMil),
      kilos_base_reparto: milesimasATexto(repartoKilos.kilosBaseMil),
      gasto_asignado_kilos: centavosATexto(repartoKilos.gastoAsignadoCent),
      gasto_pendiente_kilos: centavosATexto(repartoKilos.gastoPendienteCent),
    });
  } else {
    montos = montoSedes(
      sedes.map((s) => ({
        sedeId: s.id,
        animales: Number(s.animales),
        bloqueada: noCosteable(s),
        gastoSedeCentFijo: montoFijo(s),
      })),
      { gastoTotalCent: gasto.gastoTotalCent, animales: Number(cabecera.animales) },
    );
  }
  const montoPorSede = new Map(montos.map((m) => [String(m.sedeId), m.gastoSedeCent]));

  const costeables = sedes.filter((s) => montoPorSede.has(String(s.id)));
  // `obtener` ya leyó los renglones de TODAS las sedes (una consulta) para el consolidado: se reutilizan.
  const items = itemsReparto ?? (costeables.length ? await leerRenglones(costeables.map((s) => s.recepcion_id)) : []);

  const retomasPorSede = new Map(
    cabecera.especie === "cerdo"
      ? valorRetomasSedes(
          retomas,
          costeables.map((s) => ({ sedeId: s.id, animales: Number(s.animales), bloqueada: false })),
          Number(cabecera.animales),
        ).map((r) => [String(r.sedeId), r.valorRetomasCent])
      : [],
  );

  // Vísceras anticipadas asociadas a la recepción del taller de cada sede (sql/051): cuentan como suyas.
  const anticipadasDeTaller =
    cabecera.especie === "res" ? await leerViscerasDeTalleres(costeables.map((s) => s.recepcion_id)) : new Map();

  const entradas = costeables.map((s) => {
    const itemsSede = items.filter((i) => String(i.recepcion_id) === String(s.recepcion_id));
    // Con vísceras anticipadas asociadas, las del taller no cuentan (ya entraron con aquella recepción):
    // así una corrección posterior de las vísceras del taller no las suma dos veces.
    const anticipadas = anticipadasDeTaller.get(String(s.recepcion_id))?.items ?? null;
    return {
      sede: s,
      costeo: {
        items: itemsSede.filter(ES_PRODUCTO),
        gastoSedeCent: montoPorSede.get(String(s.id)),
        especie: cabecera.especie,
        valorVicerasCent: valorVicerasSede(
          { items: anticipadas ? [...itemsSede.filter((i) => i.tipo !== "vicera"), ...anticipadas] : itemsSede },
          cabecera.especie,
        ),
        valorRetomasCent: retomasPorSede.get(String(s.id)) ?? 0n,
      },
    };
  });

  // Las vísceras anticipadas (recepciones de solo vísceras, sin sede) suman a la utilidad total.
  const anticipadasCent = viscerasAnticipadas.reduce((acc, r) => acc + valorVicerasSede(r, "res"), 0n);
  if (anticipadasCent !== 0n) resumen.visceras_anticipadas = centavosATexto(anticipadasCent);

  // Res: la utilidad total / 2 se reparte por participación en la compra (ver ESPECIES_SERVICIO_GLOBAL).
  // Límite conocido: el servicio de una sede depende de las demás; una sede ya congelada no se recostea
  // si después cambia otra (p. ej. una bloqueada que se libera). El flujo normal liquida todas juntas al corte.
  let servicioPorSede = null;
  let utilidadTotalNegativa = null;
  if (ESPECIES_SERVICIO_GLOBAL.has(cabecera.especie) && entradas.length > 0) {
    const utilidadTotalCent =
      entradas.reduce((acc, e) => acc + utilidadDeSede(e.costeo).utilidadCent, 0n) + anticipadasCent;
    servicioPorSede = servicioCompraGlobal(
      entradas.map(({ sede }) => ({
        sedeId: sede.id,
        animales: Number(sede.animales),
        servicioCentFijo:
          ESTADOS_CON_MONTO_FIJO.has(sede.estado) && sede.servicio_compra != null ? aCentavos(sede.servicio_compra) : null,
      })),
      // Denominador: los animales de las sedes que aportan utilidad, para repartir el 100 % de ese servicio
      // (con la cabecera completa, una vinculación parcial dejaría servicio sin asignar).
      { utilidadTotalCent, animales: entradas.reduce((acc, { sede }) => acc + Number(sede.animales), 0) },
    ).porSede;
    // Una utilidad total negativa ya NO bloquea: el taller se costea y se envía, y solo genera una novedad.
    if (utilidadTotalCent < 0n) utilidadTotalNegativa = centavosATexto(utilidadTotalCent);
  }

  for (const { sede: s, costeo: entrada } of entradas) {
    const costeo = costearSede({
      ...entrada,
      servicioCompraCent: servicioPorSede ? servicioPorSede.get(String(s.id)) : null,
    });
    porSede.set(String(s.id), { ...costeo.plan, bloqueos: costeo.bloqueos });
    detalle.set(String(s.id), costeo.costeoFinal);
  }
  return {
    gasto,
    resumen,
    porSede,
    detalle,
    anticipadasDeTaller,
    utilidadTotalNegativa,
    kilosBaseMil: repartoKilos ? repartoKilos.kilosBaseMil : null,
    // Sedes que entraron al reparto por kilos (las bloqueadas y los desbordes no): solo ellas llevan `porcentaje_kilos`.
    sedesEnRepartoKilos: repartoKilos ? new Set(repartoKilos.porSede.map((m) => String(m.sedeId))) : null,
  };
}

/**
 * Detalle de las vísceras anticipadas asociadas a cada taller (para mostrar en el panel): por recepción de origen,
 * su fecha, el estado de su CEI en SIESA, cada víscera con su valor en pesos (cantidad x costo_base, la misma
 * valoración de `valorVicerasSede`) y el subtotal. Solo lectura: nunca lanza (un fallo deja la lista vacía).
 * @returns {Promise<Map<string, Array<{recepcion_id: number, fecha_ingreso: string|null, siesa: string|null, items: object[], valor: string}>>>}
 */
async function detalleViscerasAnticipadas(tallerIds) {
  const porTaller = new Map();
  const ids = [...new Set((tallerIds ?? []).filter((id) => id != null))];
  if (!ids.length) return porTaller;
  try {
    const { data, error } = await supabase
      .from(T_RECEPCIONES)
      .select("id, taller_recepcion_id, fecha_ingreso")
      .in("taller_recepcion_id", ids);
    if (error) throw new Error(error.message);
    const origenes = data || [];
    if (!origenes.length) return porTaller;
    const renglones = await leerRenglones(origenes.map((r) => r.id));
    let estadoCei = async () => null;
    try {
      const { estadoCeiVisceras } = await import("./SiesaEnvio.model.js");
      estadoCei = estadoCeiVisceras;
    } catch {
      // Sin el modelo de SIESA el estado queda desconocido (null), no se cae la lectura.
    }
    for (const origen of origenes) {
      const visceras = renglones.filter((i) => String(i.recepcion_id) === String(origen.id) && i.tipo === "vicera" && Number(i.cantidad) > 0);
      let siesa = null;
      try {
        siesa = (await estadoCei(origen.id)) ?? null;
      } catch {
        siesa = null;
      }
      const clave = String(origen.taller_recepcion_id);
      const lista = porTaller.get(clave) ?? [];
      lista.push({
        recepcion_id: origen.id,
        fecha_ingreso: origen.fecha_ingreso ?? null,
        siesa,
        items: visceras.map((i) => ({
          descripcion: i.descripcion ?? null,
          cantidad: Number(i.cantidad),
          unidad: i.unidad ?? null,
          valor: centavosATexto(valorVicerasSede({ items: [i] }, "res")),
        })),
        valor: centavosATexto(valorVicerasSede({ items: visceras }, "res")),
      });
      porTaller.set(clave, lista);
    }
  } catch (error) {
    console.warn(`No se pudo leer el detalle de las vísceras anticipadas: ${error?.message}`);
  }
  return porTaller;
}

/**
 * Vísceras del PROPIO taller de una sede (res sin vísceras anticipadas asociadas): cada víscera con su valor y el
 * subtotal, con la misma valoración que produce `valor_viceras` (`valorVicerasSede`: cantidad x costo base), así que
 * el subtotal coincide con el de la sede. Solo lectura sobre renglones ya leídos: no consulta nada.
 *
 * `null` (nunca contradice `valor_viceras`) si: la sede no es de res o no tiene recepción; no hay renglones leídos;
 * alguna fuente de anticipadas falló (`fuenteCalculo` indefinida); o la sede tiene anticipadas asociadas (entonces las
 * del taller no cuentan y se detallan en `visceras_anticipadas`). Las dos fuentes de anticipadas deben coincidir: la
 * del detalle (`detalleViscerasAnticipadas`) y la del cálculo de `valor_viceras` (`leerViscerasDeTalleres`); si una
 * dice que hay y la otra que no, no se asegura el origen y también va `null`.
 *
 * @param {object} fuentes
 * @param {object[]} fuentes.detalle anticipadas del detalle para esta sede
 * @param {{items: object[]}|null|undefined} fuentes.calculo entrada de `leerViscerasDeTalleres` para esta sede; `undefined` = fuente no disponible
 */
function detalleViscerasTaller(sede, renglones, especie, { detalle, calculo }) {
  if (especie !== "res" || sede.recepcion_id == null || !Array.isArray(renglones) || calculo === undefined) return null;
  const hayEnDetalle = (detalle?.length ?? 0) > 0;
  const hayEnCalculo = calculo !== null;
  if (hayEnDetalle || hayEnCalculo) return null;
  const visceras = renglones.filter((i) => String(i.recepcion_id) === String(sede.recepcion_id) && i.tipo === "vicera");
  return {
    recepcion_id: sede.recepcion_id,
    fecha_ingreso: sede.recepcion?.fecha_ingreso ?? null,
    items: visceras
      .filter((i) => Number(i.cantidad) > 0)
      .map((i) => ({
        descripcion: i.descripcion ?? null,
        cantidad: Number(i.cantidad),
        unidad: i.unidad ?? null,
        valor: centavosATexto(valorVicerasSede({ items: [i] }, "res")),
      })),
    valor: centavosATexto(valorVicerasSede({ items: visceras }, "res")),
  };
}

/**
 * Una sede congelada/enviada conserva su `valor_viceras` guardado: el detalle solo se muestra si lo reproduce
 * (tolerancia de 1 peso); si no, `null` y la pantalla avisa que el detalle no está disponible.
 */
function conciliarConGuardado(detalle, valorGuardado) {
  if (!detalle) return null;
  if (valorGuardado == null) return null;
  return Math.abs(Number(detalle.valor) - Number(valorGuardado)) <= 1 ? detalle : null;
}

/**
 * Recepciones de solo vísceras asociadas a estas recepciones de taller, con sus renglones de víscera.
 * @returns {Promise<Map<string, {recepcionIds: number[], items: object[]}>>} por id de la recepción del taller
 */
async function leerViscerasDeTalleres(tallerIds) {
  const porTaller = new Map();
  if (!tallerIds.length) return porTaller;
  const { data, error } = await supabase
    .from(T_RECEPCIONES)
    .select("id, taller_recepcion_id")
    .in("taller_recepcion_id", tallerIds);
  if (error) throw new Error(`Error al leer las vísceras anticipadas de los talleres: ${error.message}`);
  const anticipadas = data || [];
  if (!anticipadas.length) return porTaller;
  const items = await leerRenglones(anticipadas.map((r) => r.id));
  for (const r of anticipadas) {
    const clave = String(r.taller_recepcion_id);
    const actual = porTaller.get(clave) ?? { recepcionIds: [], items: [] };
    actual.recepcionIds.push(r.id);
    actual.items.push(...items.filter((i) => String(i.recepcion_id) === String(r.id) && i.tipo === "vicera"));
    porTaller.set(clave, actual);
  }
  return porTaller;
}

/**
 * Calcula —sin escribir nada— el gasto total, el monto de cada sede y su costeo.
 * Es la misma matemática pura que usará la liquidación real.
 */
export async function previsualizar(id) {
  const contexto = await leerContexto(id);
  const { resumen, porSede } = await calcular(contexto);
  const sedes = contexto.sedes
    .filter((s) => porSede.has(String(s.id)))
    .sort((a, b) => a.orden - b.orden)
    .map((s) => ({
      sede_id: s.id,
      recepcion_id: s.recepcion_id,
      animales: Number(s.animales),
      orden: s.orden,
      estado: s.estado,
      ...conUtilidadFinal(porSede.get(String(s.id))),
    }));
  return { preliquidacion_id: contexto.cabecera.id, especie: contexto.cabecera.especie, ...resumen, sedes };
}

// ─── Hoja de costeo de una sede ────────────────────────────────────────────

const T_SEDES_CATALOGO = "carnes_sedes";
const redondear = (n, decimales) => Math.round(n * 10 ** decimales) / 10 ** decimales;
const aNumeroONulo = (v) => (v == null ? null : Number(v));
/** NUMERIC (texto o número) -> texto con dos decimales, como el resto de la API; nulo se conserva. */
const aMontoTexto = (v) => (v == null ? null : centavosATexto(aCentavos(v)));

/**
 * Utilidad final de una sede = utilidad inicial - servicio de compra (el servicio es un gasto adicional).
 * Se calcula en centavos al leer, sin columna propia; `utilidad` sigue siendo la inicial. Nulo si falta alguno.
 */
function utilidadFinalTexto({ utilidad, servicio_compra: servicioCompra }) {
  if (utilidad == null || servicioCompra == null) return null;
  return centavosATexto(aCentavos(utilidad) - aCentavos(servicioCompra));
}
const conUtilidadFinal = (sede) => ({ ...sede, utilidad_final: utilidadFinalTexto(sede) });

/**
 * Hoja de costeo de UNA sede, corte por corte (`GET /:id/sedes/:sedeId/hoja`). Solo lee.
 *
 * - Congelada (`gasto_sede` guardado Y autoritativo: estado de monto fijo, o costeo vigente en una sede que
 *   `calcular` costea): devuelve lo guardado en la fila de la sede y en los renglones; no recalcula.
 * - Sin congelar (incluye costeo guardado desactualizado, `costeo_previo_obsoleto: true`): calcula con `calcular` (la MISMA ruta de la liquidación: `montoSedes` + `costearSede`),
 *   así que los números son los que congelaría liquidar ahora.
 * - Sede sin costeo (desborde, bloqueada, `servicio_cero`): cortes con cantidad y costo base, costos en
 *   `null` y el bloqueo.
 *
 * Los renglones son los de producto (`carne` / `adicional`), en el orden de la recepción; las vísceras
 * no son cortes. Los cortes y los totales van como números en pesos (cantidad con hasta 3 decimales);
 * los montos de la sede, como texto "123.45"; `costo_teorico`, `costo_real` y `factor`, como número.
 *
 * @param {number} preliquidacionId
 * @param {number} sedeRowId id de la fila en `carnes_preliquidacion_sedes`
 */
export async function hojaSede(preliquidacionId, sedeRowId) {
  const contexto = await leerContexto(preliquidacionId);
  const fila = contexto.sedes.find((s) => String(s.id) === String(sedeRowId));
  if (!fila) throw createError(404, "La sede no pertenece a la preliquidación.", "sede_no_encontrada");

  const { cabecera } = contexto;
  // Lo guardado solo es autoritativo si la liquidación no lo va a cambiar (ver `estadoCosteoSede`).
  const { congelada, guardadoDesactualizado } = estadoCosteoSede(fila, cabecera);
  let costeoPrevioObsoleto = false;

  const [catalogo] = fila.recepcion?.sede_id != null ? await leerLista(T_SEDES_CATALOGO, { id: fila.recepcion.sede_id }) : [];

  let montos = null; // gasto_sede, utilidad, servicio_compra, valor_*
  let costeo = null; // { costoTeorico, costoReal, factor, advertencias }
  let itemsCosteados = null; // renglones con costo_ajustado / costo_total
  let bloqueos = [];

  if (congelada) {
    montos = Object.fromEntries(CAMPOS_MONTO_SEDE.map((c) => [c, aMontoTexto(fila[c])]));
    costeo = fila.costeo ?? null;
    if (fila.motivo_bloqueo) bloqueos = [{ motivo: fila.motivo_bloqueo, detalle: fila.detalle_bloqueo ?? null }];
  } else {
    let calculo;
    try {
      calculo = await calcular(contexto);
    } catch (error) {
      console.error(`Error al calcular la hoja de la sede ${fila.id} de la preliquidación ${preliquidacionId}:`, error);
      // Solo los datos inválidos son del usuario; cualquier otro fallo (lectura, bug) sube como error interno.
      if (error instanceof ErrorDatosCosteo) {
        throw createError(422, `No se pudo calcular la hoja de la sede: ${error.message}`, "calculo_error");
      }
      throw error;
    }
    const plan = calculo.porSede.get(String(fila.id));
    costeoPrevioObsoleto = guardadoDesactualizado && Boolean(plan);
    if (plan) {
      const { bloqueos: bloqueosCalculo, ...montosPlan } = plan;
      montos = montosPlan;
      bloqueos = bloqueosCalculo;
      const final = calculo.detalle.get(String(fila.id));
      costeo = final;
      itemsCosteados = final.items;
    } else if (calculo.gasto.bloqueo) {
      bloqueos = [
        { motivo: calculo.gasto.bloqueo, detalle: "El servicio de la preliquidación es cero: cargue el servicio para liquidar." },
      ];
    } else if (fila.motivo_bloqueo) {
      bloqueos = [{ motivo: fila.motivo_bloqueo, detalle: fila.detalle_bloqueo ?? null }];
    }
  }

  let renglones = itemsCosteados;
  if (!renglones) {
    const { data, error } = await supabase.from(T_ITEMS).select("*").eq("recepcion_id", fila.recepcion_id).order("orden");
    if (error) throw new Error(`Error al leer los renglones de la recepción: ${error.message}`);
    renglones = (data ?? []).filter(ES_PRODUCTO);
  }
  // Sin plan y sin congelar, los costos que traigan los renglones son de un costeo previo: no se muestran.
  const sinCostos = !itemsCosteados && !congelada;
  const cortes = renglones.map((i) => ({
    item_id: i.id,
    descripcion: i.descripcion ?? null,
    codigo_item: i.codigo_item ?? null,
    tipo: i.tipo,
    cantidad: Number(i.cantidad),
    costo_base: Number(i.costo_base),
    costo_ajustado: sinCostos ? null : aNumeroONulo(i.costo_ajustado),
    costo_total: sinCostos ? null : aNumeroONulo(i.costo_total),
  }));

  const conCostos = cortes.length > 0 && cortes.every((c) => c.costo_total != null);
  const totales = {
    cantidad: redondear(cortes.reduce((a, c) => a + c.cantidad, 0), 3),
    costo_teorico: redondear(cortes.reduce((a, c) => a + c.cantidad * c.costo_base, 0), 2),
    costo_total: conCostos ? redondear(cortes.reduce((a, c) => a + c.costo_total, 0), 2) : null,
  };

  const anticipadasSede =
    cabecera.especie === "res" && fila.recepcion_id != null
      ? ((await detalleViscerasAnticipadas([fila.recepcion_id])).get(String(fila.recepcion_id)) ?? [])
      : [];
  // Las vísceras del propio taller son solo informativas: un fallo al leerlas deja el detalle en null, nunca un 500.
  let vicerasTaller = null;
  if (cabecera.especie === "res" && fila.recepcion_id != null && anticipadasSede.length === 0) {
    try {
      const [renglonesViscera, deTalleres] = await Promise.all([
        leerRenglones([fila.recepcion_id]),
        leerViscerasDeTalleres([fila.recepcion_id]),
      ]);
      vicerasTaller = detalleViscerasTaller(fila, renglonesViscera, cabecera.especie, {
        detalle: anticipadasSede,
        calculo: deTalleres.get(String(fila.recepcion_id)) ?? null,
      });
      if (congelada) vicerasTaller = conciliarConGuardado(vicerasTaller, montos?.valor_viceras);
    } catch (error) {
      console.warn(`No se pudo leer el detalle de las vísceras del taller de la sede ${fila.id}: ${error?.message}`);
    }
  }

  return {
    preliquidacion_id: cabecera.id,
    sede_row_id: fila.id,
    sede_id: fila.recepcion?.sede_id ?? null,
    sede_nombre: catalogo?.nombre ?? null,
    recepcion_id: fila.recepcion_id,
    especie: cabecera.especie,
    estado: fila.estado,
    congelada,
    costeo_previo_obsoleto: costeoPrevioObsoleto,
    animales: Number(fila.animales),
    ...(montos ?? Object.fromEntries(CAMPOS_MONTO_SEDE.map((c) => [c, null]))),
    utilidad_final: montos ? utilidadFinalTexto(montos) : null,
    costo_teorico: aNumeroONulo(costeo?.costoTeorico),
    costo_real: aNumeroONulo(costeo?.costoReal),
    factor: aNumeroONulo(costeo?.factor),
    cortes,
    totales,
    bloqueos,
    advertencias: costeo?.advertencias ?? [],
    visceras_anticipadas: anticipadasSede,
    visceras_taller: vicerasTaller,
  };
}

const CAMPOS_MONTO_SEDE = ["gasto_sede", "utilidad", "servicio_compra", "valor_viceras", "valor_retomas"];

/**
 * Cabecera + gastos + saldos pendientes dirigidos a ella + sedes con su recepción,
 * más el cálculo del backend por sede (`gasto_sede`, `utilidad`, `servicio_compra`,
 * `valor_viceras`, `valor_retomas`, REQ-C3).
 *
 * - Sede con costeo congelado (`gasto_sede` guardado): se devuelven los montos
 *   guardados (`fuente_calculo: "congelado"`); lo enviado no se recalcula.
 * - Sede sin costeo: monto calculado ahora (`"previsualizado"`).
 * - Con bloqueo de cabecera (`servicio_cero`) no hay montos nuevos.
 *
 * Si el cálculo falla (datos inválidos) la lectura NO se cae: `calculo` va en `null`
 * y `calculo_error` explica por qué, para que el panel pueda abrir la preliquidación
 * y corregirla.
 */
export async function obtener(id) {
  const contexto = await leerContexto(id);

  let calculo = null;
  let calculoError;
  let porSede = new Map();
  let detalle = new Map();
  let anticipadasDeTaller = new Map();
  let kilosBaseMil = null;
  let sedesEnRepartoKilos = null;
  // Renglones de TODAS las sedes con recepción (también las bloqueadas): una sola consulta, sin N+1.
  let items = null;
  try {
    const recepcionIds = contexto.sedes.map((s) => s.recepcion_id).filter((r) => r != null);
    items = recepcionIds.length ? await leerRenglones(recepcionIds) : [];
    const r = await calcular({ ...contexto, items });
    calculo = r.resumen;
    porSede = r.porSede;
    detalle = r.detalle;
    anticipadasDeTaller = r.anticipadasDeTaller ?? new Map();
    kilosBaseMil = r.kilosBaseMil ?? null;
    sedesEnRepartoKilos = r.sedesEnRepartoKilos ?? null;
  } catch (error) {
    calculoError = error.message;
    // El bloqueo de cabecera no depende de los renglones: un fallo de lectura no debe ocultarlo.
    try {
      const gasto = gastoDeCabecera(contexto);
      if (gasto.bloqueo) {
        calculo = {
          servicio_aplicado: centavosATexto(gasto.servicioAplicadoCent),
          gasto_total: centavosATexto(gasto.gastoTotalCent),
          costo_por_animal: centavosATexto(gasto.costoPorAnimalCent),
          bloqueo: gasto.bloqueo,
        };
      }
    } catch {
      // Sin bloqueo calculable: `calculo` queda en null y `calculo_error` explica el fallo.
    }
  }

  // Recepciones de solo vísceras cuyas vísceras cuenta cada sede (asociadas a su taller, sql/051).
  const detalleAnticipadas =
    contexto.cabecera.especie === "res"
      ? await detalleViscerasAnticipadas(contexto.sedes.map((s) => s.recepcion_id))
      : new Map();
  const sedes = contexto.sedes.map((s) => {
    const sede = conUtilidadFinal(armarSede(s));
    // Si el cálculo falló, la fuente de `valor_viceras` no está disponible: sin detalle propio.
    let vicerasTaller = detalleViscerasTaller(s, items, contexto.cabecera.especie, {
      detalle: detalleAnticipadas.get(String(s.recepcion_id)) ?? [],
      calculo: calculoError ? undefined : (anticipadasDeTaller.get(String(s.recepcion_id)) ?? null),
    });
    if (sede.fuente_calculo === "congelado") vicerasTaller = conciliarConGuardado(vicerasTaller, sede.valor_viceras);
    return {
      ...sede,
      ...(kilosBaseMil != null
        ? { porcentaje_kilos: sedesEnRepartoKilos?.has(String(s.id)) ? porcentajeKilos(sede.kilos, kilosBaseMil) : null }
        : {}),
      visceras_anticipadas_de: anticipadasDeTaller.get(String(s.recepcion_id))?.recepcionIds ?? [],
      visceras_anticipadas: detalleAnticipadas.get(String(s.recepcion_id)) ?? [],
      visceras_taller: vicerasTaller,
    };
  });
  function armarSede(s) {
    const consolidado = consolidadoSede(s, items);
    const { congelada, guardadoDesactualizado } = estadoCosteoSede(s, contexto.cabecera);
    if (congelada) {
      // Mismo origen que la hoja: el costeo guardado.
      // costo_teorico guardado (coherente con su costo_real y factor, y con la hoja); sin costeo guardado, la suma de renglones.
      return {
        ...s, costeo_previo_obsoleto: false, fuente_calculo: "congelado", ...consolidado,
        ...(s.costeo ? { costo_teorico: aNumeroONulo(s.costeo.costoTeorico) } : {}), ...costosFinales(s.costeo),
      };
    }
    const nuevo = porSede.get(String(s.id));
    if (!nuevo) {
      return {
        ...s, ...Object.fromEntries(CAMPOS_MONTO_SEDE.map((c) => [c, null])), costeo_previo_obsoleto: false, fuente_calculo: null,
        ...consolidado, ...costosFinales(null),
      };
    }
    const { bloqueos, ...montos } = nuevo;
    return {
      ...s, ...montos, bloqueos_calculo: bloqueos, costeo_previo_obsoleto: guardadoDesactualizado, fuente_calculo: "previsualizado",
      ...consolidado, ...costosFinales(detalle.get(String(s.id))),
    };
  }

  const { cabecera, gastos, saldos } = contexto;
  // `siesa_activo` permite al panel ocultar "Enviar" cuando SIESA está apagado (M5).
  const corteAutomatico = cabecera.fecha_primer_ingreso
    ? corteDePreliquidacion({ fecha_primer_ingreso: cabecera.fecha_primer_ingreso })
    : null;
  const corte = corteDePreliquidacion(cabecera);
  const viscerasAnticipadas = (contexto.viscerasAnticipadas ?? []).map((r) => ({
    recepcion_id: r.id,
    sede_id: r.sede_id,
    fecha_ingreso: r.fecha_ingreso,
    valor_viceras: centavosATexto(valorVicerasSede(r, "res")),
  }));
  const respuesta = { ...sinVentanaSiNoAplica(cabecera), corte_manual: cabecera.corte_manual ?? null, corte: corte ? corte.toISOString() : null, corte_automatico: corteAutomatico ? corteAutomatico.toISOString() : null, gastos, saldos, sedes, visceras_anticipadas: viscerasAnticipadas, totales_sedes: totalesSedes(sedes, cabecera.especie), calculo, siesa_activo: siesaActivo() };
  if (calculoError) respuesta.calculo_error = calculoError;
  return respuesta;
}

/**
 * Participación de una sede en el reparto por kilos: sus kilos sobre la base del reparto (`max(Σ kilos, kilos_totales)`),
 * en porcentaje con 2 decimales. `null` si la sede no tiene kilos (sin recepción o sin renglones leídos).
 */
function porcentajeKilos(kilos, kilosBaseMil) {
  if (kilos == null || kilosBaseMil <= 0n) return null;
  return redondear((Number(kilos) * 1000 * 100) / Number(kilosBaseMil), 2);
}

/** `costo_real` y `factor` de una sede: los mismos que devuelve `hojaSede` (costeo guardado o costeo final en vivo). */
function costosFinales(costeo) {
  return { costo_real: aNumeroONulo(costeo?.costoReal), factor: aNumeroONulo(costeo?.factor) };
}

/**
 * `kilos` y `costo_teorico` de una sede: Σ cantidad y Σ cantidad × costo_base de sus renglones de producto
 * (carne + adicional; las vísceras no son cortes), igual que `hojaSede.totales`. Salen de los renglones, así que
 * existen también en sedes bloqueadas. Sin renglones leídos (sin recepción o lectura fallida): ambos nulos; con
 * recepción pero sin renglones de producto: kilos 0 y `costo_teorico` nulo.
 */
function consolidadoSede(sede, items) {
  if (items == null || sede.recepcion_id == null) return { kilos: null, costo_teorico: null };
  const propios = items.filter((i) => String(i.recepcion_id) === String(sede.recepcion_id) && ES_PRODUCTO(i));
  return {
    kilos: redondear(propios.reduce((a, i) => a + Number(i.cantidad), 0), 3),
    costo_teorico: propios.length ? redondear(propios.reduce((a, i) => a + Number(i.cantidad) * Number(i.costo_base), 0), 2) : null,
  };
}

const aCentavosNumero = (n) => Math.round(Number(n) * 100);

/**
 * `totales_sedes`: suma de la tabla "Consolidado por sede". Una sola regla:
 * - `animales` y `kilos` son conteos que se muestran en cada fila: suman TODAS las sedes de `sedes[]` que tienen el valor.
 * - Los montos (gasto_sede, servicio_compra, costo_real, costo_teorico, utilidad, utilidad_final y `complemento`) suman solo las sedes
 *   "incluidas": las que tienen todos esos montos (bloqueada sin costeo, desborde sin liberar, bloqueo de cabecera
 *   `servicio_cero` o costeo guardado sin `costeo` quedan fuera).
 * - `complemento` = valor_retomas (cerdo) o valor_viceras (res) sobre ese mismo conjunto de incluidas.
 * Sin sedes incluidas los montos son null (no 0). `sedes_incluidas` / `sedes_excluidas` / `sedes_total` dicen
 * cuántas entraron. Los montos se suman en centavos y salen como número con 2 decimales.
 */
function totalesSedes(sedes, especie) {
  const completa = (s) =>
    [s.gasto_sede, s.servicio_compra, s.utilidad, s.costo_real, s.costo_teorico].every((v) => v != null);
  const incluidas = sedes.filter(completa);
  const hay = incluidas.length > 0;
  const centavos = (f) => (hay ? incluidas.reduce((a, s) => a + aCentavosNumero(f(s) ?? 0), 0) / 100 : null);
  const campoComplemento = especie === "cerdo" ? "valor_retomas" : "valor_viceras";
  return {
    animales: sedes.reduce((a, s) => a + Number(s.animales), 0),
    kilos: redondear(sedes.reduce((a, s) => a + (s.kilos != null ? Number(s.kilos) : 0), 0), 2),
    gasto_sede: centavos((s) => s.gasto_sede),
    servicio_compra: centavos((s) => s.servicio_compra),
    costo_real: centavos((s) => s.costo_real),
    costo_teorico: centavos((s) => s.costo_teorico),
    utilidad: centavos((s) => s.utilidad),
    utilidad_final: centavos((s) => s.utilidad_final),
    complemento: centavos((s) => s[campoComplemento]),
    sedes_incluidas: incluidas.length,
    sedes_excluidas: sedes.length - incluidas.length,
    sedes_total: sedes.length,
  };
}

// ─── Envío de una sede (reclamar -> SIESA -> cerrar) ───────────────────────

const efectosDe = (transicion, tipo) => transicion.efectos.filter((e) => e.tipo === tipo);

/** El `plan` de `carnes_preliq_cerrar_envio`: el parche de `transicionSede` sin `estado`, más la recepción. */
function armarPlanCierre(transicion, { correccionOrdenVersion = null } = {}) {
  const { estado, ...campos } = transicion.campos;
  // M2: lo que JS vio del aviso. Si un recálculo lo cambió mientras viajaba el envío, la RPC no lo pisa.
  const plan = { hacia: estado, campos, correccion_orden_version_esperada: correccionOrdenVersion ?? null };
  const recepcion = efectosDe(transicion, "recepcion")[0];
  if (recepcion) plan.recepcion_estado = recepcion.estado;
  return plan;
}

/**
 * Novedad por utilidad negativa (no bloquea): una vez por sede al congelarla con utilidad < 0 y una vez por
 * preliquidación cuando el total es negativo. La clave `sede_unica` evita repetirla en cada barrido horario.
 */
async function avisarUtilidadNegativa({ sede, costeo, calculo, encolar, log }) {
  const avisos = [];
  if (Number(costeo?.utilidad) < 0) {
    avisos.push({ sedeId: sede.id, detalle: { alcance: "sede", utilidad: costeo.utilidad, gasto_sede: costeo.gasto_sede } });
  }
  if (calculo?.utilidadTotalNegativa != null) {
    avisos.push({ sedeId: 0, detalle: { alcance: "total de la preliquidación", utilidad: calculo.utilidadTotalNegativa } });
  }
  for (const { sedeId, detalle } of avisos) {
    try {
      await encolar({ evento: "utilidad_negativa_aviso", preliquidacionId: sede.preliquidacion_id, sedeId, ocurrencia: 0, detalle });
    } catch (error) {
      log.warn?.(`No se pudo encolar la novedad de utilidad negativa de la sede ${sede.id}: ${error?.message}`);
    }
  }
}

/** Encola las alertas de una transición. Una alerta que falla nunca tumba el flujo. */
async function encolarAlertas(transicion, { encolar, preliquidacionId, sedeId, ocurrencia, log }) {
  for (const { evento } of efectosDe(transicion, "alerta")) {
    try {
      await encolar({ evento, preliquidacionId, sedeId, ocurrencia });
    } catch (error) {
      log.warn?.(`No se pudo encolar la alerta ${evento} de la sede ${sedeId}: ${error?.message}`);
    }
  }
}

async function enviarPorDefecto(recepcionId, opciones) {
  const { enviarOficialRecepcion } = await import("./SiesaEnvio.model.js");
  return enviarOficialRecepcion(recepcionId, opciones);
}

async function viscerasPorDefecto(recepcionId, opciones) {
  const { enviarViscerasPreliquidacion } = await import("./SiesaEnvio.model.js");
  return enviarViscerasPreliquidacion(recepcionId, opciones);
}

/**
 * Manda el CEI de vísceras de la recepción de una sede cuya entrada oficial quedó ok (o que ya lo estaba y aún
 * no tiene CEI). Solo res y solo con SIESA encendido. Nunca lanza: la oficial ya está en SIESA y lo que falle
 * aquí lo reintenta el barrido horario (`barrerVisceras`).
 *
 * Alertas (ver `shared/viscerasPreliquidacion.js`): un error de SIESA con fila de envío NO encola nada, porque
 * el envío ya avisó por correo; solo se encola `visceras_error` si el fallo no dejó fila y `visceras_agotadas`
 * cuando se llegó al tope de intentos automáticos. Una por versión de la sede.
 *
 * @param {object} sede fila de la sede (`id`, `preliquidacion_id`, `recepcion_id`)
 * @param {object} contexto
 * @param {string} contexto.especie res|cerdo de la preliquidación
 * @param {number} [contexto.sedeVersion] versión de la sede tras cerrar el envío (clave de la alerta)
 * @param {() => (number|null)} [contexto.restante] ms que quedan para un envío (null = no alcanza)
 * @param {Function} [contexto.enviarVisceras] (recepcionId, {por, restante}) -> resultado
 */
export async function enviarViscerasDeSede(sede, contexto = {}) {
  const {
    especie,
    sedeVersion = sede.version,
    por = null,
    restante,
    siesaActivo: encendido = siesaActivo(),
    enviarVisceras = viscerasPorDefecto,
    encolar = encolarAlerta,
    log = console,
  } = contexto;
  if (especie !== "res") return { estado: "no_aplica" };
  if (!encendido) return { estado: "apagado" };
  let r;
  try {
    r = (await enviarVisceras(sede.recepcion_id, { por, restante })) ?? { estado: "error" };
  } catch (error) {
    log.error?.(`Vísceras de la sede ${sede.id} fallaron: ${error?.message}`);
    r = { estado: "error", error: error?.message ?? String(error) };
  }
  try {
    const alerta = alertaDeViscerasSede(r, {
      preliquidacionId: sede.preliquidacion_id,
      sedeId: sede.id,
      ocurrencia: sedeVersion,
      recepcionId: sede.recepcion_id,
    });
    if (alerta) await encolar(alerta, { log });
  } catch (error) {
    log.warn?.(`No se pudo encolar la alerta de vísceras de la sede ${sede.id}: ${error?.message}`);
  }
  return r;
}

// ─── Barrido horario de las vísceras ───────────────────────────────────────

/** Cuánto se mira hacia atrás: una sede enviada hace más que esto sin CEI ya no se reintenta sola. */
export const VENTANA_BARRIDO_VISCERAS_DIAS = 14;
/** ENVÍOS reales de CEI que se intentan por corrida del cron (el resto lo toma la siguiente). */
export const LIMITE_BARRIDO_VISCERAS = 20;
/** Sedes que se leen por página (de la más nueva a la más vieja) hasta agotar la ventana. */
const PAGINA_BARRIDO_VISCERAS = 200;
/** Tope duro de páginas por corrida (red de seguridad: 10 000 sedes en la ventana no existen). */
const MAX_PAGINAS_BARRIDO_VISCERAS = 50;
const ESTADOS_ENVIO_VIGENTE = ["enviando", "ok", "sin_confirmar"];
const ESTADOS_AJUSTE_VIGENTE = ["enviando", "ok", "sin_confirmar"];

/** Las recepciones (de las dadas) cuyas vísceras ya están en SIESA o en camino: un CEI vigente o un ajuste anterior. */
async function recepcionesConViscerasHechas(ids) {
  const [cei, porSede, consolidado] = await Promise.all([
    supabase.from("carnes_siesa_envios").select("recepcion_id").in("recepcion_id", ids).eq("tipo", "visceras_recepcion").in("estado", ESTADOS_ENVIO_VIGENTE),
    supabase.from("carnes_siesa_envios").select("recepcion_id").in("recepcion_id", ids).eq("tipo", "ajuste_visceras").in("estado", ESTADOS_AJUSTE_VIGENTE),
    supabase.from("carnes_siesa_envios").select("recepcion_ids").eq("tipo", "ajuste_visceras").in("estado", ESTADOS_AJUSTE_VIGENTE).overlaps("recepcion_ids", ids.map(Number)),
  ]);
  for (const r of [cei, porSede, consolidado]) {
    if (r.error) throw new Error(`Error al leer los envíos de vísceras: ${r.error.message}`);
  }
  const hechas = new Set();
  for (const e of [...(cei.data || []), ...(porSede.data || [])]) hechas.add(String(e.recepcion_id));
  for (const e of consolidado.data || []) for (const id of e.recepcion_ids || []) hechas.add(String(id));
  return hechas;
}

/**
 * Las recepciones (de las dadas) con ALGO que mandar: una víscera con código y cantidad que no quede en cero al
 * llevarla a los decimales de su unidad. Es la misma regla de `enviarViscerasPreliquidacion` (`armado.vacio`), pero
 * leída en LOTE y solo con las columnas que importan, para no gastar ~7 lecturas por sede en las que nunca saldrán.
 *
 * PostgREST corta en silencio las respuestas en 1000 filas (una res trae ~11 vísceras), así que se lee por TANDAS de
 * pocas recepciones y cada tanda se pagina con `.range()` hasta que una página venga corta. FALLA ABIERTO: una
 * recepción solo se descarta si su tanda se leyó completa y no tiene nada que mandar; si la lectura de una tanda
 * falla (o no se agota), todas sus recepciones se tratan como CON vísceras y que decida el envío.
 */
const TANDA_RECEPCIONES_VISCERAS = 40;
const PAGINA_ITEMS_VISCERAS = 500;
const MAX_PAGINAS_ITEMS_VISCERAS = 20;

async function leerItemsViscerasDeTanda(ids) {
  const items = [];
  for (let pagina = 0; pagina < MAX_PAGINAS_ITEMS_VISCERAS; pagina += 1) {
    const inicio = pagina * PAGINA_ITEMS_VISCERAS;
    const { data, error } = await supabase
      .from("carnes_recepcion_items")
      .select("id, recepcion_id, tipo, codigo_item, cantidad, unidad")
      .in("recepcion_id", ids)
      .eq("tipo", "vicera")
      .order("id", { ascending: true })
      .range(inicio, inicio + PAGINA_ITEMS_VISCERAS - 1);
    if (error) throw new Error(`Error al leer los renglones de vísceras: ${error.message}`);
    items.push(...(data || []));
    if ((data || []).length < PAGINA_ITEMS_VISCERAS) return items;
  }
  throw new Error("Los renglones de vísceras exceden el tope de páginas por tanda.");
}

async function recepcionesConVisceras(ids) {
  const conVisceras = new Set();
  for (let i = 0; i < ids.length; i += TANDA_RECEPCIONES_VISCERAS) {
    const tanda = ids.slice(i, i + TANDA_RECEPCIONES_VISCERAS);
    let items;
    try {
      items = await leerItemsViscerasDeTanda(tanda);
    } catch (error) {
      console.error(`Vísceras: no se pudieron leer los renglones de ${tanda.length} recepciones (${error?.message}); se tratan como con vísceras.`);
      for (const id of tanda) conVisceras.add(String(id));
      continue;
    }
    const porRecepcion = new Map();
    for (const it of items) {
      const k = String(it.recepcion_id);
      if (!porRecepcion.has(k)) porRecepcion.set(k, []);
      porRecepcion.get(k).push(it);
    }
    for (const [id, suyos] of porRecepcion) {
      if (!armarViscerasRecepcion({ recepcion: { id }, items: suyos }).vacio) conVisceras.add(id);
    }
  }
  return conVisceras;
}

/**
 * Las recepciones (de las dadas) cuyo CEI ya llegó al tope de intentos automáticos, en lote. Cuenta INTENTOS, no
 * filas, igual que `intentosFallidosViscerasDe` (una fila `error` con una compensación `ok` detrás no cerró el
 * intento). FALLA ABIERTO: si no se puede leer una compensación no se descarta a nadie, que decida el envío.
 */
async function recepcionesAgotadas(ids) {
  const { data: errores, error } = await supabase
    .from("carnes_siesa_envios")
    .select("id, recepcion_id")
    .in("recepcion_id", ids)
    .eq("tipo", "visceras_recepcion")
    .eq("estado", "error");
  if (error) throw new Error(`Error al leer los envíos de vísceras: ${error.message}`);
  const agotadas = new Set();
  const porRecepcion = new Map();
  for (const f of errores || []) porRecepcion.set(String(f.recepcion_id), [...(porRecepcion.get(String(f.recepcion_id)) || []), f]);
  // Con menos filas que el tope ninguna puede estar agotada: ahorra la segunda lectura.
  const candidatas = [...porRecepcion.entries()].filter(([, fs]) => fs.length >= MAX_INTENTOS_VISCERAS_AUTOMATICOS);
  if (!candidatas.length) return agotadas;

  const { data: compensadas, error: errorCompensadas } = await supabase
    .from("carnes_siesa_envios")
    .select("envio_origen_id")
    .eq("tipo", "ajuste_faltante")
    .eq("estado", "ok")
    .in("envio_origen_id", candidatas.flatMap(([, fs]) => fs.map((f) => f.id)));
  if (errorCompensadas) return agotadas;
  const continuadas = new Set((compensadas || []).map((c) => String(c.envio_origen_id)));
  for (const [recepcionId, fs] of candidatas) {
    if (fs.filter((f) => !continuadas.has(String(f.id))).length >= MAX_INTENTOS_VISCERAS_AUTOMATICOS) agotadas.add(recepcionId);
  }
  return agotadas;
}

/**
 * Sedes de res con la entrada oficial ya enviada cuya recepción NO tiene el CEI de vísceras hecho (un CEI vigente
 * —ok, enviando o sin_confirmar— ni un ajuste de vísceras del esquema anterior), de preliquidaciones abiertas o
 * cerradas, de la MÁS NUEVA a la más vieja.
 *
 * Solo mira las enviadas dentro de `VENTANA_BARRIDO_VISCERAS_DIAS` y a partir del piso de activación
 * (`CARNES_VISCERAS_PRELIQ_DESDE`; sin él, o inválido, no devuelve nada): nunca reenvía historia antigua.
 *
 * Sin hambruna: se lee por PÁGINAS hasta agotar la ventana (no un único bloque de 200 filas), y en cada página
 * se descartan las de cerdo y las que ya tienen su CEI. Una sede atascada (bloqueada, sin oficial...) no tapa a las
 * demás: el tope de la corrida cuenta solo los envíos reales (ver `barrerVisceras`).
 *
 * Las exclusiones BARATAS van primero y en lote por página (no por sede), para que las que nunca mandarán nada no
 * cuesten ~7 lecturas cada hora: (1) la recepción no tiene ninguna víscera para mandar (misma regla del envío),
 * (2) ya tiene su CEI o un ajuste anterior, (3) ya está en el tope de intentos automáticos: esa NO se descarta del
 * todo, se devuelve marcada `agotada: true` para que el barrido solo emita su aviso (deduplicado) sin releer nada.
 * Ninguna sede elegible se excluye: todo lo que se descarta es algo que el envío completo también descartaría.
 * Sede por sede, el envío vuelve a verificar todo (oficial ok, piso, dedupe, compensaciones...).
 *
 * @returns {Promise<Array<{sede: object, especie: string, agotada?: true}>>}
 */
export async function viscerasPendientes({ ahora = new Date(), log = console } = {}) {
  const { desde: piso } = viscerasPreliquidacionDesde({ log });
  if (!piso) return [];
  const ventana = ahora.getTime() - VENTANA_BARRIDO_VISCERAS_DIAS * 86400000;
  const desde = new Date(Math.max(ventana, piso.getTime())).toISOString();

  const pendientes = [];
  for (let pagina = 0; pagina < MAX_PAGINAS_BARRIDO_VISCERAS; pagina += 1) {
    const inicio = pagina * PAGINA_BARRIDO_VISCERAS;
    const { data: sedes, error } = await supabase
      .from(T_SEDES)
      .select("id, preliquidacion_id, recepcion_id, version, estado, updated_at")
      .eq("estado", "enviada")
      .gte("updated_at", desde)
      .order("updated_at", { ascending: false })
      .order("id", { ascending: false })
      .range(inicio, inicio + PAGINA_BARRIDO_VISCERAS - 1);
    if (error) throw new Error(`Error al leer las sedes enviadas: ${error.message}`);
    if (!sedes?.length) break;

    const { data: preliqs, error: e2 } = await supabase
      .from(T_PRELIQ)
      .select("id, especie")
      .in("id", [...new Set(sedes.map((x) => x.preliquidacion_id))]);
    if (e2) throw new Error(`Error al leer las preliquidaciones: ${e2.message}`);
    const especies = new Map((preliqs || []).map((x) => [String(x.id), x.especie]));
    const deRes = sedes.filter((x) => especies.get(String(x.preliquidacion_id)) === "res");
    if (deRes.length) {
      const conVisceras = await recepcionesConVisceras(deRes.map((x) => x.recepcion_id));
      const conAlgo = deRes.filter((x) => conVisceras.has(String(x.recepcion_id)));
      if (conAlgo.length) {
        const hechas = await recepcionesConViscerasHechas(conAlgo.map((x) => x.recepcion_id));
        const porHacer = conAlgo.filter((x) => !hechas.has(String(x.recepcion_id)));
        const agotadas = porHacer.length ? await recepcionesAgotadas(porHacer.map((x) => x.recepcion_id)) : new Set();
        for (const sede of porHacer) {
          pendientes.push(agotadas.has(String(sede.recepcion_id)) ? { sede, especie: "res", agotada: true } : { sede, especie: "res" });
        }
      }
    }
    if (sedes.length < PAGINA_BARRIDO_VISCERAS) break;
  }
  return pendientes;
}

/** ¿Este resultado fue un envío real a SIESA (un POST que consume intento y tiempo), y no un descarte? */
function fueUnEnvio(r) {
  if (!r || r.repetido) return false;
  if (r.estado === "ok" || r.estado === "sin_confirmar" || r.estado === "enviando") return true;
  // Un error con fila de envío (referencia) llegó a SIESA; una excepción sin fila no es un intento.
  return r.estado === "error" && Boolean(r.referencia);
}

/**
 * Reintenta el CEI de las sedes de res con la oficial ok y sin CEI (primer envío que no alcanzó el tiempo,
 * CEI que falló, o sede enviada por un camino que no lo mandó). Lo corre el cron horario. Nunca lanza.
 * Se detiene al agotarse el presupuesto, el tiempo seguro para un POST (`sin_tiempo`) o el tope de envíos.
 *
 * El tope `LIMITE_BARRIDO_VISCERAS` cuenta solo los ENVÍOS reales: lo que no manda nada (sin_visceras, bloqueado,
 * agotado, sin_oficial, anterior_a_activacion, repetido...) se examina y se sigue, así una sede atascada no
 * ocupa el lugar de una fresca. Todo resultado se cuenta en `resultados`.
 *
 * @returns {Promise<{candidatas: number, examinadas: number, intentadas: number, enviadas: number, errores: number,
 *   resultados: Record<string, number>, agotado: boolean, error?: string}>}
 */
export async function barrerVisceras(opciones = {}) {
  const {
    ahora = new Date(),
    hayPresupuesto = () => true,
    restante,
    siesaActivo: encendido = siesaActivo(),
    listarPendientes = viscerasPendientes,
    enviarVisceras,
    encolar,
    log = console,
    por = null,
  } = opciones;
  const resumen = { candidatas: 0, examinadas: 0, intentadas: 0, enviadas: 0, errores: 0, resultados: {}, agotado: false };
  if (!encendido) return resumen;
  try {
    const pendientes = await listarPendientes({ ahora, log });
    resumen.candidatas = pendientes.length;
    for (const { sede, especie, agotada } of pendientes) {
      if (resumen.intentadas >= LIMITE_BARRIDO_VISCERAS) break;
      if (!hayPresupuesto()) {
        resumen.agotado = true;
        break;
      }
      // Ya en el tope de intentos: no se relee nada, solo el aviso de agotadas (deduplicado por versión de la sede).
      const r = await enviarViscerasDeSede(sede, {
        especie,
        por,
        restante,
        siesaActivo: encendido,
        enviarVisceras: agotada ? async () => ({ estado: "agotado" }) : enviarVisceras,
        encolar,
        log,
      });
      resumen.examinadas += 1;
      const clave = r.repetido ? "repetido" : (r.estado ?? "desconocido");
      resumen.resultados[clave] = (resumen.resultados[clave] ?? 0) + 1;
      if (fueUnEnvio(r)) resumen.intentadas += 1;
      if (r.estado === "ok" && !r.repetido) resumen.enviadas += 1;
      else if (r.estado === "error" && !r.repetido) resumen.errores += 1;
      else if (r.estado === "sin_tiempo") {
        resumen.agotado = true;
        break;
      }
    }
  } catch (error) {
    log.error?.(`Barrido de vísceras falló: ${error?.message}`);
    resumen.error = error?.message ?? String(error);
  }
  return resumen;
}

/**
 * Con SIESA apagado ninguna sede se reclama ni se envía: la `calculada` pasa a `simulada`
 * (M5/D8) y el resto se informa como `siesa_apagado`.
 */
async function simularSede(sede) {
  const transicion = transicionSede(sede.estado, "siesa_apagado");
  const respuesta = await llamarRpc("carnes_preliq_transicionar_sede", {
    p_sede_id: sede.id,
    p_sede_version: sede.version,
    p_desde: sede.estado,
    p_hacia: transicion.estado,
    p_campos: {},
  });
  if (respuesta?.resultado === "version_cambiada" || respuesta?.resultado === "no_encontrada") {
    return { resultado: "no_reclamada" };
  }
  exigirOk(respuesta);
  return { resultado: "simulada", estado: transicion.estado, sede_version: respuesta.sede_version };
}

/**
 * Omite la CEA inicial de la recepción de la sede (talleres ya no la manda) y devuelve la versión
 * nueva de la sede para reclamarla otra vez; `null` si no se pudo (la RPC la rechazó o falló).
 */
async function sanarInicialPendiente(sede, { log = console } = {}) {
  try {
    const r = await llamarRpc("carnes_preliq_omitir_inicial", { p_sede_id: sede.id, p_por: "sistema" });
    if (r?.resultado !== "ok" && r?.resultado !== "ya_omitida") return null;
    const { data, error } = await supabase.from(T_SEDES).select("version").eq("id", sede.id).maybeSingle();
    if (error || data?.version == null) return null;
    return data.version;
  } catch (error) {
    log.error?.(`Sede ${sede.id}: no se pudo omitir la inicial pendiente: ${error?.message}`);
    return null;
  }
}

/**
 * Procesa UNA sede de la preliquidación: decide si se puede reclamar, la reclama con un
 * CAS (estado + versión), manda la CEA oficial, traduce la respuesta de SIESA a un evento
 * de `transicionSede` y cierra el intento con el mismo token.
 *
 * Nunca llama a SIESA si la sede no se reclamó. Si otra instancia ganó el reclamo
 * (`no_reclamada`) es un no-op (D-S5). La RPC `cerrar_envio` solo escribe el plan.
 *
 * @param {object} sede fila de la sede (con `version`, `estado`, montos y costeo congelado)
 * @param {object} contexto
 * @param {object} contexto.header fila de la preliquidación
 * @param {string} contexto.origen schedule|sweep|dispatch|inmediato|admin
 * @param {number} contexto.corridaId nunca NULL (R14)
 * @param {Date}   [contexto.ahora]
 * @param {boolean} [contexto.siesaActivo]
 * @param {Function} [contexto.enviar] (recepcionId, {por, terceroId, timeoutMs}) -> {fila, armadoBloqueos}
 * @param {Function} [contexto.encolar] puerto de alertas
 * @returns {Promise<{resultado: string, efectos?: object[]}>}
 */
export async function procesarSede(sede, contexto = {}) {
  const {
    header,
    origen,
    corridaId,
    ahora = new Date(),
    por = null,
    terceroId,
    timeoutMs,
    enviar = enviarPorDefecto,
    encolar = encolarAlerta,
    generarToken = randomUUID,
    log = console,
  } = contexto;
  const siesaEncendido = contexto.siesaActivo ?? siesaActivo();

  if (!siesaEncendido && sede.estado === "calculada") return simularSede(sede);

  const decision = puedeReclamar(sede, { header, origen, corridaId, siesaActivo: siesaEncendido, ahora });
  if (!decision.ok) return { resultado: "no_reclamable", motivo: decision.motivo };

  const token = generarToken();
  const reclamo = await llamarRpc("carnes_preliq_reclamar_sede", {
    p_sede_id: sede.id,
    p_sede_version: sede.version,
    p_desde: sede.estado,
    p_token: token,
    p_corrida_id: corridaId,
    p_origen: origen,
    p_reset_intentos: decision.resetIntentos,
  });

  // `no_abierta`: la cabecera se cerró entre la lectura y el reclamo; no hay nada que enviar.
  if (reclamo?.resultado === "no_reclamada" || reclamo?.resultado === "no_abierta") return { resultado: "no_reclamada" };
  if (reclamo?.resultado === "costeo_desactualizado") return { resultado: "costeo_desactualizado" };
  if (reclamo?.resultado === "inicial_pendiente") {
    // Talleres ya no manda inicial: una sede sin inicial vigente se sana sola. Se omite la inicial de
    // su recepción (RPC bajo lock: marca, limpia `motivo_pendiente` y sus avisos) y se reclama de nuevo,
    // una sola vez. Si la RPC no la acepta (inicial en vuelo, oficial ya enviada, sede bloqueada...) o
    // falla, la sede sigue como hasta ahora.
    if (!contexto.inicialSaneada) {
      const version = await sanarInicialPendiente(sede, { log });
      if (version != null) {
        return procesarSede(
          { ...sede, version, motivo_pendiente: null },
          { ...contexto, inicialSaneada: true },
        );
      }
    }
    // La RPC marca `motivo_pendiente` y sube la versión solo la primera vez: la alerta también.
    if (sede.motivo_pendiente !== "inicial_pendiente") {
      const transicion = transicionSede("calculada", "inicial_no_ok");
      await encolarAlertas(transicion, {
        encolar,
        preliquidacionId: sede.preliquidacion_id,
        sedeId: sede.id,
        ocurrencia: Number(sede.version) + 1,
        log,
      });
    }
    return { resultado: "inicial_pendiente" };
  }
  exigirOk(reclamo);

  let envio;
  try {
    envio = await enviar(sede.recepcion_id, { por, terceroId, timeoutMs, preliquidacionId: sede.preliquidacion_id });
  } catch (error) {
    // No se sabe si SIESA llegó a recibir algo: la sede queda `enviando` y se recupera por
    // abandono (la idempotencia de sql/010 evita el doble envío).
    log.error?.(`Envío de la sede ${sede.id} falló antes de cerrar: ${error?.message}`);
    return { resultado: "error_envio", error: error?.message ?? String(error) };
  }

  const { fila, armadoBloqueos = [] } = envio;
  // I4: lo que armó el envío y lo que quedó registrado deben decir lo mismo.
  const paridadArmado = armadoBloqueos.length ? fila?.error === armadoBloqueos.join(" ") : true;
  if (!paridadArmado) {
    log.warn?.(`Sede ${sede.id}: el texto de fila.error no coincide con los bloqueos del armado.`);
  }

  const { evento, ctx } = mapearEnvio(fila, { armadoBloqueos });
  const transicion = transicionSede("enviando", evento, {
    ...ctx,
    intentos: reclamo.intentos,
    requiereCorreccion: sede.requiere_correccion === true,
    claimCosteoOrdenVersion: reclamo.claim_costeo_orden_version,
    correccionOrdenVersion: sede.correccion_orden_version,
  });

  const cierre = await llamarRpc("carnes_preliq_cerrar_envio", {
    p_sede_id: sede.id,
    p_token: token,
    p_plan: armarPlanCierre(transicion, { correccionOrdenVersion: sede.correccion_orden_version }),
  });
  if (cierre?.resultado === "token_invalido" || cierre?.resultado === "no_encontrada") {
    return { resultado: cierre.resultado };
  }
  exigirOk(cierre);

  await encolarAlertas(transicion, {
    encolar,
    preliquidacionId: sede.preliquidacion_id,
    sedeId: sede.id,
    ocurrencia: cierre.sede_version,
    log,
  });

  // El CEI de vísceras de la recepción NO sale aquí: le quita tiempo a las oficiales de las demás sedes. Cuando la
  // oficial queda `enviada`, `procesarPreliquidacion` lo manda DESPUÉS de procesar todas las sedes.
  return {
    resultado: transicion.estado,
    evento,
    sede_version: cierre.sede_version,
    paridad_armado: paridadArmado,
    efectos: transicion.efectos.filter((e) => e.tipo === "intentar_autocierre" || e.tipo === "avisar_anulacion"),
  };
}

/** La sede de una recepción con su cabecera, o `null` si la recepción no está vinculada. */
export async function leerSedeDeRecepcion(recepcionId) {
  const { data, error } = await supabase.from(T_SEDES).select("*").eq("recepcion_id", recepcionId).maybeSingle();
  if (error) throw new Error(`Error al leer la sede: ${error.message}`);
  if (!data) return null;
  return { sede: data, cabecera: await leerCabecera(data.preliquidacion_id) };
}

// ─── Corrida sobre una preliquidación ──────────────────────────────────────

/**
 * Escribe una transición de `transicionSede` por `carnes_preliq_transicionar_sede` (CAS de
 * estado + versión) y encola sus alertas. `{ok:false}` si otra instancia cambió la sede.
 */
async function aplicarTransicion(sede, transicion, { encolar, log }) {
  const { estado: hacia, ...campos } = transicion.campos;
  const recepcion = efectosDe(transicion, "recepcion")[0];
  if (recepcion) campos.recepcion_estado = recepcion.estado;
  const respuesta = await llamarRpc("carnes_preliq_transicionar_sede", {
    p_sede_id: sede.id,
    p_sede_version: sede.version,
    p_desde: sede.estado,
    p_hacia: hacia,
    p_campos: campos,
  });
  if (respuesta?.resultado === "version_cambiada" || respuesta?.resultado === "no_encontrada") {
    return { ok: false, resultado: respuesta.resultado };
  }
  exigirOk(respuesta);
  await encolarAlertas(transicion, {
    encolar,
    preliquidacionId: sede.preliquidacion_id,
    sedeId: sede.id,
    ocurrencia: respuesta.sede_version,
    log,
  });
  return { ok: true, sede_version: respuesta.sede_version };
}

/** Plan de `carnes_preliq_congelar_sede` a partir del costeo de la sede y de su transición. */
function armarPlanCongelar({ sede, transicion, montos, costeoFinal }) {
  const { bloqueos, ...valores } = montos;
  const { items = [], ...resumenCosteo } = costeoFinal;
  const plan = {
    desde: sede.estado,
    hacia: transicion.estado,
    ...valores,
    costeo: resumenCosteo,
    items: items.map((i) => ({ id: i.id, costo_ajustado: i.costo_ajustado, costo_total: i.costo_total })),
    recepcion_costeado: efectosDe(transicion, "recepcion").some((e) => e.estado === "Costeado"),
  };
  const { motivo_bloqueo: motivo, detalle_bloqueo: detalle, intentos, error_tipo: errorTipo, motivo_pendiente: pendiente } =
    transicion.campos;
  if (motivo !== undefined) plan.motivo_bloqueo = motivo;
  if (detalle !== undefined) plan.detalle_bloqueo = detalle;
  const campos = {};
  if (intentos !== undefined) campos.intentos = intentos;
  if (errorTipo !== undefined) campos.error_tipo = errorTipo;
  if (pendiente !== undefined) campos.motivo_pendiente = pendiente;
  if (Object.keys(campos).length) plan.campos = campos;
  return plan;
}

/** Evento y contexto de `transicionSede` para el costeo de una sede (bloqueado o correcto). */
function eventoDeCosteo(sede, costeo, { origen, siesaActivo: siesaEncendido }) {
  if (costeo.bloqueos.length) {
    const [{ motivo, detalle }] = costeo.bloqueos;
    return { evento: "costeo_bloqueado", ctx: { motivo, detalle, motivoBloqueo: sede.motivo_bloqueo } };
  }
  return {
    evento: "costeo_ok",
    ctx: {
      origen,
      siesaActivo: siesaEncendido,
      motivoBloqueo: sede.motivo_bloqueo,
      liberada: sede.liberada_at != null,
      errorTipo: sede.error_tipo,
      intentos: sede.intentos,
      abandonado: false,
      envioId: sede.envio_id,
    },
  };
}

/** `servicio_cero` antes de liquidar: se bloquean las sedes vinculadas (I1: sin repetir escrituras). */
async function bloquearPorServicioCero(sedes, opciones) {
  let escritas = 0;
  for (const sede of sedes) {
    const bloqueadaPorServicio = sede.estado === "bloqueada" && sede.motivo_bloqueo === "servicio_cero";
    if (sede.estado !== "vinculada" && !bloqueadaPorServicio) continue;
    const transicion = transicionSede(sede.estado, "costeo_bloqueado", {
      motivo: "servicio_cero",
      detalle: "El servicio de la preliquidación es cero: cargue el servicio para liquidar.",
      motivoBloqueo: sede.motivo_bloqueo,
    });
    if (transicion.sinCambios) continue;
    const r = await aplicarTransicion(sede, transicion, opciones);
    if (r.ok) escritas += 1;
  }
  return escritas;
}

/** Liquida la cabecera una vez; relee y reintenta si cambió la versión (máx. 3). */
async function liquidarCabecera(id, contexto) {
  try {
    return await conReintentoVersion(async (intento) => {
      const ctx = intento === 0 ? contexto : await leerContexto(id);
      const { cabecera } = ctx;
      if (cabecera.liquidada_at) return { resultado: "ya_liquidada" };
      const gasto = gastoDeCabecera(ctx);
      if (gasto.bloqueo) return { resultado: "servicio_cero", ctx };
      return llamarRpc("carnes_preliq_liquidar", {
        p_id: id,
        p_version: cabecera.version,
        p_corte: corteDePreliquidacion(cabecera).toISOString(),
        p_plan: gasto.plan,
      });
    });
  } catch (error) {
    if (error?.codigo === "version_cambiada") return { resultado: "version_cambiada" };
    throw error;
  }
}

/**
 * Una corrida sobre una preliquidación abierta: liquida (a partir del corte), corrige y
 * reevalúa bloqueos, congela el costeo de las sedes que lo necesitan y SOLO entonces
 * reclama y envía con el costeo vigente (T2). Idempotente: una segunda corrida sin cambios
 * no escribe nada. Cada sede es independiente: la falla de una no detiene a las demás.
 *
 * @param {number|string} id
 * @param {object} [opciones]
 * @param {Date}    [opciones.ahora]
 * @param {boolean} [opciones.dryRun] calcula el plan y NO escribe ni envía
 * @param {number}  [opciones.corridaId] obligatorio si no se pasa `corrida` (R14)
 * @param {{id: number, resumen?: {reevaluadas?: number[]}}} [opciones.corrida] se muta `resumen.reevaluadas`
 * @param {string}  [opciones.origen] schedule|sweep|dispatch|inmediato|admin
 * @param {Function} [opciones.hayPresupuesto] se consulta antes de cada envío; false = agotado
 * @param {Function} [opciones.procesarSede] inyectable para pruebas
 * @param {boolean} [opciones.viscerasInline=true] false = NO mandar los CEI de vísceras al final de la corrida. Lo
 *   pasa el cron: sus preliquidaciones se procesan una tras otra y un CEI en línea retrasaría las oficiales de las
 *   siguientes; el barrido de vísceras (`barrerVisceras`), que el cron corre al final, las recoge todas.
 */
export async function procesarPreliquidacion(id, opciones = {}) {
  const {
    ahora = new Date(),
    dryRun = false,
    origen = "schedule",
    hayPresupuesto = () => true,
    soloSedeId = null,
    intentarAutocierre = intentarAutocierreDefecto,
    procesarSede: procesarUna = procesarSede,
    enviarViscerasSede = enviarViscerasDeSede,
    enviarVisceras,
    por = null,
    timeoutMs,
    viscerasInline = true,
    encolar = encolarAlerta,
    log = console,
  } = opciones;
  // Tiempo que queda para un envío (los CEI de vísceras se mandan al final de la corrida). Sin un cálculo propio
  // del llamador, solo se sabe si hay presupuesto: con él se asume lo mínimo seguro.
  const restante = opciones.restante ?? (() => (hayPresupuesto() ? ESPERA_MINIMA_CIERRE_MS + 10_000 : null));
  const corrida = opciones.corrida ?? { id: opciones.corridaId };
  if (corrida.id == null) throw new Error("procesarPreliquidacion requiere corridaId (R14: nunca NULL)");
  corrida.resumen ??= {};
  corrida.resumen.reevaluadas ??= [];
  const siesaEncendido = opciones.siesaActivo ?? siesaActivo();
  // Camino inmediato: solo se congela y envía la sede indicada (la liquidación sigue siendo de la cabecera).
  const esDeLaSede = (s) => soloSedeId == null || String(s.id) === String(soloSedeId);
  const planear = (ctx) =>
    planearEnvios(ctx.sedes, { header: ctx.cabecera, origen, corrida, siesaActivo: siesaEncendido, ahora });
  const escritura = { encolar, log };

  const resumen = {
    preliquidacion_id: id,
    resultado: "ok",
    dry_run: dryRun,
    liquidada: false,
    corregidas: 0,
    reevaluadas: 0,
    congeladas: 0,
    bloqueadas: 0,
    enviadas: 0,
    simuladas: 0,
    errores: 0,
    sin_confirmar: 0,
    inicial_pendiente: 0,
    omitidas: 0,
    pendientes: 0,
    agotado: false,
    cerrada: false,
    // Detalle por sede: `recosteo` (estado tras congelar), `envio` (resultado de procesarSede) y
    // `codigo` cuando no se pudo enviar (siesa_apagado, inicial_pendiente...).
    sedes: [],
  };
  const detalleSede = (sedeId) => {
    let d = resumen.sedes.find((x) => x.sede_id === sedeId);
    if (!d) resumen.sedes.push((d = { sede_id: sedeId }));
    return d;
  };

  let contexto = await leerContexto(id);
  if (contexto.cabecera.estado !== "abierta") return { ...resumen, resultado: "no_abierta" };

  if (!contexto.cabecera.liquidada_at) {
    if (!debeLiquidar({ preliq: contexto.cabecera, ahora })) return { ...resumen, resultado: "antes_del_corte" };
    if (gastoDeCabecera(contexto).bloqueo) {
      const escritas = dryRun ? 0 : await bloquearPorServicioCero(contexto.sedes, escritura);
      return { ...resumen, resultado: "servicio_cero", bloqueadas: escritas };
    }
    if (dryRun) return { ...resumen, liquidaria: true, pendientes: contexto.sedes.length };

    const liquidacion = await liquidarCabecera(id, contexto);
    if (liquidacion.resultado === "servicio_cero") {
      const escritas = await bloquearPorServicioCero((await leerContexto(id)).sedes, escritura);
      return { ...resumen, resultado: "servicio_cero", bloqueadas: escritas };
    }
    if (!["ok", "ya_liquidada"].includes(liquidacion.resultado)) return { ...resumen, resultado: liquidacion.resultado };
    resumen.liquidada = liquidacion.resultado === "ok";
    contexto = await leerContexto(id);
  }

  if (dryRun) {
    const plan = planear(contexto);
    return {
      ...resumen,
      plan: {
        por_corregir: plan.porCorregir.length,
        por_reevaluar: plan.porReevaluar.length,
        por_calcular: plan.porCalcular.length,
        por_enviar: plan.porEnviar.length,
        por_simular: plan.porSimular.length,
      },
      pendientes: plan.pendientes,
    };
  }

  // 1. Corregir (servicio_cero ya liquidada) y reevaluar (armado/costeo inválido, una vez por corrida).
  const plan1 = planear(contexto);
  let cambio = false;
  for (const sede of plan1.porCorregir) {
    const transicion = transicionSede("bloqueada", "corregida", { motivoBloqueo: sede.motivo_bloqueo });
    if ((await aplicarTransicion(sede, transicion, escritura)).ok) {
      resumen.corregidas += 1;
      cambio = true;
    }
  }
  // Un `enviando` abandonado sin intentos automáticos restantes pasa a `error` y se avisa.
  for (const sede of plan1.porAgotar.filter(esDeLaSede)) {
    const transicion = transicionSede("enviando", "abandono_agotado");
    if ((await aplicarTransicion(sede, transicion, escritura)).ok) {
      detalleSede(sede.id).envio = "reintentos_agotados";
      cambio = true;
    }
  }
  if (plan1.porReevaluar.length) {
    // El costeo hipotético de las sedes bloqueadas como si estuvieran vinculadas: solo se
    // escribe si ya no hay bloqueo de costeo (si sigue inválido no se toca ni se alerta).
    const ids = new Set(plan1.porReevaluar.map((s) => s.id));
    const hipotetico = await calcular({
      ...contexto,
      sedes: contexto.sedes.map((s) => (ids.has(s.id) ? { ...s, estado: "vinculada", motivo_bloqueo: null } : s)),
    });
    for (const sede of plan1.porReevaluar) {
      corrida.resumen.reevaluadas.push(sede.id);
      resumen.reevaluadas += 1;
      const costeo = hipotetico.porSede.get(String(sede.id));
      if (!costeo || costeo.bloqueos.length) continue;
      const transicion = transicionSede("bloqueada", "corregida", { motivoBloqueo: sede.motivo_bloqueo });
      if ((await aplicarTransicion(sede, transicion, escritura)).ok) cambio = true;
    }
  }
  if (cambio) contexto = await leerContexto(id);

  // 2. Congelar el costeo de las sedes que lo requieren.
  const plan2 = planear(contexto);
  if (plan2.porCalcular.length) {
    const calculo = await calcular(contexto);
    for (const original of plan2.porCalcular.filter(esDeLaSede)) {
      let sede = original;
      const costeo = calculo.porSede.get(String(sede.id));
      if (!costeo) continue;
      try {
        if (sede.estado === "enviando") {
          // M1: se libera el reclamo abandonado y se sigue como `calculada`.
          const liberar = transicionSede("enviando", "costeo_ok", { abandonado: true, envioId: sede.envio_id });
          const r = await aplicarTransicion(sede, liberar, escritura);
          if (!r.ok) {
            resumen.omitidas += 1;
            continue;
          }
          sede = { ...sede, estado: "calculada", version: r.sede_version, claim_token: null, claimed_at: null };
        }
        const { evento, ctx } = eventoDeCosteo(sede, costeo, { origen, siesaActivo: siesaEncendido });
        const transicion = transicionSede(sede.estado, evento, ctx);
        if (transicion.sinCambios) continue;
        const respuesta = await llamarRpc("carnes_preliq_congelar_sede", {
          p_sede_id: sede.id,
          p_sede_version: sede.version,
          p_orden_version: contexto.cabecera.orden_version,
          p_plan: armarPlanCongelar({ sede, transicion, montos: costeo, costeoFinal: calculo.detalle.get(String(sede.id)) }),
        });
        if (["version_cambiada", "no_liberada", "desde_invalido", "no_encontrada"].includes(respuesta?.resultado)) {
          resumen.omitidas += 1;
          detalleSede(sede.id).recosteo = respuesta.resultado;
          continue;
        }
        exigirOk(respuesta);
        resumen.congeladas += 1;
        if (!costeo.bloqueos.length) await avisarUtilidadNegativa({ sede, costeo, calculo, encolar, log });
        detalleSede(sede.id).recosteo = transicion.estado;
        if (transicion.campos?.motivo_bloqueo) detalleSede(sede.id).motivo_bloqueo = transicion.campos.motivo_bloqueo;
        if (transicion.estado === "bloqueada") resumen.bloqueadas += 1;
        await encolarAlertas(transicion, {
          encolar,
          preliquidacionId: sede.preliquidacion_id,
          sedeId: sede.id,
          ocurrencia: Number(sede.version) + 1,
          log,
        });
      } catch (error) {
        resumen.errores += 1;
        log.error?.(`Costeo de la sede ${sede.id} falló: ${error?.message}`);
      }
    }
    contexto = await leerContexto(id);
  }

  // R6: el servicio cargado tarde pero antes de liquidar (o cuyo registro falló) genera su alterna
  // informativa ahora que las sedes ya tienen montos congelados. Idempotente; nunca lanza ni envía.
  await registrarAlternaTardia(contexto.cabecera, { por, encolar, log });

  // 3. Reclamar y enviar SOLO con el costeo vigente (`costeoVigente`; el admin siempre pide recostear,
  //    por eso no se filtra por `requiereCosteo`).
  const plan3 = planear(contexto);
  const vigentes = (s) => costeoVigente(s, contexto.cabecera);
  const aProcesar = [
    ...plan3.porSimular.filter(vigentes),
    ...plan3.porEnviar.filter((i) => vigentes(i.sede)).map((i) => i.sede),
  ].filter(esDeLaSede);
  // M5: lo que el admin pidió enviar y no puede salir (SIESA apagado) se informa por sede.
  for (const { sede, motivo } of plan3.noReclamables ?? []) detalleSede(sede.id).codigo = motivo;
  let pedirCierre = false;
  // Sedes cuya oficial quedó `enviada` en ESTA corrida: sus CEI salen DESPUÉS de todas las oficiales.
  const conViscerasPendientes = [];
  for (const sede of aProcesar) {
    if (!hayPresupuesto()) {
      resumen.agotado = true;
      break;
    }
    try {
      const r = await procesarUna(sede, {
        header: contexto.cabecera,
        origen,
        corridaId: corrida.id,
        ahora,
        siesaActivo: siesaEncendido,
        por,
        timeoutMs: typeof timeoutMs === "function" ? timeoutMs() : timeoutMs,
        encolar,
        log,
      });
      const detalle = detalleSede(sede.id);
      detalle.envio = r?.resultado;
      if (r?.resultado === "no_reclamable") detalle.codigo = r.motivo;
      // `avisar_anulacion` NO se repite aquí: enviarOficialRecepcion/resolver ya mandan el correo.
      if (r?.efectos?.some((e) => e.tipo === "intentar_autocierre")) pedirCierre = true;
      if (r?.resultado === "enviada") {
        resumen.enviadas += 1;
        conViscerasPendientes.push({ sede, sedeVersion: r.sede_version });
      } else if (r?.resultado === "simulada") resumen.simuladas += 1;
      else if (r?.resultado === "error_envio" || r?.resultado === "error") resumen.errores += 1;
      else if (r?.resultado === "sin_confirmar") resumen.sin_confirmar += 1;
      else if (r?.resultado === "inicial_pendiente") resumen.inicial_pendiente += 1;
    } catch (error) {
      resumen.errores += 1;
      detalleSede(sede.id).envio = "error";
      log.error?.(`Envío de la sede ${sede.id} falló: ${error?.message}`);
    }
  }

  // D3/I5: tras un envío exitoso se evalúa el cierre automático (una vez por lote; nunca lanza).
  if (pedirCierre) {
    try {
      resumen.cerrada = (await intentarAutocierre(id, { log }))?.cerrada === true;
    } catch (error) {
      log.error?.(`Auto-cierre de la preliquidación ${id} falló: ${error?.message}`);
    }
  }

  // CEI de vísceras de las sedes que quedaron enviadas. Van DESPUÉS de todas las oficiales (un CEI lento no le
  // quita tiempo al corte de las demás sedes) y DESPUÉS del auto-cierre: cerrar la preliquidación es solo base
  // de datos y no depende del CEI, así que no debe esperar sus POST ni quedar sin hacer si el tiempo se acaba.
  // Cada CEI tiene su propio presupuesto, min(lo que queda, 90 s), y si no alcanza el mínimo seguro para un POST
  // no se arranca (`sin_tiempo`): lo toma el barrido horario.
  if (viscerasInline && siesaEncendido && contexto.cabecera.especie === "res") {
    const presupuestoCei = () => {
      const ms = restante();
      return ms == null ? null : Math.min(ms, PRESUPUESTO_CIERRE_RECEPCION_MS);
    };
    const contarVisceras = (sedeId, estado) => {
      resumen.visceras ??= {};
      resumen.visceras[estado] = (resumen.visceras[estado] ?? 0) + 1;
      detalleSede(sedeId).visceras = estado;
    };
    for (const { sede, sedeVersion } of conViscerasPendientes) {
      const ms = presupuestoCei();
      if (ms == null || ms < MINIMO_CEI_PRELIQUIDACION_MS) {
        contarVisceras(sede.id, "sin_tiempo");
        continue;
      }
      try {
        const r = await enviarViscerasSede(sede, {
          especie: contexto.cabecera.especie,
          sedeVersion,
          por,
          restante: presupuestoCei,
          siesaActivo: siesaEncendido,
          enviarVisceras,
          encolar,
          log,
        });
        contarVisceras(sede.id, r?.repetido ? "repetido" : (r?.estado ?? "desconocido"));
      } catch (error) {
        log.error?.(`Vísceras de la sede ${sede.id} fallaron: ${error?.message}`);
        contarVisceras(sede.id, "error");
      }
    }
  }

  resumen.pendientes = planear(await leerContexto(id)).pendientes;
  return resumen;
}

// ─── Endpoints del admin: procesar y cerrar ────────────────────────────────

/** Tiempo que queda para un envío dentro de la función serverless (null = ya no alcanza). */
function presupuestoAdmin(inicio) {
  return () => esperaParaEnvio(Date.now() - inicio, { maxEsperaMs: TIMEOUT_OFICIAL_MS, minimoMs: ESPERA_MINIMA_CIERRE_MS });
}

/**
 * Ejecuta una corrida de origen `admin` sobre una preliquidación abierta. La corrida queda
 * registrada (R14) y termina `ok` o `error`. `opciones.solo` limita el envío a una sede.
 */
async function correrComoAdmin(preliquidacionId, { soloSedeId = null, por = null, ahora = new Date(), ...inyectables } = {}) {
  const abrir = inyectables.abrirCorrida ?? abrirCorrida;
  const progreso = inyectables.registrarProgreso ?? registrarProgreso;
  const terminar = inyectables.terminarCorrida ?? terminarCorrida;
  const procesar = inyectables.procesar ?? procesarPreliquidacion;
  const log = inyectables.log ?? console;

  const corrida = await abrir({ origen: "admin", ahora });
  const restante = presupuestoAdmin(Date.now());
  let resumen;
  try {
    resumen = await procesar(preliquidacionId, {
      ahora,
      origen: "admin",
      corrida,
      por,
      soloSedeId,
      hayPresupuesto: () => restante() !== null,
      timeoutMs: () => restante() ?? ESPERA_MINIMA_CIERRE_MS,
      restante,
      log,
    });
    await progreso(corrida, { preliquidacionId, resultado: resumen });
  } catch (error) {
    await terminar(corrida, { error, ahora: new Date() }).catch(() => {});
    throw error;
  }
  await terminar(corrida, { ahora: new Date() });
  return { ...resumen, corrida_id: corrida.id };
}

/** El admin pide que se liquide y se envíe lo pendiente de la preliquidación (POST /:id/procesar). */
export async function procesarAdmin(id, opciones = {}) {
  const cabecera = await leerCabecera(id);
  if (cabecera.estado !== "abierta") throw resultadoAError({ resultado: "no_abierta" });
  return correrComoAdmin(id, opciones);
}

/**
 * El admin envía UNA sede (POST /sedes/:sedeId/procesar): primero se recostea (congelar) y luego
 * se reclama con el costeo vigente (T2). Responde `{recosteo, envio}`; con SIESA apagado no hay
 * "Enviar" sin resultado: la sede responde 409 `siesa_apagado` (M5).
 */
export async function procesarSedeAdmin(sedeId, opciones = {}) {
  const { data: sede, error } = await supabase.from(T_SEDES).select("*").eq("id", sedeId).maybeSingle();
  if (error) throw new Error(`Error al leer la sede: ${error.message}`);
  if (!sede) throw resultadoAError({ resultado: "no_encontrada" });
  const cabecera = await leerCabecera(sede.preliquidacion_id);
  if (cabecera.estado !== "abierta") throw resultadoAError({ resultado: "no_abierta" });

  const resumen = await correrComoAdmin(cabecera.id, { ...opciones, soloSedeId: sede.id });
  const detalle = resumen.sedes?.find((s) => String(s.sede_id) === String(sede.id)) ?? {};
  if (detalle.codigo === "siesa_apagado") throw resultadoAError({ resultado: "siesa_apagado" });

  const respuesta = {
    resultado: resumen.resultado,
    recosteo: detalle.recosteo ?? null,
    envio: detalle.envio ?? null,
    corrida_id: resumen.corrida_id,
    cerrada: resumen.cerrada === true,
  };
  if (detalle.codigo) respuesta.codigo = detalle.codigo;
  if (detalle.motivo_bloqueo) respuesta.motivo_bloqueo = detalle.motivo_bloqueo;
  return respuesta;
}

/** Cierre manual (POST /:id/cerrar). Lanza el error HTTP que corresponda al resultado de negocio. */
export async function cerrar(id, opciones = {}) {
  const cerrarFn = opciones.cerrarPreliquidacion ?? cerrarPreliquidacion;
  return exigirOk(await cerrarFn(id, opciones));
}

// ─── Recalcular no enviadas ────────────────────────────────────────────────

const CAMPOS_RECALCULAR = ["animales", "animal_en_pie", "servicio_por_animal", "tercero_id", "gastos", "retomas", "kilos_totales"];
const CAMPOS_QUE_CAMBIAN_EL_GASTO = ["animales", "animal_en_pie", "servicio_por_animal", "gastos"];
const ESTADOS_ENVIADOS = ["enviando", "enviada", "sin_confirmar"];
const ESTADOS_RECOSTEABLES = new Set(["vinculada", "calculada", "error", "lista_para_enviar", "anulada", "simulada", "bloqueada"]);
const MOTIVOS_RECOSTEO_HIPOTETICO = new Set(["servicio_cero", "armado_invalido", "costeo_invalido", "utilidad_negativa"]);

const dineroValido = (v) => {
  try {
    return aCentavos(v) >= 0n;
  } catch {
    return false;
  }
};

/**
 * Plan de `carnes_preliq_recalcular_no_enviadas`. Puro.
 *
 * Valida los cambios, recalcula el gasto con `gastoTotal` (única fórmula; incluye los saldos ya
 * aplicados, que forman parte del gasto congelado) y vuelve a planear la vinculación con los
 * animales nuevos: un desborde que ahora cabe se libera. Con `cambios` vacío es un recosteo puro:
 * no recalcula el gasto y solo la `orden_version` sube en la base.
 *
 * Si el cambio modifica `servicio_aplicado` y los saldos vigentes (pendiente o aplicado) nacidos de una alterna
 * suman un neto distinto de cero (centavos) con al menos uno pendiente, se rechaza con `saldo_alterna_vigente`:
 * la alterna y su saldo se calcularon contra el servicio aplicado anterior y `registrarAlterna` no los recalcula
 * (es idempotente por `servicio_at`). Si todos están aplicados el plan sigue; el aviso `saldo_alterna_aplicado`
 * lo entrega solo la RPC.
 *
 * @param {{cabecera: object, sedes: Array<object>, gastos?: Array<object>, saldosAplicados?: Array<object>,
 *   saldosOrigen?: Array<object>, cambios?: object}} p `sedes` en la forma de `aSedePlan`;
 *   `saldosOrigen` son los saldos cuyo origen es esta preliquidación
 * @returns {{ok: true, plan: object, cambios: object} | {ok: false, resultado: string}}
 */
export function armarPlanRecalcular({ cabecera, sedes, gastos = [], saldosAplicados = [], saldosOrigen = [], cambios = {} }) {
  if (Object.keys(cambios).some((k) => !CAMPOS_RECALCULAR.includes(k))) return { ok: false, resultado: "cambios_invalidos" };

  const aplicar = {};
  if (cambios.animales !== undefined) {
    const animales = Number(cambios.animales);
    if (!esEnteroPositivo(animales)) return { ok: false, resultado: "datos_invalidos" };
    aplicar.animales = animales;
  }
  for (const campo of ["animal_en_pie", "servicio_por_animal"]) {
    if (cambios[campo] === undefined) continue;
    if (!dineroValido(cambios[campo])) return { ok: false, resultado: "datos_invalidos" };
    aplicar[campo] = cambios[campo];
  }
  if (cambios.kilos_totales !== undefined) {
    // null quita los kilos totales (vuelve el reparto por animales). Cambiarlos es como cambiar animales o gasto:
    // sube la `orden_version`, marca `requiere_correccion` en las sedes ya enviadas y recostea las demás.
    if (cambios.kilos_totales === null) {
      aplicar.kilos_totales = null;
    } else {
      if (cabecera.especie !== "res") return { ok: false, resultado: "kilos_solo_res" };
      try {
        aplicar.kilos_totales = kilosTotalesTexto(cambios.kilos_totales);
      } catch {
        return { ok: false, resultado: "kilos_invalido" };
      }
    }
  }
  if (cambios.tercero_id !== undefined) {
    if (typeof cambios.tercero_id !== "string" || !cambios.tercero_id.trim()) return { ok: false, resultado: "datos_invalidos" };
    aplicar.tercero_id = cambios.tercero_id.trim();
  }
  if (cambios.gastos !== undefined) {
    const filas = Array.isArray(cambios.gastos) ? cambios.gastos : null;
    const valido =
      filas &&
      filas.every(
        (g) => g && typeof g.concepto === "string" && g.concepto.trim() && [1, -1].includes(Number(g.signo ?? 1)) && dineroValido(g.valor),
      );
    if (!valido) return { ok: false, resultado: "datos_invalidos" };
    aplicar.gastos = filas.map((g) => ({ concepto: g.concepto.trim(), valor: g.valor, signo: Number(g.signo ?? 1) }));
  }
  if (cambios.retomas !== undefined) {
    if (cabecera.especie !== "cerdo") return { ok: false, resultado: "retomas_solo_cerdo" };
    const filas = Array.isArray(cambios.retomas) ? cambios.retomas : null;
    const valido =
      filas &&
      filas.every(
        (r) =>
          r &&
          typeof r.nombre === "string" &&
          r.nombre.trim() &&
          Number.isFinite(Number(r.kilos ?? 0)) &&
          Number(r.kilos ?? 0) >= 0 &&
          dineroValido(r.precio ?? 0) &&
          dineroValido(r.precio_catalogo ?? 0),
      );
    if (!valido) return { ok: false, resultado: "datos_invalidos" };
    aplicar.retomas = filas.map((r) => ({
      vicera_item_id: r.vicera_item_id ?? null,
      nombre: r.nombre.trim(),
      unidad: r.unidad || "KL",
      kilos: Number(r.kilos ?? 0),
      precio: r.precio ?? 0,
      precio_catalogo: r.precio_catalogo ?? 0,
    }));
  }

  const animales = aplicar.animales ?? Number(cabecera.animales);
  const consumidasPorEnviadas = sedes.filter((s) => ESTADOS_ENVIADOS.includes(s.estado)).reduce((suma, s) => suma + s.animales, 0);
  if (animales < consumidasPorEnviadas) return { ok: false, resultado: "animales_insuficientes" };

  const { sedesFijas, sedesVinculadas } = particionar(sedes);
  const vinculacion = planearVinculacion({ animales, sedesFijas, sedesVinculadas });
  // Las sedes ya costeadas (fijas) consumen siempre: si no caben no hay a quién desbordar.
  if (vinculacion.restantes < 0) return { ok: false, resultado: "excede_capacidad" };

  const plan = {
    orden_version: cabecera.orden_version,
    reordenar: reordenarCambiadas(vinculacion.orden, sedesVinculadas),
    excede: vinculacion.excede,
    liberadas: vinculacion.liberadas,
    restantes: vinculacion.restantes,
  };

  if (CAMPOS_QUE_CAMBIAN_EL_GASTO.some((k) => cambios[k] !== undefined)) {
    const gasto = gastoTotal({
      animalEnPie: aplicar.animal_en_pie ?? cabecera.animal_en_pie,
      servicioPrecorte: cabecera.servicio_precorte,
      servicioPorAnimal: aplicar.servicio_por_animal ?? cabecera.servicio_por_animal,
      animales,
      gastos: aplicar.gastos ?? gastos,
      saldos: saldosAplicados.map((s) => ({ ...s, estado: "pendiente" })),
    });
    if (gasto.bloqueo) return { ok: false, resultado: "servicio_cero" };
    const { servicio_aplicado: servicioAplicado, gasto_total: gastoTotalTexto, costo_por_animal: costoPorAnimal } = gasto.plan;
    const cambiaServicioAplicado = cabecera.servicio_aplicado == null || aCentavos(servicioAplicado) !== aCentavos(cabecera.servicio_aplicado);
    if (cambiaServicioAplicado) {
      // Solo bloquea con neto vigente distinto de cero (centavos) y algún saldo pendiente; si todo se aplicó
      // el recálculo sigue y la RPC es la única que devuelve el aviso `saldo_alterna_aplicado`.
      const vigentes = saldosOrigen.filter((x) => x.alterna_id != null && (x.estado === "pendiente" || x.estado === "aplicado"));
      const neto = vigentes.reduce((suma, x) => suma + aCentavos(x.valor), 0n);
      if (neto !== 0n && vigentes.some((x) => x.estado === "pendiente")) return { ok: false, resultado: "saldo_alterna_vigente" };
    }
    Object.assign(plan, { servicio_aplicado: servicioAplicado, gasto_total: gastoTotalTexto, costo_por_animal: costoPorAnimal });
  }

  return { ok: true, plan, cambios: aplicar };
}

/** Recostea UNA sede sin enviar (sin tocar SIESA). Una falla de la sede se informa, no se propaga. */
async function recostearParaRecalcular(sede, { calculo, contexto, siesaEncendido, encolar, log }) {
  const costeo = calculo.porSede.get(String(sede.id));
  if (!costeo) return { sede_id: sede.id, recosteo: "sin_costeo" };
  try {
    const { evento, ctx } = eventoDeCosteo(sede, costeo, { origen: "recalcular", siesaActivo: siesaEncendido });
    const transicion = transicionSede(sede.estado, evento, ctx);
    if (transicion.sinCambios) return { sede_id: sede.id, recosteo: "sin_cambios" };
    const respuesta = await llamarRpc("carnes_preliq_congelar_sede", {
      p_sede_id: sede.id,
      p_sede_version: sede.version,
      p_orden_version: contexto.cabecera.orden_version,
      p_plan: armarPlanCongelar({ sede, transicion, montos: costeo, costeoFinal: calculo.detalle.get(String(sede.id)) }),
    });
    if (["version_cambiada", "no_liberada", "desde_invalido", "no_encontrada"].includes(respuesta?.resultado)) {
      return { sede_id: sede.id, recosteo: respuesta.resultado };
    }
    exigirOk(respuesta);
    if (!costeo.bloqueos.length) await avisarUtilidadNegativa({ sede, costeo, calculo, encolar, log });
    await encolarAlertas(transicion, {
      encolar,
      preliquidacionId: sede.preliquidacion_id,
      sedeId: sede.id,
      ocurrencia: Number(sede.version) + 1,
      log,
    });
    const detalle = { sede_id: sede.id, recosteo: transicion.estado };
    if (transicion.campos?.motivo_bloqueo) detalle.motivo_bloqueo = transicion.campos.motivo_bloqueo;
    return detalle;
  } catch (error) {
    log.error?.(`El recosteo de la sede ${sede.id} falló: ${error?.message}`);
    return { sede_id: sede.id, recosteo: "error" };
  }
}

/** Aviso cuando el recálculo cambió el servicio aplicado y el saldo de alterna ya se había aplicado a otra preliquidación. */
export const AVISO_RECALCULAR_SALDO_APLICADO = Object.freeze({
  codigo: "saldo_alterna_aplicado",
  mensaje:
    "El servicio aplicado cambió, pero el saldo de la liquidación alterna ya se aplicó en otra preliquidación: " +
    "ese saldo no se recalculó.",
});

/**
 * "Recalcular no enviadas" (`POST /:id/recalcular`). Aplica `cambios` a la cabecera ya liquidada
 * (`{}` = recosteo puro), vuelve a planear la vinculación, marca las sedes ya enviadas con
 * `requiere_correccion` y recostea cada sede sin enviar con los destinos de la tabla de
 * transiciones (`costeo_ok`, origen `recalcular`). NO envía nada a SIESA: lo que queda en
 * `lista_para_enviar` sale por el botón del admin.
 *
 * @param {number|string} id
 * @param {{cambios?: object, motivo?: string|null}} [entrada]
 * @param {{por?: string|null, siesaActivo?: boolean, encolar?: Function, log?: object}} [opciones]
 */
export async function recalcular(id, { cambios = {}, motivo = null } = {}, opciones = {}) {
  const { por = null, encolar = encolarAlerta, log = console } = opciones;
  const siesaEncendido = opciones.siesaActivo ?? siesaActivo();

  const respuesta = await conReintentoVersion(async () => {
    const contexto = await leerContexto(id);
    const { cabecera } = contexto;
    if (cabecera.estado !== "abierta") return { resultado: "no_abierta" };
    if (!cabecera.liquidada_at) return { resultado: "no_liquidada" };
    const saldosAplicados = await leerLista(T_SALDOS, { destino_preliquidacion_id: id, estado: "aplicado" });
    const saldosOrigen = await leerLista(T_SALDOS, { origen_preliquidacion_id: id });
    const armado = armarPlanRecalcular({
      cabecera,
      sedes: contexto.sedes.map(aSedePlan),
      gastos: contexto.gastos,
      saldosAplicados,
      saldosOrigen,
      cambios,
    });
    if (!armado.ok) return { resultado: armado.resultado };
    return llamarRpc("carnes_preliq_recalcular_no_enviadas", {
      p_id: id,
      p_version: cabecera.version,
      p_cambios: armado.cambios,
      p_plan: armado.plan,
      p_por: por,
      p_motivo: motivo,
    });
  });
  exigirOk(respuesta);

  // Con la cabecera ya cambiada: se relee todo y se recostea cada sede sin enviar.
  const contexto = await leerContexto(id);
  const hipoteticas = new Set(
    contexto.sedes.filter((s) => s.estado === "bloqueada" && !esDesborde(s) && MOTIVOS_RECOSTEO_HIPOTETICO.has(s.motivo_bloqueo)).map((s) => s.id),
  );
  const calculo = await calcular({
    ...contexto,
    sedes: contexto.sedes.map((s) => (hipoteticas.has(s.id) ? { ...s, estado: "vinculada", motivo_bloqueo: null } : s)),
  });
  const recosteo = [];
  for (const sede of contexto.sedes.filter((s) => ESTADOS_RECOSTEABLES.has(s.estado) && !esDesborde(s))) {
    recosteo.push(await recostearParaRecalcular(sede, { calculo, contexto, siesaEncendido, encolar, log }));
  }

  // Las sedes ya enviadas conservan sus montos: se avisa que necesitan corrección.
  for (const marcada of respuesta.sedes_marcadas ?? []) {
    try {
      await encolar({
        evento: "requiere_correccion",
        preliquidacionId: id,
        sedeId: marcada.sede_id,
        ocurrencia: marcada.sede_version,
        detalle: { por, motivo },
      });
    } catch (error) {
      log.warn?.(`No se pudo encolar la alerta requiere_correccion de la sede ${marcada.sede_id}: ${error?.message}`);
    }
  }

  return {
    resultado: "ok",
    version: respuesta.version,
    orden_version: respuesta.orden_version,
    sedes_marcadas: respuesta.sedes_marcadas ?? [],
    aviso: respuesta.aviso === "saldo_alterna_aplicado" ? AVISO_RECALCULAR_SALDO_APLICADO : null,
    recosteo,
    preliquidacion: await obtener(id),
  };
}
