-- =============================================================================
-- Migration 050: una recepción de solo vísceras puede asociarse a una preliquidación sin novillos
-- =============================================================================
--
-- sql/038 creó ck_carnes_recepciones_preliq_novillos: una recepción con preliquidacion_id debe tener
-- novillos enteros > 0 (los animales que consume su sede). Una recepción de solo vísceras (sql/049) no
-- tiene novillos ni sede: se asocia a la preliquidación de res solo para sumar sus vísceras a la utilidad
-- total. Con el CHECK anterior ese UPDATE falla (23514).
--
-- Qué hace: reemplaza el CHECK por la misma regla, exceptuando solo_visceras.
--
-- Precondición: sql/049 aplicada (columna solo_visceras).
-- Reversión: sql/050_rollback.sql (falla si hay recepciones de solo vísceras asociadas: desasociarlas antes).
--
-- Idempotente y todo o nada. lock_timeout de 5s.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_name = 'carnes_recepciones' AND column_name = 'solo_visceras'
  ) THEN
    RAISE EXCEPTION 'Falta sql/049_recepcion_solo_visceras.sql (columna solo_visceras).';
  END IF;
END;
$do$;

ALTER TABLE carnes_recepciones DROP CONSTRAINT IF EXISTS ck_carnes_recepciones_preliq_novillos;
ALTER TABLE carnes_recepciones
  ADD CONSTRAINT ck_carnes_recepciones_preliq_novillos
  CHECK (preliquidacion_id IS NULL OR solo_visceras OR (novillos > 0 AND novillos = trunc(novillos)));

COMMIT;
