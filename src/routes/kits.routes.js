import { Router } from "express";
import * as KitsController from "../controllers/kits.controller.js";
import { validators } from "../middleware/validators.js";
import { requireAdminCarnes } from "../middleware/authCarnes.js";

const router = Router();

// Todo el módulo de kits es del admin de carnes.
router.use(requireAdminCarnes);

router.get("/", validators.listarKits, KitsController.listar);
router.post("/", validators.guardarKit, KitsController.crear);
// ANTES de "/:id": "items" no es un id.
router.get("/items/:codigo", validators.itemKitParams, KitsController.descripcionDeItem);
router.get("/:id", validators.idParam, KitsController.obtener);
router.put("/:id", validators.idParam, validators.guardarKit, KitsController.actualizar);
router.patch("/:id/activo", validators.idParam, validators.cambiarActivoKit, KitsController.cambiarActivo);

export default router;
