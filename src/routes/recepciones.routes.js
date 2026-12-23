import { Router } from "express";
import * as RecepcionesController from "../controllers/recepciones.controller.js";
import * as DesposteController from "../controllers/desposte.controller.js";
import { validators } from "../middleware/validators.js";
import { subirPDF } from "../middleware/subirPDF.js";
import { requireAdminCarnes } from "../middleware/authCarnes.js";

const router = Router();

// Autorización (middleware/authCarnes.js): sin `requireAdminCarnes` = flujo del
// recibidor (basta con sesión); con él = panel del admin.
router.get("/", requireAdminCarnes, RecepcionesController.listar);

// "/abrir" va ANTES de "/:id": Express matchea por orden de declaración, y con
// esta línea abajo el POST entraría por otra ruta con id = "abrir".
router.post("/abrir", validators.abrirRecepcion, RecepcionesController.abrir);

// "Mi historial" del recibidor. ANTES de "/:id": si no, "mias" se leería como un id.
// Sin `requireAdminCarnes`: es del recibidor y filtra por su propio correo.
router.get("/mias", validators.listarMisRecepciones, RecepcionesController.listarMias);

router.get("/:id", RecepcionesController.obtener);
// Lo mismo más quién recibió y su firma (sql/027). Aparte de "/:id" a propósito:
// esa la lee también el recibidor desde el celular y no debe llevar la firma ni
// la cédula. Mismo patrón que `DELETE /:id/admin`.
router.get("/:id/admin", requireAdminCarnes, RecepcionesController.obtenerAdmin);

// Descartar un borrador abierto por error. Va como DELETE del recurso y no como
// una transición más porque no cambia de estado: deja de existir.
router.delete("/:id", RecepcionesController.descartar);
router.patch("/:id", validators.guardarBorrador, RecepcionesController.guardar);
// Vísceras que llegaron antes que el taller (recepción de solo vísceras): el recibidor las asocia al taller.
router.get("/:id/visceras-anticipadas", RecepcionesController.viscerasAnticipadas);
router.post(
  "/:id/visceras-anticipadas",
  validators.asociarViscerasAnticipadas,
  RecepcionesController.asociarViscerasAnticipadas,
);
router.delete("/:id/visceras-anticipadas/:soloId", RecepcionesController.quitarViscerasAnticipadas);
// El ADMIN asocia o quita vísceras anticipadas en un taller YA CERRADO y libre (sin vínculo con un lote).
// El recibidor solo puede hacerlo con el taller en Borrador (rutas de arriba).
router.get("/:id/visceras-anticipadas/admin", requireAdminCarnes, RecepcionesController.viscerasAnticipadasAdmin);
router.post(
  "/:id/visceras-anticipadas/admin",
  requireAdminCarnes,
  validators.asociarViscerasAnticipadas,
  RecepcionesController.asociarViscerasAnticipadasAdmin,
);
router.delete(
  "/:id/visceras-anticipadas/:soloId/admin",
  requireAdminCarnes,
  RecepcionesController.quitarViscerasAnticipadasAdmin,
);

// Renglones fuera de plantilla — el "Otro / Agregar".
router.post("/:id/items", validators.agregarAdicional, RecepcionesController.agregarAdicional);
router.delete("/:id/items/:itemId", RecepcionesController.eliminarItem);

// El ADMIN agrega un corte fuera de plantilla sobre una recepción ya cerrada
// (Recibido/Aprobado) — el corte que se le pasó al recibidor y nunca tuvo
// fila. A diferencia del "/items" de arriba, acá código de SIESA y costo base
// son obligatorios: nace homologado, no como un adicional pendiente.
router.post(
  "/:id/items/admin",
  requireAdminCarnes,
  validators.agregarRenglonAdmin,
  RecepcionesController.agregarRenglonAdmin,
);
// Borra un renglón fuera de plantilla (`tipo === "adicional"`), sea del admin
// o del recibidor (ver `eliminarRenglonAdmin`). Nunca uno de la plantilla.
router.delete(
  "/:id/items/:itemId/admin",
  requireAdminCarnes,
  RecepcionesController.eliminarRenglonAdmin,
);

// Corrección del ADMIN sobre cualquier renglón de una recepción cerrada:
// cantidad, costo, código, descripción. Distinto de `homologar` (solo para
// adicionales sin código) y del PATCH del borrador (que es del recibidor).
// Deja guardado quién, cuándo y cuánto había antes.
router.patch(
  "/:id/items/:itemId",
  requireAdminCarnes,
  validators.editarItem,
  RecepcionesController.editarItem,
);

// El ADMIN corrige los novillos (o canales, en cerdo) de una recepción
// cerrada. Recalcula las vísceras de res que se cuentan por novillo — ver
// `shared/visceras.js`. Mismo guard de estado que `editarItem`.
router.patch(
  "/:id/novillos",
  requireAdminCarnes,
  validators.editarNovillos,
  RecepcionesController.editarNovillos,
);

// Homologar: el ADMIN le pone código de SIESA y costo a un renglón que el
// recibidor agregó a mano. Ocurre DESPUÉS del cierre, por eso no vive con el
// resto de la edición del borrador.
router.patch(
  "/:id/items/:itemId/homologar",
  requireAdminCarnes,
  validators.homologarAdicional,
  RecepcionesController.homologarAdicional,
);

// ─── Informe de desposte ──────────────────────────────────────────────────
//
// El PDF que emite el frigorífico por sede y por lote. Cuelga de la recepción
// porque es uno a uno con ella: misma sede, misma entrega.
//
// Lo sube el ADMIN, nunca el recibidor, y el modelo lo rechaza mientras la
// recepción esté en Borrador. Si el recibidor pudiera verlo antes de digitar,
// transcribiría el informe en vez de contar la carne y el cruce compararía el
// PDF contra sí mismo.
router.get("/:id/desposte", requireAdminCarnes, DesposteController.obtener);
router.post("/:id/desposte", requireAdminCarnes, subirPDF, DesposteController.adjuntar);
router.get("/:id/desposte/archivo", requireAdminCarnes, DesposteController.archivo);
router.delete("/:id/desposte", requireAdminCarnes, DesposteController.eliminar);

// ─── Transiciones ─────────────────────────────────────────────────────────
//
// Cada una es su propio POST y no un `PATCH { estado }` genérico. Un endpoint
// con nombre dice qué pasó —y puede exigir lo que ese paso necesita—. Con un
// campo `estado` suelto, esas reglas quedarían en un `switch` que hay que
// acordarse de completar cada vez que se agrega un estado.
//
// No hay `aprobar` ni `rechazar`: `finalizar` deja la recepción lista para
// liquidar. `reabrir` queda para las rechazadas de antes.
router.post("/:id/finalizar", validators.finalizar, RecepcionesController.finalizar);
router.post("/:id/reabrir", requireAdminCarnes, RecepcionesController.reabrir);

// ─── Borrado del ADMIN ────────────────────────────────────────────────────
//
// Distinto de `descartar` (arriba, DELETE "/:id"): esto es para una recepción
// YA CERRADA que fue una prueba o una carga de más, no para un borrador
// abierto por error. Ver `puedeEliminarRecepcion` en shared/eliminacionAdmin.js
// para la regla completa — en resumen: nada que ya haya movido plata (Costeado,
// Enviado_SIESA), nada vinculado a una liquidación, y nada con una entrada
// oficial (o un envío sin resolver) en SIESA.
router.get("/:id/siesa-referencias", requireAdminCarnes, RecepcionesController.siesaReferencias);
router.delete("/:id/admin", requireAdminCarnes, RecepcionesController.eliminarAdmin);

export default router;
