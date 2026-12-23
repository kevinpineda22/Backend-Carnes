import { createError } from "../middleware/errorHandler.js";
import * as RecepcionModel from "../models/Recepcion.model.js";
import { notificarRecepcionFinalizada, notificarConfirmacionRecibidor } from "../services/notificaciones.service.js";
import * as SiesaEnvio from "../models/SiesaEnvio.model.js";
import * as DesposteModel from "../models/Desposte.model.js";
import { alFinalizar as preliquidacionAlFinalizar } from "../services/preliquidacionInmediato.js";
import { viscerasAlCerrar, viscerasTrasVinculo } from "../services/viscerasCierre.js";
import { conQuienHace, quienHace } from "../middleware/auth.js";
import { hoyBogota } from "../shared/proveedorValores.js";
import { siesaParaRecibidor } from "../shared/siesaEntrada.js";
import { normalizarCorreo, ventanaHistorial } from "../shared/historialRecibidor.js";

/**
 * POST /api/recepciones/abrir
 * Body: { especie, sede_id, qr_token, recibido_por, fecha_ingreso?, novillos? }
 *
 * Verifica el QR, y devuelve el borrador con la plantilla ya cargada. Si ya
 * había uno abierto para esa sede, especie y fecha, devuelve ESE (`reanudada`).
 */
export async function abrir(req, res, next) {
  try {
    const { recepcion, reanudada, rechazada, motivoRechazo } =
      await RecepcionModel.abrir(conQuienHace(req, req.body, "recibido_por"));
    res.status(reanudada ? 200 : 201).json({
      ok: true,
      data: recepcion,
      reanudada,
      // El front lo necesita para mostrarle al recibidor QUÉ le reclamaron
      // antes de que empiece a corregir.
      ...(rechazada ? { rechazada, motivoRechazo } : {}),
    });
  } catch (error) {
    // La verificación de sede fallida viaja con su detalle: el front lo necesita
    // para decir CUÁL era la sede del QR, no solo que no coincidió.
    if (error.verificacion) {
      return res.status(409).json({
        ok: false,
        error: error.message,
        verificacion: error.verificacion,
      });
    }
    next(error);
  }
}

/** GET /api/recepciones — listado para el panel del admin. */
export async function listar(req, res, next) {
  try {
    const data = await RecepcionModel.listar(req.query);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/recepciones/mias?recibido_por=&desde=&hasta=&limite=&offset=
 *
 * "Mi historial": lo que recibió la cuenta de la sesión. Con `CARNES_AUTH`
 * activo el correo sale del token y el de la query se ignora (`quienHace`).
 * Sin firma ni cédula.
 */
export async function listarMias(req, res, next) {
  try {
    const { recibido_por, desde, hasta, limite, offset } = req.datosValidados;
    const correo = normalizarCorreo(quienHace(req, recibido_por, "recibido_por"));
    const ventana = ventanaHistorial({ desde, hasta }, hoyBogota());
    const { recepciones, hay_mas } = await RecepcionModel.listarMias({ correo, ...ventana, limite, offset });
    res.json({ ok: true, data: recepciones, limite, offset, hay_mas, ...ventana });
  } catch (error) {
    next(error);
  }
}

/** GET /api/recepciones/:id — cabecera + renglones. */
export async function obtener(req, res, next) {
  try {
    const data = await RecepcionModel.obtener(req.params.id);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/recepciones/:id/admin — cabecera + renglones + quién recibió y su firma.
 * Es la única lectura que devuelve `firma_data` y la cédula del recibidor.
 */
export async function obtenerAdmin(req, res, next) {
  try {
    const data = await RecepcionModel.obtenerDetalleAdmin(req.params.id);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * PATCH /api/recepciones/:id
 * Guarda el borrador. Body: { novillos?, observaciones?, items: [{ id, cantidad }] }
 */
export async function guardar(req, res, next) {
  try {
    const data = await RecepcionModel.guardarBorrador(req.params.id, req.body);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/** POST /api/recepciones/:id/items — el "Otro / Agregar". */
export async function agregarAdicional(req, res, next) {
  try {
    const data = await RecepcionModel.agregarAdicional(req.params.id, req.body);
    res.status(201).json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/** DELETE /api/recepciones/:id/items/:itemId — solo adicionales. */
export async function eliminarItem(req, res, next) {
  try {
    const data = await RecepcionModel.eliminarItem(req.params.id, req.params.itemId);
    res.json({ ok: true, ...data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/recepciones/:id/items/admin
 * El admin agrega un corte fuera de plantilla sobre una recepción ya cerrada.
 * Body: { codigo_item, descripcion, cantidad, costo_base, agregado_por? }
 */
export async function agregarRenglonAdmin(req, res, next) {
  try {
    const data = await RecepcionModel.agregarRenglonAdmin(
      req.params.id,
      conQuienHace(req, req.body, "agregado_por"),
    );
    res.status(201).json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * DELETE /api/recepciones/:id/items/:itemId/admin
 * Borra un renglón fuera de plantilla (`tipo === "adicional"`), agregado por
 * el admin o cargado por el recibidor. Los de plantilla se ponen en 0.
 */
export async function eliminarRenglonAdmin(req, res, next) {
  try {
    const data = await RecepcionModel.eliminarRenglonAdmin(
      req.params.id,
      req.params.itemId,
      req.usuario?.correo ?? null,
    );
    res.json({ ok: true, ...data });
  } catch (error) {
    next(error);
  }
}

/**
 * PATCH /api/recepciones/:id/items/:itemId
 * El admin corrige un renglón de una recepción cerrada. Deja rastro.
 */
export async function editarItem(req, res, next) {
  try {
    const { editado_por, ...cambios } = conQuienHace(req, req.body, "editado_por");
    const data = await RecepcionModel.editarItem(
      req.params.id,
      req.params.itemId,
      cambios,
      editado_por,
    );
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * PATCH /api/recepciones/:id/novillos
 * El admin corrige los novillos (o canales, en cerdo) de una recepción cerrada.
 * Recalcula las vísceras que se cuentan por novillo.
 */
export async function editarNovillos(req, res, next) {
  try {
    const data = await RecepcionModel.editarNovillos(
      req.params.id,
      conQuienHace(req, req.body, "editado_por"),
    );
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * PATCH /api/recepciones/:id/items/:itemId/homologar
 * Body: { codigo_item, costo_base, codigo_tabla?, descripcion? }
 *
 * Sin esto, un renglón agregado por el recibidor bloquea el costeo de toda la
 * liquidación — a propósito: sin código de SIESA no puede subir al ERP.
 */
export async function homologarAdicional(req, res, next) {
  try {
    const data = await RecepcionModel.homologarAdicional(
      req.params.id,
      req.params.itemId,
      conQuienHace(req, req.body, "editado_por"),
    );
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/recepciones/:id/finalizar
 * Body: { recibido_por?, recibidor: { id } | { otro: true, nombre, cedula }, firma_data }
 * Borrador → Aprobado (lista para liquidar), y le avisa al admin por correo.
 *
 * El correo se ESPERA antes de responder, aunque sea un efecto secundario. En
 * Vercel la función se congela apenas se manda la respuesta, así que un
 * `sendEmail` sin `await` se corta a la mitad y el aviso no sale nunca — sin
 * error, sin log, sin nada. `sendEmail` no lanza y tarda menos de un segundo.
 *
 * El resultado viaja en `notificacion` para que el front pueda decir "guardado,
 * pero el aviso al admin no salió" en vez de dar todo por bueno.
 */
export async function finalizar(req, res, next) {
  // El camino inmediato de la preliquidación mide su presupuesto de tiempo desde aquí.
  const inicioPeticion = Date.now();
  try {
    const data = await RecepcionModel.finalizar(
      req.params.id,
      conQuienHace(req, req.body || {}, "recibido_por"),
    );

    // Los efectos del cierre —el correo al admin, la omisión de la entrada inicial de SIESA y
    // la guía anticipada— van en paralelo y ninguno lanza. La recepción YA está
    // cerrada; lo que falle acá se reporta en la respuesta, no como error.
    //
    // La guía NO viaja en la respuesta: esta la lee el recibidor, y la
    // diferencia contra el frigorífico es del admin, que la recibe por correo.
    //
    // Las vísceras de res (CEI) salen en paralelo con el cierre si
    // CARNES_SIESA_VISCERAS_AL_CIERRE está prendida; apagada devuelve "apagado"
    // sin tocar la base.
    //
    // Excepción: las de res que la preliquidación va a llevar NO salen aquí (su CEI sigue a la
    // entrada oficial de la sede). `viscerasAlCerrar` lo decide con la misma regla del vínculo,
    // DENTRO de este mismo Promise.all: lo que no se vincularía (cerdo, módulo apagado, sin
    // preliquidación abierta que la reciba) sale en paralelo con la inicial, como siempre, y solo
    // lo que sí se vincularía queda diferido y se comprueba más abajo, tras `preliquidacionAlFinalizar`
    // (ver `services/viscerasCierre.js`).
    //
    // La confirmación a quien recibió (`recibido_por`) es un correo aparte del
    // aviso al admin. Solo se llega acá en la transición real Borrador → Aprobado:
    // un reintento sobre una recepción ya cerrada lo corta `finalizar` con 409.
    const [notificacion, confirmacion, siesa, visceras] = await Promise.all([
      notificarRecepcionFinalizada(data, data.items),
      notificarConfirmacionRecibidor(data, data.items),
      SiesaEnvio.omitirInicialDeTalleres(data.id),
      viscerasAlCerrar(data, { inicioPeticion }),
      DesposteModel.vincularAnticipada(data.id),
    ]);

    // Preliquidación de talleres (flag apagado => `null` y la respuesta no cambia). Vincula y deja
    // registrado el envío con waitUntil ANTES de responder; nunca lanza ni espera al envío.
    const preliquidacion = await preliquidacionAlFinalizar(data, {
      inicioPeticion,
      inicialEstado: siesa?.estado,
    });
    const siesaVisceras = visceras.diferidas
      ? await viscerasTrasVinculo(data, { inicioPeticion })
      : visceras.resultado;

    res.json({
      ok: true,
      data,
      ...(preliquidacion ? { preliquidacion } : {}),
      notificacion,
      confirmacion,
      siesa: siesaParaRecibidor(siesa, data.id),
      siesa_visceras: {
        estado: siesaVisceras.estado,
        referencia: siesaVisceras.referencia ?? null,
        error: siesaVisceras.error ?? null,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * DELETE /api/recepciones/:id
 * Tira un borrador que se abrió por error. Solo en Borrador.
 */
export async function descartar(req, res, next) {
  try {
    const data = await RecepcionModel.descartar(req.params.id);
    res.json({ ok: true, ...data });
  } catch (error) {
    next(error);
  }
}

/** POST /api/recepciones/:id/reabrir — Rechazado → Borrador. */
export async function reabrir(req, res, next) {
  try {
    const data = await RecepcionModel.reabrir(req.params.id);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * DELETE /api/recepciones/:id/admin
 * Borra de verdad una recepción cerrada que el admin identificó como prueba
 * o carga de más. Ver `puedeEliminarRecepcion` en `shared/eliminacionAdmin.js`.
 */
export async function eliminarAdmin(req, res, next) {
  try {
    const data = await RecepcionModel.eliminarRecepcionAdmin(req.params.id);
    res.json({ ok: true, ...data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/recepciones/:id/siesa-referencias
 * Los envíos a SIESA de esta recepción —directos y los de la CEA consolidada
 * que la incluye— para que el admin sepa qué anular allá antes de borrar acá.
 */
export async function siesaReferencias(req, res, next) {
  try {
    const data = await SiesaEnvio.enviosDeRecepcion(req.params.id);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/** GET /api/recepciones/:id/visceras-anticipadas — `{ pendientes, asociadas }` del taller (res). */
export async function viscerasAnticipadas(req, res, next) {
  try {
    res.json({ ok: true, data: await RecepcionModel.viscerasAnticipadasDeTaller(req.params.id) });
  } catch (error) {
    next(error);
  }
}

/** POST /api/recepciones/:id/visceras-anticipadas — Body `{ recepcion_id }`: la de solo vísceras a asociar. */
export async function asociarViscerasAnticipadas(req, res, next) {
  try {
    res.json({ ok: true, data: await RecepcionModel.asociarViscerasAnticipadas(req.params.id, req.body.recepcion_id) });
  } catch (error) {
    next(error);
  }
}

/** DELETE /api/recepciones/:id/visceras-anticipadas/:soloId */
export async function quitarViscerasAnticipadas(req, res, next) {
  try {
    const soloId = Number(req.params.soloId);
    if (!Number.isInteger(soloId) || soloId <= 0) throw createError(400, "Recepción inválida.");
    res.json({ ok: true, data: await RecepcionModel.quitarViscerasAnticipadas(req.params.id, soloId) });
  } catch (error) {
    next(error);
  }
}

/** GET /api/recepciones/:id/visceras-anticipadas/admin — como la anterior, de cualquier fecha, más `libre` y `siesa_taller`. */
export async function viscerasAnticipadasAdmin(req, res, next) {
  try {
    res.json({ ok: true, data: await RecepcionModel.viscerasAnticipadasDeTallerAdmin(req.params.id) });
  } catch (error) {
    next(error);
  }
}

/** POST /api/recepciones/:id/visceras-anticipadas/admin — Body `{ recepcion_id }`: taller cerrado y libre. */
export async function asociarViscerasAnticipadasAdmin(req, res, next) {
  try {
    res.json({ ok: true, data: await RecepcionModel.asociarViscerasATallerLibre(req.params.id, req.body.recepcion_id) });
  } catch (error) {
    next(error);
  }
}

/** DELETE /api/recepciones/:id/visceras-anticipadas/:soloId/admin */
export async function quitarViscerasAnticipadasAdmin(req, res, next) {
  try {
    const soloId = Number(req.params.soloId);
    if (!Number.isInteger(soloId) || soloId <= 0) throw createError(400, "Recepción inválida.");
    res.json({ ok: true, data: await RecepcionModel.quitarViscerasATallerLibre(req.params.id, soloId) });
  } catch (error) {
    next(error);
  }
}
