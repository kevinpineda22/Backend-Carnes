/**
 * Bonificación (chorizos y jamonada): registrar y mandar el CEI motivo 04 a SIESA al instante.
 *
 * Orquestación con dependencias inyectables (`deps`), para probar cada camino sin
 * red ni Supabase. Las reglas puras viven en `shared/bonificacion.js`.
 *
 * Garantías:
 *   · Idempotencia: la clave del cliente es UNIQUE. Repetir la misma petición nunca
 *     crea otro CEI; devuelve el estado de la primera.
 *   · Un fallo incierto (timeout, corte, 502/503/504) queda `sin_confirmar` y NO se
 *     reintenta solo ni con la misma clave: SIESA pudo haberlo creado.
 *   · Una sede no puede tener dos bonificaciones del ítem pendientes en SIESA: un índice
 *     parcial (sql/047) sobre `enviando`/`sin_confirmar` lo impide y el modelo lo traduce a
 *     409 BONIFICACION_PENDIENTE hasta que el admin resuelva la anterior.
 *   · Solo `error` (rechazo claro) y `apagado` (nunca salió) admiten volver a mandar
 *     con la misma clave.
 */

import * as BonificacionModel from "../models/Bonificacion.model.js";
import * as SedeModel from "../models/Sede.model.js";
import { createError } from "../middleware/errorHandler.js";
import { documentoTransformaciones, siesaActivo, siesaConfigurado } from "../config/siesa.js";
import {
  MOTIVO_BONIFICACION,
  PRESUPUESTO_COSTO_MS,
  TAM_PAGINA_COSTO,
  TIMEOUT_BONIFICACION_MS,
  consultaCostoBonificacion,
  costoUnitarioBonificacion,
  productoBonificacion,
  productoPorItem,
} from "../config/bonificacion.js";
import {
  ESTADOS_BONIFICACION as E,
  ESTADOS_REINTENTABLES,
  bloqueosBonificacion,
  construirPayloadBonificacion,
  costoPromedioDeInventario,
  mensajeCantidad,
  referenciaBonificacion,
  textoCantidad,
} from "../shared/bonificacion.js";
import { traerTodasLasPaginas } from "./connekta.service.js";
import { mensajeVerificacionQr } from "../shared/aperturaProveedor.js";
import { hoyBogota } from "../shared/fechaBogota.js";
import { enviarASiesa } from "./siesa.service.js";
import { destinatariosAdmin, sendEmail } from "./email.service.js";

const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Aviso al admin cuando una bonificación no quedó en SIESA. Best-effort: nunca lanza. */
async function avisarFallo(fila, sede, { enviarCorreo = sendEmail, destinatarios = destinatariosAdmin, log = console } = {}) {
  try {
    const producto = productoPorItem(fila.item);
    const to = destinatarios();
    if (!to.length) {
      log.warn?.(`[bonificacion] ${fila.estado} #${fila.id}: ${fila.error} (CARNES_MAIL_ADMIN vacío, no se avisó por correo)`);
      return;
    }
    const titulo = fila.estado === E.SIN_CONFIRMAR ? "Bonificación sin confirmar en SIESA" : "Bonificación NO llegó a SIESA";
    const filas = [
      ["Sede", sede?.nombre],
      ["Cantidad", `${textoCantidad(fila.cantidad)} ${producto?.nota.unidad ?? ""} (${producto?.nombre ?? fila.item})`.replace("  ", " ")],
      ["Registrada por", fila.recibido_por || "—"],
      ["Estado", fila.estado],
      ["Referencia", fila.referencia],
      ["Detalle", fila.error],
    ]
      .map(([k, v]) => `<tr><td style="color:#6b7280;padding-right:12px;">${esc(k)}</td><td><strong>${esc(v)}</strong></td></tr>`)
      .join("");
    const aviso =
      fila.estado === E.SIN_CONFIRMAR
        ? "SIESA pudo haber creado el documento. Verificalo en SIESA antes de hacer nada y resolvelo desde el panel."
        : "SIESA no lo recibió. Se puede volver a registrar.";
    await enviarCorreo({
      to,
      subject: `${titulo} — ${sede?.nombre ?? ""} (#${fila.id})`,
      html: `<div style="font-family:sans-serif"><h2>${esc(titulo)}</h2><p>${esc(aviso)}</p><table>${filas}</table></div>`,
    });
  } catch (e) {
    log.error?.(`[bonificacion] no se pudo avisar el fallo #${fila?.id}: ${e.message}`);
  }
}

/** `waitUntil` del proyecto, con carga perezosa. `false` si no hay: el aviso corre sin registrarse. */
async function segundoPlanoPorDefecto(crearTarea) {
  const { waitUntilPorDefecto } = await import("./preliquidacionInmediato.js");
  return waitUntilPorDefecto(crearTarea);
}

/**
 * Manda el aviso al admin SIN bloquear la respuesta al celular. Se registra con `waitUntil`
 * para que la función no se congele antes de que salga el correo; sin él corre sin esperarse.
 * Nunca lanza.
 */
async function despacharAviso(d, fila, sede) {
  const tarea = () => Promise.resolve(d.avisarFallo(fila, sede)).catch(() => {});
  try {
    if (await d.segundoPlano(tarea)) return;
  } catch {
    // Sin waitUntil: se manda igual, sin esperar.
  }
  tarea();
}

/**
 * Lee de Connekta el inventario con costo promedio (solo lectura). Trae todas las páginas:
 * la consulta no admite filtros y devuelve todas las bodegas.
 */
async function leerInventarioCosto() {
  const { crudas } = await traerTodasLasPaginas(
    consultaCostoBonificacion(),
    TAM_PAGINA_COSTO,
    Date.now() + PRESUPUESTO_COSTO_MS,
  );
  return crudas;
}

/**
 * Costo unitario del producto para ESTA sede. Chorizo: el fijo. Jamonada: el costo promedio de
 * SIESA en la bodega de la sede; sin él (falla de Connekta, sin fila, ambiguo o ≤0) no se manda
 * nada ni se usa un costo de respaldo.
 */
async function resolverCosto(d, producto, sede) {
  if (producto.costo === "fijo") return costoUnitarioBonificacion();
  let filas;
  try {
    filas = await d.leerInventarioCosto();
  } catch (e) {
    d.log?.error?.(`[bonificacion] no se pudo leer el costo promedio de SIESA: ${e.message}`);
    // 424 y no 502/503/504: el cliente trata esos como "puede haber salido". Aquí NO salió nada.
    throw createError(
      424,
      "No se pudo consultar el costo promedio en SIESA. Intentá de nuevo en un momento; si sigue, avisale al administrador.",
      "COSTO_NO_DISPONIBLE",
    );
  }
  const r = costoPromedioDeInventario(filas, { bodega: sede.bodega_siesa, item: producto.item });
  if (!r.ok) {
    if (r.motivo === "ambiguo") {
      d.log?.warn?.(
        `[bonificacion] costo ambiguo del ítem ${producto.item} en la bodega ${sede.bodega_siesa}: ${JSON.stringify(r.filasConflicto)}`,
      );
    }
    throw createError(409, r.mensaje, "COSTO_NO_DISPONIBLE");
  }
  return r.costo;
}

const DEPS_REALES = {
  leerInventarioCosto,
  verificarQr: SedeModel.verificarQr,
  leerSede: BonificacionModel.leerSede,
  hayPendiente: BonificacionModel.hayPendiente,
  insertar: BonificacionModel.insertar,
  reclamar: BonificacionModel.reclamar,
  leerPorClave: BonificacionModel.buscarPorClave,
  finalizar: BonificacionModel.finalizar,
  enviar: enviarASiesa,
  siesaActivo,
  siesaConfigurado,
  avisarFallo,
  segundoPlano: segundoPlanoPorDefecto,
  ahora: () => new Date(),
  log: console,
};

/** Cuerpo de la respuesta: lo que el celular necesita para decidir qué mostrar. */
function respuesta(fila, sede, extra = {}) {
  const producto = productoPorItem(fila.item);
  return {
    producto: producto?.clave ?? null,
    item: fila.item ?? null,
    unidad: producto?.um ?? null,
    estado: fila.estado,
    referencia: fila.referencia ?? null,
    error: fila.error ?? null,
    bonificacion_id: fila.id,
    cantidad: Number(fila.cantidad),
    sede: sede ? { id: sede.id, nombre: sede.nombre } : null,
    ...extra,
  };
}

/**
 * @param {{qr_token: string, cantidad: number, producto?: string, recibido_por?: string, idempotency_key: string}} entrada
 * @param {object} [overrides] dependencias (tests)
 * @returns {Promise<object>} ver `respuesta`
 */
export async function registrarBonificacion(entrada, overrides = {}) {
  const d = { ...DEPS_REALES, ...overrides };
  const { qr_token, recibido_por, idempotency_key } = entrada;

  // Sin `producto` (clientes viejos) es chorizo.
  const producto = productoBonificacion(entrada.producto);
  if (!producto) throw createError(400, "El producto no es válido.");
  const errorCantidad = mensajeCantidad(producto, entrada.cantidad);
  if (errorCantidad) throw createError(400, errorCantidad);
  // Ya validada: se normaliza a 3 decimales para que 2.3450000001 no difiera de lo guardado.
  const cantidad = Number(entrada.cantidad.toFixed(3));
  if (!String(idempotency_key || "").trim()) throw createError(400, "Falta la clave de idempotencia.");

  // 1. La sede sale del QR. No hay sede tipeada.
  const verificacion = await d.verificarQr(null, qr_token);
  if (verificacion.estado !== "ok") {
    const e = createError(409, mensajeVerificacionQr(verificacion), "QR_NO_VALIDO");
    e.verificacion = verificacion;
    throw e;
  }
  const sede = await d.leerSede(verificacion.sede.id);
  if (!sede) throw createError(409, "La sede del QR ya no existe.", "QR_NO_VALIDO");

  // 2. Bodega y C.O. configurados, o no se registra nada.
  const bloqueos = bloqueosBonificacion({ sede, cantidad, producto });
  if (bloqueos.length) throw createError(409, bloqueos.join(" "), "SEDE_SIN_CONFIGURAR");

  // 3. Reservar (idempotente por clave).
  // El costo se fija al reservar y se guarda. Si ya hay una fila con esta clave (reintento) se
  // conserva el suyo: un reintento no depende de que Connekta esté arriba ni cambia el costo.
  const previa = producto.costo === "fijo" ? null : await d.leerPorClave(idempotency_key);
  // Sede con otra pendiente: se rechaza ANTES de consultar el costo. Es una revisión temprana; el
  // índice parcial de la base sigue siendo la autoridad al insertar (carrera entre peticiones).
  if (!previa && producto.costo !== "fijo" && (await d.hayPendiente(sede.id, producto.item))) {
    throw BonificacionModel.errorBonificacionPendiente();
  }
  const costo = previa ? Number(previa.costo_unitario) : await resolverCosto(d, producto, sede);
  const activo = d.siesaActivo();
  const { fila: reservada, creada } = await d.insertar({
    idempotency_key,
    sede_id: sede.id,
    bodega_siesa: sede.bodega_siesa,
    codigo_co: sede.codigo_co,
    item: producto.item,
    cantidad,
    costo_unitario: costo,
    fecha_documento: hoyBogota(d.ahora()),
    recibido_por: recibido_por ?? null,
    estado: activo ? E.ENVIANDO : E.APAGADO,
    ...(activo ? {} : { error: "El envío a SIESA está apagado (CARNES_SIESA_ACTIVO): quedó registrada y NO se mandó." }),
  });

  let fila = reservada;
  if (!creada) {
    // Misma clave con otros datos: no es un reintento, es un error del cliente.
    if (
      String(fila.sede_id) !== String(sede.id) ||
      Number(fila.cantidad) !== cantidad ||
      String(fila.item) !== producto.item
    ) {
      throw createError(
        409,
        "Esa clave de envío ya se usó con otra sede, producto o cantidad. Volvé a confirmar para generar un envío nuevo.",
        "CLAVE_REUTILIZADA",
      );
    }
    // Solo lo que nunca salió a SIESA se puede volver a mandar; el resto devuelve lo que ya pasó.
    if (!ESTADOS_REINTENTABLES.includes(fila.estado)) return respuesta(fila, sede, { repetido: true });
    if (!activo) return respuesta(fila, sede, { repetido: true, mensaje: fila.error });
    const reclamada = await d.reclamar(fila.id, ESTADOS_REINTENTABLES);
    // Otra petición con la misma clave ganó: que ella resuelva. Se relee la fila para no
    // devolver el estado viejo (error/apagado) de algo que ya está en curso.
    if (!reclamada) {
      const actual = (await d.leerPorClave(idempotency_key)) ?? { ...fila, estado: E.ENVIANDO };
      return respuesta(actual, sede, { repetido: true });
    }
    fila = reclamada;
  }

  const referencia = referenciaBonificacion(fila.id);

  // 4. SIESA apagado: registrada, no enviada. Se dice claro.
  if (fila.estado === E.APAGADO) {
    fila = await d.finalizar(fila.id, { referencia });
    return respuesta(fila, sede, {
      mensaje: "El envío a SIESA está apagado: la bonificación quedó registrada pero NO se mandó a SIESA.",
    });
  }

  // 5. Credenciales: si faltan, es un error seguro (no salió nada).
  if (!d.siesaConfigurado()) {
    fila = await d.finalizar(fila.id, {
      estado: E.ERROR,
      referencia,
      error: "SIESA no está configurado en el servidor (faltan credenciales del conector). Avisale al administrador.",
    });
    await despacharAviso(d, fila, sede);
    return respuesta(fila, sede);
  }

  // 6. Mandar AL INSTANTE.
  const documento = documentoTransformaciones();
  const payload = construirPayloadBonificacion({
    producto,
    fecha: String(fila.fecha_documento).slice(0, 10),
    codigoCo: fila.codigo_co,
    bodega: fila.bodega_siesa,
    cantidad: Number(fila.cantidad),
    costoUnitario: Number(fila.costo_unitario),
    item: producto.item,
    motivo: MOTIVO_BONIFICACION,
    um: producto.um,
    documento,
    referencia,
  });

  let r;
  try {
    r = await d.enviar(payload, { timeoutMs: TIMEOUT_BONIFICACION_MS, documento });
  } catch (e) {
    // Una excepción inesperada después de armar el pedido: no se sabe si salió.
    r = { ok: false, incierto: true, status: null, respuesta: null, error: `Falla inesperada al enviar: ${e.message}` };
  }

  const estado = r.ok ? E.OK : r.incierto ? E.SIN_CONFIRMAR : E.ERROR;
  const cambios = {
    estado,
    referencia,
    error: r.ok ? null : r.error,
    respuesta: r.respuesta ?? null,
    enviado_at: d.ahora().toISOString(),
  };
  try {
    fila = await d.finalizar(fila.id, cambios);
  } catch (e) {
    // El envío ya salió (o no se sabe): si no se pudo guardar el resultado la fila queda
    // `enviando` y el admin la resuelve. Al celular se le dice la verdad: sin confirmar.
    d.log?.error?.(`[bonificacion] #${fila.id} salió a SIESA (${estado}) pero no se guardó el resultado: ${e.message}`);
    const sinGuardar = {
      ...fila,
      estado: E.SIN_CONFIRMAR,
      referencia,
      error: `El envío salió a SIESA (${estado}) pero no se pudo guardar el resultado: puede existir un CEI real sin registro confirmado.`,
    };
    await despacharAviso(d, sinGuardar, sede);
    return respuesta({ ...sinGuardar, error: "No se pudo guardar el resultado del envío." }, sede);
  }

  if (estado !== E.OK) await despacharAviso(d, fila, sede);
  return respuesta(fila, sede);
}

