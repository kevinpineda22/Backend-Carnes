import { Router } from "express";
import * as BonificacionesController from "../controllers/bonificaciones.controller.js";
import { validators } from "../middleware/validators.js";
import { requireAdminCarnes } from "../middleware/authCarnes.js";

const router = Router();

// Recibidor: basta con sesión (`autenticar` ya corrió en routes/index.js).
// "/verificar-qr" no choca con "/:id/resolver" (dos segmentos distintos).
router.post("/verificar-qr", validators.verificarQrBonificacion, BonificacionesController.verificarQr);
router.post("/", validators.crearBonificacion, BonificacionesController.crear);

// Admin: listado reciente y resolución de lo que quedó sin confirmar.
router.get("/", requireAdminCarnes, validators.listarBonificaciones, BonificacionesController.listar);
router.post(
  "/:id/resolver",
  requireAdminCarnes,
  validators.idParam,
  validators.resolverBonificacion,
  BonificacionesController.resolver,
);

export default router;
