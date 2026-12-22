-- =============================================================================
-- ROLLBACK de sql/055_icui_proveedores.sql
-- =============================================================================
--
-- Quita la tasa de ICUI de los renglones. Corré primero el rollback del backend: el
-- código nuevo lee `icui_pct`. Idempotente y todo o nada.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE carnes_proveedor_recepcion_items DROP CONSTRAINT IF EXISTS ck_carnes_prov_rec_items_icui_pct;
ALTER TABLE carnes_proveedor_recepcion_items DROP COLUMN IF EXISTS icui_pct;

COMMIT;
