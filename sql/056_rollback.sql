-- =============================================================================
-- ROLLBACK de sql/056_kits.sql
-- =============================================================================
--
-- NO es una migración del despliegue normal. Elimina la función de guardado, las
-- dos tablas de kits Y LAS COMPOSICIONES CARGADAS. Antes de correrlo, confirmá que
-- el flujo que las consume (ajuste de costos de siesa-pos-sync) no las está leyendo.
--
-- Idempotente (IF EXISTS) y todo o nada. lock_timeout de 5s.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP FUNCTION IF EXISTS carnes_kit_guardar(BIGINT, JSONB);
DROP TABLE IF EXISTS carnes_kit_componentes;
DROP FUNCTION IF EXISTS carnes_kit_componente_no_circular();
DROP TABLE IF EXISTS carnes_kits;

COMMIT;

-- Verificación: no debe devolver filas.
SELECT table_name FROM information_schema.tables
 WHERE table_name IN ('carnes_kits', 'carnes_kit_componentes');
