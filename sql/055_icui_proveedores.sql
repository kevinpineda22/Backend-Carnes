-- =============================================================================
-- Migration 055: ICUI (impuesto al consumo de ultraprocesados) por renglón (proveedores)
-- =============================================================================
--
-- Los grupos impositivos con bandera IPCU (carnes_grupos_impositivos.tiene_ipcu:
-- 1922, 1923 y 1925) llevan ICUI: 20 % del valor del renglón ANTES de IVA (no se
-- compone sobre el IVA). Caso de referencia, factura FE10033 (recepción 448):
-- subtotal 370.000 + IVA 70.300 + ICUI 74.000 = 514.300.
--
-- ─── Qué hace ────────────────────────────────────────────────────────────────
--
--   carnes_proveedor_recepcion_items
--     · icui_pct   tasa de ICUI del renglón (snapshot, igual que iva_pct). NULL = el
--                  grupo del ítem no tiene IPCU o no hay dato.
--
--   Los renglones nuevos la reciben al abrirse (backend: PROVEEDORES_TASA_ICUI, 20 por
--   defecto). Esta migración COMPLETA, con 20 %, solo los renglones de recepciones que
--   siguen en Borrador con grupo impositivo con IPCU. Las ya cerradas no cambian.
--
-- `valor_total` sigue siendo BRUTO y antes de impuestos, y lo que se manda a SIESA no
-- cambia: SIESA calcula los impuestos desde el ítem. El ICUI de acá es solo para
-- mostrar y validar el total de la factura.
--
-- ─── Orden de despliegue ─────────────────────────────────────────────────────
--
--   1. sql/055_icui_proveedores.sql   ← esta, ANTES del backend
--   2. Backend
--   3. Frontend
--
-- Aditiva e idempotente. Rollback: sql/055_rollback.sql.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE carnes_proveedor_recepcion_items
  ADD COLUMN IF NOT EXISTS icui_pct NUMERIC(5,2);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ck_carnes_prov_rec_items_icui_pct'
  ) THEN
    ALTER TABLE carnes_proveedor_recepcion_items
      ADD CONSTRAINT ck_carnes_prov_rec_items_icui_pct
      CHECK (icui_pct IS NULL OR (icui_pct >= 0 AND icui_pct < 100));
  END IF;
END $$;

-- Renglones de recepciones todavía en Borrador cuyo grupo tiene IPCU y no tienen tasa.
-- Decisión de negocio (dic-2026): el ICUI aplica desde ya; las recepciones Finalizada,
-- Enviada_SIESA o Anulada conservan el total con que se cerraron.
UPDATE carnes_proveedor_recepcion_items i
   SET icui_pct = 20
  FROM carnes_grupos_impositivos g, carnes_proveedor_recepciones r
 WHERE i.icui_pct IS NULL
   AND i.grupo_impositivo = g.codigo
   AND g.tiene_ipcu = true
   AND r.id = i.recepcion_id
   AND r.estado = 'Borrador';

COMMIT;
