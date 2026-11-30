-- =============================================================================
-- ROLLBACK de sql/047_bonificacion_chorizos.sql
-- =============================================================================
--
-- NO es una migración del despliegue normal. Elimina la tabla de bonificaciones
-- de chorizos Y SU HISTORIAL (qué se mandó a SIESA y con qué clave). Antes de
-- correrlo, confirmá que no hay filas `ok` / `sin_confirmar` sin conciliar.
--
-- Idempotente (IF EXISTS) y todo o nada. lock_timeout de 5s.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS carnes_bonificaciones;

COMMIT;
