import * as BonificacionModel from "../models/Bonificacion.model.js";
import * as SedeModel from "../models/Sede.model.js";
import { mensajeVerificacionQr } from "../shared/aperturaProveedor.js";
import { registrarBonificacion } from "../services/bonificacion.service.js";
import { conQuienHace, quienHace } from "../middleware/auth.js";

/**
 * POST /api/bonificaciones
 * Body: { qr_token, cantidad, idempotency_key, producto?: "chorizo" | "jamonada", recibido_por? }
 * Sin `producto` es chorizo. La jamonada lleva kilos con hasta 3 decimales y usa el costo promedio de SIESA.
 *
 * Registra y manda AL INSTANTE el CEI motivo 04. 201 al crear, 200 si era un
 * reintento de la misma clave. El `estado` del cuerpo dice qué pasó (ok, error,
 * sin_confirmar, apagado); un rechazo de SIESA NO es un error HTTP: el envío
 * quedó registrado y la pantalla tiene que mostrar el resultado.
 * 409 si el QR no sirve (con `verificacion`), la sede no tiene bodega/C.O. o la
 * clave se reutilizó con otros datos. 409/503 COSTO_NO_DISPONIBLE si no hay costo promedio en SIESA.
 */
export async function crear(req, res, next) {
  try {
    const datos = conQuienHace(req, req.body, "recibido_por");
    const r = await registrarBonificacion(datos);
    res.status(r.repetido ? 200 : 201).json({ ok: true, data: r });
  } catch (error) {
    if (error.verificacion) {
      return res.status(409).json({
        ok: false,
        error: error.message,
        codigo: error.codigo,
        verificacion: error.verificacion,
      });
    }
    next(error);
  }
}

/**
 * POST /api/bonificaciones/verificar-qr  { qr_token }
 * Resuelve la sede del QR para mostrar "estás en X" ANTES de pedir la cantidad. No registra nada.
 * 200 con `sede` si es válido; 409 (con `verificacion`) si el QR no sirve.
 */
export async function verificarQr(req, res, next) {
  try {
    const verificacion = await SedeModel.verificarQr(null, req.body.qr_token);
    if (verificacion.estado !== "ok") {
      return res.status(409).json({
        ok: false,
        error: mensajeVerificacionQr(verificacion),
        codigo: "QR_NO_VALIDO",
        verificacion,
      });
    }
    const { id, nombre } = verificacion.sede;
    res.json({ ok: true, data: { sede: { id, nombre } } });
  } catch (error) {
    next(error);
  }
}

/** GET /api/bonificaciones?limite=&estado= (admin) */
export async function listar(req, res, next) {
  try {
    const { limite, estado } = req.datosValidados;
    const data = await BonificacionModel.listar({ limite, estado });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/** POST /api/bonificaciones/:id/resolver  { resultado: "ok" | "no_llego", por?, referencia? } (admin) */
export async function resolver(req, res, next) {
  try {
    const { id } = req.datosValidados;
    const { resultado, referencia } = req.body;
    const por = quienHace(req, req.body.por, "por");
    const data = await BonificacionModel.resolver(id, { resultado, por, referencia });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}
