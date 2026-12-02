-- =============================================================================
-- ROLLBACK de sql/051_visceras_anticipadas_taller.sql
-- =============================================================================
--
-- Antes de correrlo: desplegar un backend que no lea taller_recepcion_id. Las asociaciones a talleres se
-- pierden (las vísceras ya están en SIESA; la preliquidación dejaría de sumarlas a la sede).
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS carnes_recepciones_taller_recepcion_idx;
ALTER TABLE carnes_recepciones DROP CONSTRAINT IF EXISTS ck_carnes_recepciones_taller_xor_preliq;
ALTER TABLE carnes_recepciones DROP CONSTRAINT IF EXISTS ck_carnes_recepciones_taller_solo_visceras;
ALTER TABLE carnes_recepciones DROP COLUMN IF EXISTS taller_recepcion_id;

COMMIT;
