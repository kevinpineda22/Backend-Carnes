-- =============================================================================
-- ROLLBACK de sql/049_recepcion_solo_visceras.sql
-- =============================================================================
--
-- Antes de correrlo: desplegar un backend que no lea `solo_visceras` y desvincular (preliquidacion_id
-- NULL) las recepciones de solo vísceras asociadas a preliquidaciones abiertas. Sus CEI de vísceras ya
-- enviados a SIESA no se tocan.
--
-- Idempotente (IF EXISTS) y todo o nada. lock_timeout de 5s.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS carnes_recepciones_solo_visceras_pendientes_idx;
ALTER TABLE carnes_recepciones DROP COLUMN IF EXISTS solo_visceras;

COMMIT;
