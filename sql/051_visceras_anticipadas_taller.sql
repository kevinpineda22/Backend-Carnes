-- =============================================================================
-- Migration 051: vísceras anticipadas asociadas a la recepción del taller
-- =============================================================================
--
-- Regla de la operación (dic-2026): cuando a una sede de res llegan primero las vísceras, el recibidor
-- abre una recepción "solo vísceras" (sql/049) con los novillos (para las vísceras calculadas) y las que
-- se digitan; al cerrarla se ingresan a SIESA. Cuando después llega el taller (los cortes) a esa sede, el
-- recibidor asocia esas vísceras a la recepción del taller: el taller ya no ingresa vísceras y la
-- preliquidación usa las de la recepción anticipada para la utilidad de esa sede.
--
-- Qué hace:
--   * carnes_recepciones.taller_recepcion_id BIGINT NULL  NUEVA: en la recepción de solo vísceras, la
--     recepción del taller a la que pertenecen (ON DELETE SET NULL: si el borrador del taller se
--     descarta, las vísceras vuelven a quedar pendientes).
--   * CHECK: solo una recepción de solo vísceras lleva taller_recepcion_id.
--   * CHECK: una recepción de solo vísceras va al taller O a la preliquidación (asociación del admin,
--     sql/050), nunca a los dos (las vísceras se contarían dos veces).
--   * Índice parcial por taller_recepcion_id.
--
-- Precondición: sql/049 y sql/050 aplicadas.
-- Orden de despliegue: ... -> 050 -> 051 -> backend con taller_recepcion_id.
-- Reversión: sql/051_rollback.sql.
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

ALTER TABLE carnes_recepciones
  ADD COLUMN IF NOT EXISTS taller_recepcion_id BIGINT NULL REFERENCES carnes_recepciones(id) ON DELETE SET NULL;

COMMENT ON COLUMN carnes_recepciones.taller_recepcion_id IS
  'En una recepción de solo vísceras: la recepción del taller (cortes) a la que pertenecen esas vísceras.';

DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_carnes_recepciones_taller_solo_visceras') THEN
    ALTER TABLE carnes_recepciones
      ADD CONSTRAINT ck_carnes_recepciones_taller_solo_visceras
      CHECK (taller_recepcion_id IS NULL OR solo_visceras);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_carnes_recepciones_taller_xor_preliq') THEN
    ALTER TABLE carnes_recepciones
      ADD CONSTRAINT ck_carnes_recepciones_taller_xor_preliq
      CHECK (NOT (taller_recepcion_id IS NOT NULL AND preliquidacion_id IS NOT NULL AND solo_visceras));
  END IF;
END;
$do$;

CREATE INDEX IF NOT EXISTS carnes_recepciones_taller_recepcion_idx
  ON carnes_recepciones (taller_recepcion_id)
  WHERE taller_recepcion_id IS NOT NULL;

COMMIT;
