-- =============================================================================
-- ROLLBACK de sql/050_preliq_novillos_solo_visceras.sql
-- =============================================================================
--
-- Restaura el CHECK de sql/038. Falla si hay recepciones de solo vísceras con preliquidacion_id:
-- desasociarlas antes (DELETE /api/preliquidaciones/:id/visceras-anticipadas/:recepcionId).
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE carnes_recepciones DROP CONSTRAINT IF EXISTS ck_carnes_recepciones_preliq_novillos;
ALTER TABLE carnes_recepciones
  ADD CONSTRAINT ck_carnes_recepciones_preliq_novillos
  CHECK (preliquidacion_id IS NULL OR (novillos > 0 AND novillos = trunc(novillos)));

COMMIT;
