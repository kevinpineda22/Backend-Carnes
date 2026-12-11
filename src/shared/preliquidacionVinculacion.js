/**
 * Vinculación de recepciones de taller (sedes) a una preliquidación.
 *
 * Todo es puro: las RPC solo persisten el plan que sale de aquí.
 *
 * Una sede se identifica por `recepcionId` (único por sede). Campos usados:
 * `animales`, `orden`, `fechaIngreso` (YYYY-MM-DD, Bogotá), `recibidoAt`
 * (instante de cierre; hace de "hora de ingreso", que la tabla no guarda),
 * `estado`, `motivoBloqueo`, `liberadaAt`.
 *
 * Res (ver `vinculaHastaAgotar`): ni el corte ni la ventana cierran el vínculo; la preliquidación recibe talleres
 * hasta agotar sus animales. `elegirPreliquidacion` toma la abierta más antigua que aún tiene animales por
 * vincular (`restantes > 0`); si todas están completas, la más antigua (el taller queda en desborde, como siempre).
 * El corte de res y de cerdo solo decide cuándo se liquida.
 */

import {
  corteDePreliquidacion,
  corteEfectivo,
  enVentana,
  finDiaBogota,
  vinculaHastaAgotar,
  VENTANA_FIN_SIN_LIMITE,
  ventanaFin as calcularVentanaFin,
} from "./preliquidacionTiempo.js";

// ─── elegirPreliquidacion ──────────────────────────────────────────────────

/**
 * Corte efectivo que tendría la preliquidación DESPUÉS de vincular una recepción con esa fecha de ingreso:
 * una sin primer ingreso empieza en esa fecha, una no liquidada con un ingreso anterior se adelanta a ella
 * (`planearVentana`), y en cualquier otro caso la fecha no cambia. El corte manual, si existe, manda siempre.
 * @returns {Date|null}
 */
export function corteResultanteDelVinculo(preliq, fechaIngreso) {
  const actual = preliq?.fecha_primer_ingreso ?? null;
  const mueve = !actual || (!preliq.liquidada_at && !!fechaIngreso && fechaIngreso < actual);
  return corteEfectivo({
    fechaPrimerIngreso: mueve && fechaIngreso ? fechaIngreso : actual,
    corteManual: preliq?.corte_manual,
  });
}

/**
 * ¿El corte de la preliquidación ya cerró el vínculo automático para este instante? El instante igual al
 * corte ya está cerrado: a partir de ahí la corrida programada liquida (`debeLiquidar`).
 *
 * Res y cerdo nunca están cerradas por el corte: vinculan hasta agotar sus animales (`vinculaHastaAgotar`).
 *
 * Con `fechaIngreso` se mide contra el corte que RESULTA del vínculo (`corteResultanteDelVinculo`): una
 * preliquidación sin iniciar, o que se adelantaría a un ingreso anterior, tendría el corte de esa fecha, y una
 * recepción cerrada después de él no entra. Sin `fechaIngreso` solo cuenta el corte actual, y una preliquidación
 * sin primer ingreso no tiene corte (nunca está cerrada).
 *
 * @param {object} preliq fila de `carnes_preliquidaciones` (`fecha_primer_ingreso`, `corte_manual`, `liquidada_at`)
 * @param {Date|string|number} instante
 * @param {string|null} [fechaIngreso] YYYY-MM-DD (Bogotá) de la recepción que se vincularía
 */
export function corteCerroElVinculo(preliq, instante, fechaIngreso = null) {
  if (vinculaHastaAgotar(preliq?.especie)) return false;
  const corte = fechaIngreso ? corteResultanteDelVinculo(preliq, fechaIngreso) : corteDePreliquidacion(preliq);
  if (!corte) return false;
  return new Date(instante).getTime() >= corte.getTime();
}

/**
 * Elige la preliquidación destino de una recepción: la abierta de la especie cuya
 * ventana contiene la fecha de ingreso; si no hay, la que aún no empezó
 * (`fecha_primer_ingreso` NULL).
 *
 * Un ingreso anterior al primer ingreso solo entra mientras la preliquidación no
 * se haya liquidado (entonces la ventana se adelanta, ver `planearVentana`).
 *
 * Con `instante` (el momento en que se cerró la recepción) el vínculo automático se cierra en el corte:
 * una preliquidación cuyo corte efectivo RESULTANTE del vínculo (ver `corteCerroElVinculo`) ya llegó a ese
 * instante no recibe la recepción, aunque su ventana (que dura hasta el fin del día siguiente) todavía la
 * contenga; si otra candidata sí puede, se elige esa. Sin `instante` solo cuenta la ventana.
 *
 * @param {{abiertas: Array<object>, especie: string, fechaIngreso: string, instante?: Date|string|null}} p
 * @returns {{ok: true, preliquidacionId: *} | {ok: false, motivo: "sin_preliquidacion"|"fuera_ventana"|"corte_cerrado"}}
 */
export function elegirPreliquidacion({ abiertas, especie, fechaIngreso, instante = null }) {
  const delaEspecie = abiertas.filter((p) => p.especie === especie && p.estado === "abierta");
  if (delaEspecie.length === 0) return { ok: false, motivo: "sin_preliquidacion" };
  if (vinculaHastaAgotar(especie)) return elegirHastaAgotar({ delaEspecie, fechaIngreso });

  const candidatas = instante == null ? delaEspecie : delaEspecie.filter((p) => !corteCerroElVinculo(p, instante, fechaIngreso));
  if (candidatas.length === 0) return { ok: false, motivo: "corte_cerrado" };

  const contiene = (p) => {
    if (!p.fecha_primer_ingreso) return false;
    if (fechaIngreso < p.fecha_primer_ingreso && p.liquidada_at) return false;
    return enVentana({ ingreso: fechaIngreso, ventanaFin: p.ventana_fin });
  };

  const conVentana = candidatas
    .filter(contiene)
    .sort((a, b) => (a.fecha_primer_ingreso < b.fecha_primer_ingreso ? -1 : a.fecha_primer_ingreso > b.fecha_primer_ingreso ? 1 : a.id - b.id));
  if (conVentana.length > 0) return { ok: true, preliquidacionId: conVentana[0].id };

  const sinIniciar = candidatas.filter((p) => !p.fecha_primer_ingreso).sort((a, b) => a.id - b.id);
  if (sinIniciar.length > 0) return { ok: true, preliquidacionId: sinIniciar[0].id };

  return { ok: false, motivo: "fuera_ventana" };
}

const porInicio = (a, b) =>
  a.fecha_primer_ingreso < b.fecha_primer_ingreso ? -1 : a.fecha_primer_ingreso > b.fecha_primer_ingreso ? 1 : a.id - b.id;

/**
 * Elección para las especies que vinculan hasta agotar los animales (res y cerdo; sin corte ni ventana que cierren). Entre las
 * abiertas que admiten la fecha de ingreso (una ya liquidada solo acepta un ingreso anterior dentro de
 * `DIAS_ANTERIOR_MAX`; uno posterior entra siempre), elige la más antigua con animales por vincular. Una sin
 * iniciar va después de las iniciadas. Con todas completas (`restantes` 0) se elige la más antigua: la recepción
 * queda en desborde y se alerta, como con cualquier preliquidación llena. `restantes` ausente cuenta como "hay cupo".
 */
function elegirHastaAgotar({ delaEspecie, fechaIngreso }) {
  const admiteFecha = (p) =>
    !p.fecha_primer_ingreso ||
    !p.liquidada_at ||
    fechaIngreso >= p.fecha_primer_ingreso ||
    esIngresoAnteriorPermitido({ fechaPrimerIngreso: p.fecha_primer_ingreso, fechaIngreso });
  const candidatas = delaEspecie.filter(admiteFecha);
  if (candidatas.length === 0) return { ok: false, motivo: "fuera_ventana" };

  const iniciadas = candidatas.filter((p) => p.fecha_primer_ingreso).sort(porInicio);
  const sinIniciar = candidatas.filter((p) => !p.fecha_primer_ingreso).sort((a, b) => a.id - b.id);
  const conCupo = (p) => p.restantes == null || Number(p.restantes) > 0;
  const elegida = [...iniciadas, ...sinIniciar].find(conCupo) ?? iniciadas[0] ?? sinIniciar[0];
  return { ok: true, preliquidacionId: elegida.id };
}

// ─── planearVentana ────────────────────────────────────────────────────────

/**
 * Fin de ventana con corte manual: el mayor entre el fin por fecha y el fin del día (Bogotá) del
 * corte. Así, correr el corte para esperar sedes tardías no deja la ventana cerrada antes que él.
 * @returns {Date}
 */
export function ventanaConCorte(fechaPrimerIngreso, dias, corteManual, especie = null) {
  if (vinculaHastaAgotar(especie)) return VENTANA_FIN_SIN_LIMITE;
  const porFecha = calcularVentanaFin(fechaPrimerIngreso, dias);
  if (!corteManual) return porFecha;
  const delCorte = finDiaBogota(corteManual);
  return delCorte.getTime() > porFecha.getTime() ? delCorte : porFecha;
}

/** Días calendario (Bogotá) hacia atrás del primer ingreso que admite el vínculo manual "anterior". */
export const DIAS_ANTERIOR_MAX = 2;

/**
 * ¿La fecha de ingreso es anterior al primer ingreso pero está dentro de los `dias` días calendario
 * previos (inclusive)? Aritmética sobre fechas `YYYY-MM-DD` (Bogotá), sin horas ni zona del servidor.
 * @returns {boolean}
 */
export function esIngresoAnteriorPermitido({ fechaPrimerIngreso, fechaIngreso, dias = DIAS_ANTERIOR_MAX }) {
  if (!fechaPrimerIngreso || !fechaIngreso || fechaIngreso >= fechaPrimerIngreso) return false;
  const limite = new Date(`${fechaPrimerIngreso}T00:00:00Z`);
  limite.setUTCDate(limite.getUTCDate() - dias);
  return fechaIngreso >= limite.toISOString().slice(0, 10);
}

/**
 * Inicio y fin de ventana tras vincular una recepción: el primer ingreso los fija;
 * un ingreso más temprano los adelanta solo si todavía no se liquidó. Con `corteManual`
 * la ventana llega al menos hasta el fin del día de ese corte (`ventanaConCorte`). Res y cerdo no tienen ventana
 * (`VENTANA_FIN_SIN_LIMITE`; igual cerdo) y siempre acepta, aun ya liquidada, un ingreso anterior dentro de `DIAS_ANTERIOR_MAX`
 * (liquida con el primer taller, y un taller de un día previo puede cerrarse después).
 *
 * Con `permitirAnterior` (solo el vínculo manual del admin) una preliquidación YA liquidada acepta un
 * ingreso hasta `DIAS_ANTERIOR_MAX` días antes de su primer ingreso SIN moverlo: la fecha, el corte y la
 * ventana quedan como están (`cambia: false`) y `anterior: true` avisa a la RPC de que esa excepción se pidió.
 * @returns {{cambia: boolean, anterior: boolean, fechaPrimerIngreso: string, ventanaFin: Date}}
 */
export function planearVentana({
  fechaPrimerIngreso,
  liquidadaAt,
  fechaIngreso,
  dias = 2,
  corteManual = null,
  permitirAnterior = false,
  especie = null,
}) {
  const adelanta = !!fechaPrimerIngreso && !liquidadaAt && fechaIngreso < fechaPrimerIngreso;
  const inicia = !fechaPrimerIngreso;
  const inicio = inicia || adelanta ? fechaIngreso : fechaPrimerIngreso;
  const anterior =
    (permitirAnterior || vinculaHastaAgotar(especie)) &&
    !!liquidadaAt &&
    esIngresoAnteriorPermitido({ fechaPrimerIngreso, fechaIngreso });
  return {
    cambia: inicia || adelanta,
    anterior,
    fechaPrimerIngreso: inicio,
    ventanaFin: ventanaConCorte(inicio, dias, corteManual, especie),
  };
}

// ─── planearVinculacion ────────────────────────────────────────────────────

function tiempo(valor) {
  return valor == null ? Number.POSITIVE_INFINITY : new Date(valor).getTime();
}

/** Prioridad de vinculación: (fecha de ingreso, recibido_at con NULL al final, recepción). */
function porPrioridad(a, b) {
  if (a.fechaIngreso !== b.fechaIngreso) return a.fechaIngreso < b.fechaIngreso ? -1 : 1;
  const ta = tiempo(a.recibidoAt);
  const tb = tiempo(b.recibidoAt);
  if (ta !== tb) return ta < tb ? -1 : 1;
  return a.recepcionId - b.recepcionId;
}

function validarAnimales(valor, nombre) {
  if (!Number.isInteger(valor) || valor <= 0) {
    throw new Error(`animales ${nombre} debe ser un entero > 0: ${valor}`);
  }
}

/** Una fija consume salvo que sea un desborde que aún no se liberó (D2). */
function esDesborde(sede) {
  return sede.estado === "bloqueada" && sede.motivoBloqueo === "excede_animales" && !sede.liberadaAt;
}

/**
 * Plan de vinculación.
 *
 * - `sedesFijas`: toda sede que no está en `vinculada`. Conservan su `orden`, nunca
 *   se reordenan y consumen primero (R3). Un desborde sin liberar no consume.
 * - `sedesVinculadas` (y la `candidata`): se ordenan por prioridad y reciben los
 *   slots de `orden` que ya ocupaban más uno nuevo (`max(orden) + 1`). Las que no
 *   caben pasan a `excede` y no consumen (las siguientes más pequeñas aún pueden entrar).
 * - Con la capacidad que queda, los desbordes fijos que ahora caben salen en
 *   `liberadas`: siguen `bloqueada(excede_animales)` y consumen desde ahora.
 *
 * @returns {{orden: Array<{recepcionId: *, orden: number}>, vincular: Array<*>, excede: Array<*>,
 *   liberadas: Array<*>, restantes: number, candidata: "vinculada"|"excede"|null}}
 */
export function planearVinculacion({ animales, sedesFijas = [], sedesVinculadas = [], candidata = null }) {
  validarAnimales(animales, "de la preliquidación");
  for (const s of [...sedesFijas, ...sedesVinculadas, ...(candidata ? [candidata] : [])]) {
    validarAnimales(s.animales, `de la sede ${s.recepcionId}`);
  }
  const vistos = new Set();
  for (const s of [...sedesFijas, ...sedesVinculadas, ...(candidata ? [candidata] : [])]) {
    if (vistos.has(s.recepcionId)) throw new Error(`sede duplicada en el plan: ${s.recepcionId}`);
    vistos.add(s.recepcionId);
  }

  let restantes = animales;
  for (const f of sedesFijas) if (!esDesborde(f)) restantes -= f.animales;

  // Slots: los de las vinculadas actuales + uno nuevo para la candidata.
  const slots = sedesVinculadas.map((s) => s.orden);
  if (candidata) {
    const maximo = Math.max(0, ...sedesFijas.map((s) => s.orden), ...sedesVinculadas.map((s) => s.orden));
    slots.push(maximo + 1);
  }
  slots.sort((a, b) => a - b);

  const pool = [...sedesVinculadas, ...(candidata ? [candidata] : [])].sort(porPrioridad);
  const orden = [];
  const vincular = [];
  const excede = [];
  pool.forEach((sede, i) => {
    orden.push({ recepcionId: sede.recepcionId, orden: slots[i] });
    if (sede.animales <= restantes) {
      restantes -= sede.animales;
      vincular.push(sede.recepcionId);
    } else {
      excede.push(sede.recepcionId);
    }
  });

  const liberadas = [];
  for (const f of sedesFijas.filter(esDesborde).sort(porPrioridad)) {
    if (f.animales <= restantes) {
      restantes -= f.animales;
      liberadas.push(f.recepcionId);
    }
  }

  return {
    orden,
    vincular,
    excede,
    liberadas,
    restantes,
    candidata: candidata ? (excede.includes(candidata.recepcionId) ? "excede" : "vinculada") : null,
  };
}

// ─── planearDesvinculacion ─────────────────────────────────────────────────

/** Estados de sede que ya salieron (o están saliendo) hacia SIESA: no se desvinculan. */
const ESTADOS_ENVIADOS = new Set(["enviando", "enviada", "sin_confirmar", "anulada"]);

/**
 * Plan de desvinculación (M4): quita la sede y recalcula la capacidad igual que
 * una vinculación, de modo que los desbordes que ahora caben salen en `liberadas`
 * (si no, quedarían bloqueados para siempre aunque sobre capacidad).
 *
 * Las sedes fijas restantes no se reordenan; las vinculadas se reasignan a los
 * slots que ya ocupaban (sin el de la sede quitada).
 *
 * @returns {{ok: true, desvinculada: *} & ReturnType<typeof planearVinculacion>
 *   | {ok: false, motivo: "sede_enviada"|"no_vinculada"}}
 */
export function planearDesvinculacion({ animales, sedesFijas = [], sedesVinculadas = [], recepcionId }) {
  const objetivo = [...sedesFijas, ...sedesVinculadas].find((s) => s.recepcionId === recepcionId);
  if (!objetivo) return { ok: false, motivo: "no_vinculada" };
  if (ESTADOS_ENVIADOS.has(objetivo.estado)) return { ok: false, motivo: "sede_enviada" };

  const plan = planearVinculacion({
    animales,
    sedesFijas: sedesFijas.filter((s) => s.recepcionId !== recepcionId),
    sedesVinculadas: sedesVinculadas.filter((s) => s.recepcionId !== recepcionId),
  });
  return { ok: true, desvinculada: recepcionId, ...plan };
}
