-- =============================================================================
-- ROLLBACK de sql/052_proveedor_configuracion.sql
-- =============================================================================
--
-- Antes de correrlo: desplegar un backend que no lea estas columnas. Si ya hay
-- proveedores con tipo DSE, sus recepciones y envíos existentes quedan como están
-- (el envío guarda su propio `tipo_docto`), pero el backend anterior mandaría
-- cualquier reintento como CEA: resolver o anular esas recepciones antes.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE carnes_proveedor_recepciones DROP CONSTRAINT IF EXISTS ck_carnes_prov_rec_tipo_docto;
ALTER TABLE carnes_proveedor_recepciones
  DROP COLUMN IF EXISTS plantilla_libre,
  DROP COLUMN IF EXISTS permite_devoluciones,
  DROP COLUMN IF EXISTS permite_descuentos,
  DROP COLUMN IF EXISTS tipo_docto;

ALTER TABLE carnes_proveedores DROP CONSTRAINT IF EXISTS ck_carnes_proveedores_tipo_docto;
ALTER TABLE carnes_proveedores
  DROP COLUMN IF EXISTS plantilla_libre,
  DROP COLUMN IF EXISTS permite_devoluciones,
  DROP COLUMN IF EXISTS permite_descuentos,
  DROP COLUMN IF EXISTS tipo_docto;

COMMIT;
