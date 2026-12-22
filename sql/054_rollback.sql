-- =============================================================================
-- ROLLBACK de sql/054_bonificacion_jamonada.sql
-- =============================================================================
--
-- Vuelve `cantidad` a INTEGER con CHECK 1..500. FALLA (y no cambia nada) si hay
-- bonificaciones con decimales o menores que 1 (las de jamonada): decidí antes
-- qué hacer con ellas. Corré primero el rollback del backend si ya lo desplegaste.
--
-- Idempotente y todo o nada. lock_timeout de 5s.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM carnes_bonificaciones WHERE cantidad <> trunc(cantidad) OR cantidad < 1) THEN
    RAISE EXCEPTION 'Hay bonificaciones con cantidad decimal o menor que 1 (jamonada); no se puede volver a INTEGER.';
  END IF;
END;
$do$;

ALTER TABLE carnes_bonificaciones DROP CONSTRAINT IF EXISTS ck_carnes_bonificaciones_cantidad;
ALTER TABLE carnes_bonificaciones DROP CONSTRAINT IF EXISTS carnes_bonificaciones_cantidad_check;

ALTER TABLE carnes_bonificaciones
  ALTER COLUMN cantidad TYPE INTEGER USING cantidad::INTEGER;

ALTER TABLE carnes_bonificaciones
  ADD CONSTRAINT carnes_bonificaciones_cantidad_check CHECK (cantidad BETWEEN 1 AND 500);

COMMIT;
