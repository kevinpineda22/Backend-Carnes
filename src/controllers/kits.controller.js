import * as KitModel from "../models/Kit.model.js";
import { conQuienHace } from "../middleware/auth.js";

/**
 * GET /api/kits?activo=1|0
 * Los kits con sus componentes (por orden). Sin `activo` salen todos.
 */
export async function listar(req, res, next) {
  try {
    const { activo } = req.datosValidados;
    const filtro = activo === undefined ? undefined : activo === "1" || activo === "true";
    res.json({ ok: true, data: await KitModel.listar({ activo: filtro }) });
  } catch (error) {
    next(error);
  }
}

/** GET /api/kits/:id — un kit con sus componentes. 404 si no existe. */
export async function obtener(req, res, next) {
  try {
    res.json({ ok: true, data: await KitModel.obtener(req.datosValidados.id) });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/kits
 * Body: { por(correo), codigo_item, descripcion, activo?, costo_inicial?(COP; null = sin costo inicial),
 *         componentes: [{ codigo_item, descripcion?, unidad_medida('KL'|'UND'), cantidad_base, cantidad_requerida }] }
 * Las cantidades se guardan tal cual (coma o punto), sin cálculos. 201 con el kit; 409 si ya hay un kit activo con ese ítem.
 */
export async function crear(req, res, next) {
  try {
    const cuerpo = conQuienHace(req, req.body, "por");
    res.status(201).json({ ok: true, data: await KitModel.guardar(null, cuerpo) });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/kits/:id
 * Mismo cuerpo que el alta. Reemplaza la composición completa en una sola transacción. Si el cuerpo no trae
 * `costo_inicial` no se toca; con null o vacío se borra.
 */
export async function actualizar(req, res, next) {
  try {
    const cuerpo = conQuienHace(req, req.body, "por");
    res.json({ ok: true, data: await KitModel.guardar(req.datosValidados.id, cuerpo) });
  } catch (error) {
    next(error);
  }
}

/**
 * PATCH /api/kits/:id/activo
 * Body: { por(correo), activo }. Desactivar detiene las salidas automáticas del kit; no se borra nada.
 */
export async function cambiarActivo(req, res, next) {
  try {
    const { activo, por } = conQuienHace(req, req.body, "por");
    res.json({ ok: true, data: await KitModel.cambiarActivo(req.datosValidados.id, { activo, por }) });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/kits/items/:codigo
 * Descripción del ítem según el catálogo de SIESA sincronizado, para autocompletar. `data` es null
 * si no está (se escribe a mano). No llama a Connekta.
 */
export async function descripcionDeItem(req, res, next) {
  try {
    res.json({ ok: true, data: await KitModel.descripcionDeItem(req.datosValidados.codigo) });
  } catch (error) {
    next(error);
  }
}
