import { z } from "zod";
import { createError } from "./errorHandler.js";
import { ESTADOS as ESTADOS_PROVEEDOR } from "../shared/estadosProveedor.js";
import { normalizarFactura, normalizarUnidad, unidadValida } from "../shared/proveedorValores.js";
import { LARGO_MIN_BUSQUEDA, LIMITE_BUSQUEDA, normalizarBusqueda } from "../shared/catalogoCortes.js";
import { FILTROS_APROBACION, LIMITE_LISTA_DEFECTO, LIMITE_LISTA_MAX } from "../shared/adminProveedor.js";
import {
  LIMITE_HISTORIAL_DEFECTO,
  LIMITE_HISTORIAL_MAX,
  OFFSET_HISTORIAL_MAX,
} from "../shared/historialRecibidor.js";
import {
  MENSAJE_EQUIVALENCIA_LARGA,
  MENSAJE_EQUIVALENCIA_VACIA,
  TOPE_COLUMNAS_CARGA,
  TOPE_FILAS_CARGA,
} from "../shared/plantillaProveedor.js";
import { LIMITES as LIMITES_PLANTILLA, normalizarEquivalencia } from "../shared/equivalenciasProveedor.js";
import { TIPOS_DOCTO_PROVEEDOR } from "../shared/configProveedor.js";
import { CLAVES_PRODUCTO_BONIFICACION, PRODUCTO_DEFECTO } from "../config/bonificacion.js";
import { mensajeCantidad } from "../shared/bonificacion.js";
import {
  LARGO_CODIGO_ITEM,
  LARGO_DESCRIPCION,
  MAX_COMPONENTES,
  UNIDADES_KIT,
  normalizarCodigoItem as normalizarCodigoKit,
  validarCantidadBase,
  validarCantidadRequerida,
  validarCostoInicial,
} from "../shared/kits.js";

/* =============================================
   Validación de entrada con zod.

   Todo lo que llega del cliente pasa por acá antes de tocar un modelo. La regla
   de este archivo: los números llegan como STRING cuando vienen de un `<input>`
   o de la URL, así que se usa `coerce` en vez de exigir que el front convierta.
   Un `costo_base: "26215"` es lo normal, no un error del cliente.
   ============================================= */

const ESPECIES = ["res", "cerdo"];
const CATALOGOS = ["items", "viceras", "conceptos"];

/**
 * Código de SIESA (`f120_id`). Llega como número desde una grilla y como string
 * desde un `<input>`, así que hay que aceptar los dos.
 *
 * NO se usa `z.coerce.string()` acá, y esto es una trampa que ya mordió: `coerce`
 * hace `String(valor)`, y `String(undefined)` es `"undefined"` — un string de
 * nueve caracteres que pasa cualquier `.min(1)`. O sea que un campo AUSENTE
 * validaba bien y se guardaba en la base el texto literal "undefined" como código
 * de producto. Sin error, sin log: el renglón viajaba a SIESA con un código
 * inventado.
 *
 * La unión rechaza `undefined` antes de convertir nada.
 */
const codigoSiesa = (mensaje) =>
  z
    .union([z.string(), z.number()], {
      required_error: mensaje,
      invalid_type_error: mensaje,
    })
    .transform((v) => String(v).trim())
    .refine((v) => v.length > 0, mensaje);

/** Middleware genérico: valida `req[fuente]` contra un esquema y lo reemplaza. */
function validar(esquema, fuente = "body") {
  return (req, _res, next) => {
    const resultado = esquema.safeParse(req[fuente]);
    if (!resultado.success) {
      // Se manda el primer error, no los 38 de una grilla completa: un toast con
      // treinta líneas no se lee. El campo va incluido para poder resaltarlo.
      const primero = resultado.error.issues[0];
      const donde = primero.path.join(".");
      return next(
        createError(400, donde ? `${donde}: ${primero.message}` : primero.message),
      );
    }
    // `req.params` y `req.query` son getters en Express 5; solo se pisa el body.
    if (fuente === "body") req.body = resultado.data;
    else req.datosValidados = resultado.data;
    next();
  };
}

/** Valida `:especie` en la URL. Cualquier otra cosa es 400, no un 500 de Postgres. */
export function validarEspecie(req, _res, next) {
  if (!ESPECIES.includes(req.params.especie)) {
    return next(createError(400, `Especie inválida. Debe ser: ${ESPECIES.join(" o ")}.`));
  }
  next();
}

/** Valida `:catalogo` en la URL. */
export function validarCatalogo(req, _res, next) {
  if (!CATALOGOS.includes(req.params.catalogo)) {
    return next(
      createError(400, `Catálogo inválido. Debe ser: ${CATALOGOS.join(", ")}.`),
    );
  }
  next();
}

// ─── Esquemas ──────────────────────────────────────────────────────────────

// Los mensajes de este esquema los lee un recibidor con el celular en la mano,
// no un desarrollador leyendo un log. El default de zod para un campo ausente que
// pasa por `coerce` es "Expected number, received nan", que no le dice a nadie
// que le falta elegir la sede.
const verificarSedeSchema = z.object({
  sede_id: z.coerce
    .number({ invalid_type_error: "Elegí primero la sede en la que estás." })
    .int()
    .positive("Elegí primero la sede en la que estás."),
  // Mínimo 8 para descartar un escaneo trunco antes de ir a la base. Los tokens
  // reales son de 32 caracteres hexadecimales.
  // `required_error` y `invalid_type_error` cubren casos distintos: el primero es
  // la clave ausente, el segundo un valor del tipo equivocado. Poner solo uno
  // deja al otro con el texto por defecto de zod ("Required").
  qr_token: z
    .string({
      required_error: "Escaneá el código QR de la sede.",
      invalid_type_error: "Escaneá el código QR de la sede.",
    })
    .trim()
    .min(8, "El código quedó incompleto. Volvé a escanear.")
    .max(64),
});

/** Fila de la plantilla de cortes. */
const itemSchema = z.object({
  id: z.coerce.number().int().positive().optional(),
  // Vacío llega como null y no como 0: si no, varias filas sin número chocaban en
  // el índice único y el admin veía un 500. Que falte lo reporta el modelo con
  // los nombres de los cortes (`shared/plantillaCodigoTabla.js`).
  codigo_tabla: z.preprocess(
    (v) => (v === "" ? null : v),
    z.coerce
      .number({ invalid_type_error: "El Orden prov. tiene que ser un número." })
      .int("El Orden prov. tiene que ser un número entero.")
      .nonnegative("El Orden prov. no puede ser negativo.")
      .nullable(),
  ).optional(),
  codigo_item: codigoSiesa("El código de SIESA es obligatorio"),
  descripcion: z.string().trim().min(1, "La descripción es obligatoria"),
  costo_base: z.coerce.number().nonnegative().default(0),
  orden: z.coerce.number().int().nonnegative().default(0),
  activo: z.coerce.boolean().default(true),
  // Cómo se llama este corte en el PDF del frigorífico. Vacío = sin mapear, y
  // el cruce lo reporta como tal en vez de darlo por cuadrado. Se guarda "" como
  // null para que la columna tenga un solo valor para "no configurado".
  nombre_desposte: z
    .string()
    .trim()
    .max(120)
    .nullable()
    .optional()
    .transform((v) => (v ? v : null)),
});

const viceraSchema = z.object({
  id: z.coerce.number().int().positive().optional(),
  bloque: z.enum(["bonificacion", "informativo"]),
  nombre: z.string().trim().min(1, "El nombre es obligatorio"),
  precio: z.coerce.number().nonnegative().default(0),
  // OPCIONAL, a diferencia del de `items`: Viceras y Entrañita no tienen
  // homólogo en SIESA y eso no tiene que bloquear el catálogo — ver
  // `vaASiesa` en `shared/visceras.js`. "" o ausente → null.
  codigo_item: z
    .union([z.string(), z.number()])
    .nullable()
    .optional()
    .transform((v) => (v === null || v === undefined ? null : String(v).trim() || null)),
  unidad: z.enum(["KL", "UND"], { errorMap: () => ({ message: "La unidad debe ser KL o UND." }) }).default("KL"),
  // NULL = el recibidor la pesa/cuenta a mano. Con valor: se calcula sola como
  // `factor_novillo × recepcion.novillos` (`shared/visceras.js`).
  factor_novillo: z.preprocess(
    (v) => (v === "" || v === undefined ? null : v),
    z.coerce.number({ invalid_type_error: "El factor por novillo debe ser un número." }).nonnegative().nullable(),
  ).optional(),
  orden: z.coerce.number().int().nonnegative().default(0),
  activo: z.coerce.boolean().default(true),
});

const conceptoSchema = z.object({
  id: z.coerce.number().int().positive().optional(),
  nombre: z.string().trim().min(1, "El nombre es obligatorio"),
  // Solo 1 o -1: es lo que decide si un concepto SUMA o RESTA del costo real.
  // Un 0 o un 2 acá desvía toda la plata del prorrateo.
  signo: z.coerce.number().refine((n) => n === 1 || n === -1, "El signo debe ser 1 o -1").default(1),
  orden: z.coerce.number().int().nonnegative().default(0),
  activo: z.coerce.boolean().default(true),
});

const SCHEMAS_POR_CATALOGO = {
  items: itemSchema,
  viceras: viceraSchema,
  conceptos: conceptoSchema,
};

/**
 * Valida el body contra el esquema del catálogo que dice la URL.
 *
 * Se resuelve en tiempo de request y no al montar la ruta porque el catálogo
 * viene en `:catalogo`. Un solo endpoint sirve a los tres, cada uno con sus
 * propias reglas.
 *
 * @param {"fila"|"lote"} forma
 */
export function validarCatalogoBody(forma) {
  return (req, res, next) => {
    const base = SCHEMAS_POR_CATALOGO[req.params.catalogo];
    if (!base) return next(createError(400, "Catálogo inválido."));

    const esquema =
      forma === "lote"
        ? z.object({ filas: z.array(base) })
        : base.partial({ activo: true, orden: true });

    return validar(esquema)(req, res, next);
  };
}

/**
 * Correo de quien opera. Es la trazabilidad: sin esto no se sabe quién recibió
 * ni quién aprobó.
 *
 * El mismo mensaje cubre los tres casos (ausente, tipo equivocado, formato malo)
 * porque para quien lo lee son el mismo problema: el correo no sirve. El default
 * de zod para la clave ausente es "Required", que en pantalla no dice nada.
 */
const correo = (mensaje) =>
  z
    .string({ required_error: mensaje, invalid_type_error: mensaje })
    .trim()
    .email(mensaje)
    .max(150);

/**
 * Número opcional y no negativo, para campos donde "no cargado" tiene que
 * quedar en `null` y no en `0` (Peso y Precio KL de un gasto, ver
 * `guardarGastos`). `""` es lo que manda un `<input type="number">` vacío, y
 * `z.coerce.number()` lo convierte en `0` en vez de fallar — por eso el
 * `preprocess` intercepta la cadena vacía ANTES de que `coerce` la toque.
 */
const numeroOpcionalNoNegativo = (mensaje) =>
  z.preprocess(
    (v) => (v === "" || v === undefined ? null : v),
    z.coerce.number({ invalid_type_error: mensaje }).nonnegative(mensaje).nullable(),
  ).optional();

const abrirRecepcionSchema = z.object({
  especie: z.enum(ESPECIES, { errorMap: () => ({ message: "Elegí Res o Cerdo." }) }),
  // Opcional: la sede sale del QR, que es único por sede. Se sigue aceptando
  // para el front viejo, que la hacía elegir en una lista antes de escanear.
  sede_id: z.coerce
    .number({ invalid_type_error: "La sede no es válida." })
    .int()
    .positive("La sede no es válida.")
    .optional(),
  qr_token: z
    .string({
      required_error: "Escaneá el código QR de la sede.",
      invalid_type_error: "Escaneá el código QR de la sede.",
    })
    .trim()
    .min(8, "El código quedó incompleto. Volvé a escanear.")
    .max(64),
  recibido_por: correo("El correo del recibidor no es válido."),
  // `YYYY-MM-DD`. Se acepta que venga del cliente para poder cargar una entrega
  // de ayer, pero el default lo pone el servidor: la fecha del celular puede
  // estar mal y nadie lo nota hasta que un documento cae en el mes equivocado.
  fecha_ingreso: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "La fecha debe tener el formato AAAA-MM-DD")
    .optional(),
  novillos: z.coerce.number().nonnegative().default(0),
});

const guardarBorradorSchema = z.object({
  novillos: z.coerce.number().nonnegative().optional(),
  // Res: llegaron solo las vísceras; el taller (cortes) llega en otra entrega.
  solo_visceras: z.boolean({ invalid_type_error: "Solo vísceras debe ser verdadero o falso." }).optional(),
  observaciones: z.string().trim().max(2000).nullable().optional(),
  items: z
    .array(
      z.object({
        id: z.coerce.number().int().positive(),
        // Kilos: decimales SIEMPRE. Negativo no — una cantidad negativa restaría
        // del total y dejaría el prorrateo repartiendo plata que no existe.
        cantidad: z.coerce
          .number({ invalid_type_error: "La cantidad debe ser un número." })
          .nonnegative("La cantidad no puede ser negativa."),
      }),
    )
    .default([]),
});

// ─── Proveedores (recibidor de facturas) ───────────────────────────────────

/** `:id` de la URL. Sin esto, "abc" llega a Postgres y vuelve como un 500. */
const idParamSchema = z.object({
  id: z.coerce
    .number({ invalid_type_error: "El id no es válido." })
    .int("El id no es válido.")
    .positive("El id no es válido.")
    .safe("El id no es válido."),
});

// `con_plantilla=1` es la forma en que lo manda el front; "true" se acepta porque
// es lo que escribiría cualquiera probando la URL a mano.
const listarProveedoresQuerySchema = z.object({
  con_plantilla: z
    // Solo `errorMap`: zod lanza si se combina con `invalid_type_error`.
    .enum(["1", "true", "0", "false"], {
      errorMap: () => ({ message: "con_plantilla debe ser 1 o 0." }),
    })
    .optional(),
});

// ─── Proveedor: alta y edición desde el admin (sql/052) ────────────────────

/** CEA o DSE, sin importar mayúsculas ni espacios. */
const tipoDoctoProveedor = z.preprocess(
  (v) => (typeof v === "string" ? v.trim().toUpperCase() : v),
  z.enum(TIPOS_DOCTO_PROVEEDOR, {
    errorMap: () => ({ message: `El tipo de documento debe ser ${TIPOS_DOCTO_PROVEEDOR.join(" o ")}.` }),
  }),
);

const opcionBooleana = (mensaje) => z.boolean({ required_error: mensaje, invalid_type_error: mensaje });

const razonSocialProveedor = z
  .string({ required_error: "Falta la razón social.", invalid_type_error: "La razón social no es válida." })
  .trim()
  .min(1, "Falta la razón social.")
  .max(160, "La razón social admite hasta 160 caracteres.");

const crearProveedorSchema = z.object({
  por: correo("El correo de quien crea el proveedor no es válido."),
  // El NIT del tercero en SIESA (hasta 15 caracteres; p. ej. "PVARIOS-CARNES"). Sin espacios: la base exige que venga recortado.
  nit: z
    .string({ required_error: "Falta el NIT.", invalid_type_error: "El NIT no es válido." })
    .trim()
    .min(1, "Falta el NIT.")
    .max(15, "El NIT admite hasta 15 caracteres.")
    .regex(/^[A-Za-z0-9._-]+$/, "El NIT solo admite letras, números, punto, guion y guion bajo."),
  sucursal: z
    .string({ invalid_type_error: "La sucursal no es válida." })
    .trim()
    .regex(/^[A-Za-z0-9]{1,3}$/, "La sucursal admite hasta 3 letras o números.")
    .default("001"),
  razon_social: razonSocialProveedor,
  tipo_docto: tipoDoctoProveedor.default("CEA"),
  permite_descuentos: opcionBooleana("Permite descuentos debe ser verdadero o falso.").default(true),
  permite_devoluciones: opcionBooleana("Permite devoluciones debe ser verdadero o falso.").default(true),
  plantilla_libre: opcionBooleana("Plantilla libre debe ser verdadero o falso.").default(false),
});

const CAMPOS_EDITABLES_PROVEEDOR = [
  "razon_social",
  "tipo_docto",
  "permite_descuentos",
  "permite_devoluciones",
  "plantilla_libre",
  "activo",
];

const actualizarProveedorSchema = z
  .object({
    por: correo("El correo de quien edita el proveedor no es válido."),
    razon_social: razonSocialProveedor.optional(),
    tipo_docto: tipoDoctoProveedor.optional(),
    permite_descuentos: opcionBooleana("Permite descuentos debe ser verdadero o falso.").optional(),
    permite_devoluciones: opcionBooleana("Permite devoluciones debe ser verdadero o falso.").optional(),
    plantilla_libre: opcionBooleana("Plantilla libre debe ser verdadero o falso.").optional(),
    activo: opcionBooleana("Activo debe ser verdadero o falso.").optional(),
  })
  .refine((c) => CAMPOS_EDITABLES_PROVEEDOR.some((k) => c[k] !== undefined), {
    message: "No hay nada que cambiar.",
  });

// ─── Plantilla de un proveedor: carga desde el admin ───────────────────────

/**
 * Una celda de la hoja tal como la deja `sheet_to_json({ header: 1 })`: texto,
 * número, booleano o `null` (celda vacía). Nada de objetos ni arreglos anidados.
 */
const celdaDeHoja = z.union([z.string().max(2000), z.number(), z.boolean(), z.null()], {
  errorMap: () => ({ message: "La hoja trae una celda que no es válida." }),
});

/**
 * PUT /proveedores/:id/plantilla. `filas` es la hoja COMPLETA, encabezado incluido
 * (el normalizador busca los nombres de columna). `aplicar` es un booleano de
 * verdad y por defecto `false`: sin él la petición es solo una vista previa y no
 * escribe nada. "true" como texto es 400 — una carga que se aplica por un valor
 * que se coló como string sería el peor error posible acá.
 */
const cargarPlantillaProveedorSchema = z.object({
  por: correo("El correo de quien carga la plantilla no es válido."),
  filas: z
    .array(
      z
        .array(celdaDeHoja, { invalid_type_error: "La hoja trae una fila que no es válida." })
        .max(TOPE_COLUMNAS_CARGA, `La hoja trae filas con más de ${TOPE_COLUMNAS_CARGA} columnas.`),
      {
        required_error: "Falta la hoja con la plantilla.",
        invalid_type_error: "Las filas de la hoja no son válidas.",
      },
    )
    .min(1, "La hoja está vacía.")
    .max(
      TOPE_FILAS_CARGA,
      `La hoja trae más de ${TOPE_FILAS_CARGA} filas. Dejá solo la plantilla del proveedor.`,
    ),
  aplicar: z.boolean({ invalid_type_error: "debe ser true o false." }).default(false),
});

// ─── Catálogo de cortes y "Agregar corte" ──────────────────────────────────

/**
 * GET .../catalogo-cortes?q=. El texto se SANEA (`normalizarBusqueda`) antes de
 * medirlo: lo que llega al filtro `ilike` ya no trae comodines ni separadores.
 */
const buscarCortesQuerySchema = z.object({
  q: z
    .string({ required_error: "Escribí qué corte buscás.", invalid_type_error: "Escribí qué corte buscás." })
    .transform(normalizarBusqueda)
    .refine((v) => v.length >= LARGO_MIN_BUSQUEDA, `Escribí al menos ${LARGO_MIN_BUSQUEDA} caracteres.`),
  limite: z.coerce
    .number({ invalid_type_error: "El límite no es válido." })
    .int("El límite no es válido.")
    .min(1, "El límite no es válido.")
    .max(LIMITE_BUSQUEDA, `El límite no puede pasar de ${LIMITE_BUSQUEDA}.`)
    .optional(),
});

/** Unidad de un corte: solo KL o UND (las que SIESA acepta), tal como las normaliza el resto del módulo. */
const unidadDeCorte = z
  .string({ required_error: "Falta la unidad del corte.", invalid_type_error: "La unidad del corte no es válida." })
  .transform(normalizarUnidad)
  .refine(unidadValida, "La unidad del corte no es válida (solo KL o UND).");

/** Un corte del catálogo se identifica por (código, unidad); la descripción la pone el servidor. */
const corteDelCatalogo = {
  codigo_item: codigoSiesa("Falta el código del corte.").refine(
    (v) => v.length <= 20,
    "El código del corte no puede pasar de 20 caracteres.",
  ),
  unidad: unidadDeCorte,
  // La descripción que el usuario vio en la búsqueda. Opcional: el servidor la valida
  // contra el catálogo (`elegirCorte`); sin ella gana la de mayor prioridad.
  // `null` se acepta: la búsqueda devuelve null para filas sin descripción. Tope
  // holgado (el catálogo corta en 160) solo para no aceptar cuerpos enormes.
  descripcion_item: z
    .string({ invalid_type_error: "La descripción del corte no es válida." })
    .max(1000, "La descripción del corte es demasiado larga.")
    .transform((v) => v.trim())
    .nullish(),
};

const agregarCorteProveedorSchema = z.object({
  por: correo("El correo de quien agrega el corte no es válido."),
  ...corteDelCatalogo,
});

const agregarCorteAdicionalSchema = z.object({
  editado_por: correo("El correo de quien agrega el corte no es válido."),
  ...corteDelCatalogo,
});

/** `:id` del proveedor + `:equivalencia_id` de la fila de su plantilla. */
const plantillaFilaParamsSchema = z.object({
  id: idParamSchema.shape.id,
  equivalencia_id: z.coerce
    .number({ invalid_type_error: "La fila de la plantilla no es válida." })
    .int("La fila de la plantilla no es válida.")
    .positive("La fila de la plantilla no es válida.")
    .safe("La fila de la plantilla no es válida."),
});

/** La equivalencia con la misma normalización de la carga de Excel; '' = "Sin equivalencia". */
const equivalenciaEscrita = z
  .string({ required_error: "Falta la equivalencia.", invalid_type_error: "La equivalencia no es válida." })
  .transform(normalizarEquivalencia)
  .refine((v) => v.length <= LIMITES_PLANTILLA.equivalencia, MENSAJE_EQUIVALENCIA_LARGA);

const editarEquivalenciaProveedorSchema = z.object({
  por: correo("El correo de quien edita la equivalencia no es válido."),
  equivalencia: equivalenciaEscrita,
});

const agregarEquivalenciaProveedorSchema = z.object({
  por: correo("El correo de quien agrega la equivalencia no es válido."),
  equivalencia: equivalenciaEscrita.refine((v) => v.length > 0, MENSAJE_EQUIVALENCIA_VACIA),
});

/** `:id` de la recepción + `:item_id` del renglón. */
const corteAdicionalParamsSchema = z.object({
  id: idParamSchema.shape.id,
  item_id: z.coerce
    .number({ invalid_type_error: "El corte no es válido." })
    .int("El corte no es válido.")
    .positive("El corte no es válido.")
    .safe("El corte no es válido."),
});

// ─── Recepción de proveedor: abrir y autoguardar ───────────────────────────

const abrirRecepcionProveedorSchema = z.object({
  proveedor_id: z.coerce
    .number({ invalid_type_error: "Elegí el proveedor." })
    .int("Elegí el proveedor.")
    .positive("Elegí el proveedor.")
    .safe("Elegí el proveedor."),
  // La factura se normaliza en el modelo (mayúsculas, espacios, clave). Acá solo
  // que exista y que quepa en VARCHAR(40); una clave vacía (solo símbolos) la
  // rechaza el modelo con su propio mensaje.
  factura: z
    .string({
      required_error: "Escribí el número de factura.",
      invalid_type_error: "Escribí el número de factura.",
    })
    .trim()
    .min(1, "Escribí el número de factura.")
    .max(40, "El número de factura no puede pasar de 40 caracteres."),
  qr_token: z
    .string({
      required_error: "Escaneá el código QR de la sede.",
      invalid_type_error: "Escaneá el código QR de la sede.",
    })
    .trim()
    .min(8, "El código quedó incompleto. Volvé a escanear.")
    .max(64),
  recibido_por: correo("El correo del recibidor no es válido."),
});

/**
 * Campos del autoguardado de proveedor: los topes de ACÁ son un tope duro de
 * 10x contra abuso, no la regla de negocio. Los largos que de verdad aplican
 * (valor 25, cantidad 20, motivo 500, observaciones 2000) los decide el plan del
 * guardado (`shared/guardadoProveedor.js`): un campo largo se rechaza SOLO a
 * él y vuelve en `pendientes`, o (observaciones) se recorta — no tumba el
 * autoguardado entero con un 400.
 *
 * Los números pueden llegar como texto ("12,5") o como número; no se convierten
 * acá: un valor que no se entiende es un `pendiente`, no un 400.
 */
const numeroOTexto = z.union([z.string().max(200), z.number()]);

const guardarRecepcionProveedorSchema = z.object({
  editado_por: correo("El correo de quien edita no es válido."),
  observaciones: z.string().max(20000).nullable().optional(),
  // Descuento GLOBAL de la recepción (%). Solo la forma: el rango (0 a menos de
  // 100, hasta 2 decimales) lo juzga `planearDescuentoGlobal` y un valor malo
  // vuelve en `pendientes`, sin tumbar el autoguardado.
  descuento_pct: numeroOTexto.nullish(),
  items: z
    .array(
      z.object({
        id: z.coerce.number().int().positive(),
        cantidad: numeroOTexto.nullish(),
        // La plata viaja SIEMPRE como texto: el navegador no calcula dinero que
        // el backend crea. Se interpreta con `parsearPesos`.
        valor: z.string().max(250).nullable().optional(),
        valor_fuente: z.enum(["unitario", "total"]).nullish(),
        cantidad_devuelta: numeroOTexto.nullish(),
        motivo_devolucion: z.string().max(5000).nullable().optional(),
        // La cantidad que el recibidor confirmó (mismo formato que `cantidad`).
        confirmar_exceso: numeroOTexto.nullish(),
        // El unitario que confirmó, como texto de plata con hasta 4 decimales
        // ("33.333,3333"); debe coincidir con el unitario resultante.
        confirmar_valor: z.string().max(250).nullish(),
        // Descuento propio del renglón (%): REEMPLAZA al global. `null` o "" lo quita.
        descuento_pct: numeroOTexto.nullish(),
      }),
    )
    .max(300, "Demasiados productos en un solo guardado.")
    .default([]),
});

// ─── Recepción de proveedor: finalizar (firmar) ────────────────────────────

/**
 * Forma del recibidor y de la firma al finalizar. Compartida por proveedores y
 * talleres: una sola copia, y el contenido lo valida `shared/finalizarProveedor.js`.
 */
const recibidorCuerpoSchema = z
  .object({
    id: z.coerce
      .number({ invalid_type_error: "El recibidor no es válido." })
      .int("El recibidor no es válido.")
      .positive("El recibidor no es válido.")
      .safe("El recibidor no es válido.")
      .nullish(),
    otro: z.boolean({ invalid_type_error: "El recibidor no es válido." }).nullish(),
    nombre: z.string().max(300).nullish(),
    cedula: z.union([z.string().max(50), z.number()]).nullish(),
  })
  .nullish();

const firmaCuerpoSchema = z.string({ invalid_type_error: "La firma no es válida." }).nullish();

/**
 * Solo la FORMA. `recibidor` y `firma_data` son opcionales a propósito: solo hacen
 * falta cuando la recepción sigue en Borrador, y un reintento sobre una recepción
 * ya firmada los ignora (no se vuelve a firmar). Si faltan en un Borrador, las
 * reglas de `shared/finalizarProveedor.js` contestan 400 con su propio mensaje.
 * El contenido (largo de nombre, formato de cédula, que la firma sea un PNG) se
 * valida ahí, no acá, para que haya una sola copia de cada regla.
 *
 * Aunque llegue un `nombre` junto con un `id` de la lista, se ignora: cédula y
 * nombre de un recibidor de la lista salen de la base.
 */
const finalizarRecepcionProveedorSchema = z.object({
  recibido_por: correo("El correo de quien finaliza no es válido."),
  recibidor: recibidorCuerpoSchema,
  firma_data: firmaCuerpoSchema,
  // Quien firma por el proveedor cuando hay devoluciones. Solo la forma: que sea
  // obligatorio lo decide `armarFirmaProveedor` sobre los renglones de la base.
  proveedor_firmante: z
    .object({
      nombre: z.string().max(300).nullish(),
      documento: z.union([z.string().max(50), z.number()]).nullish(),
      firma_data: z.string({ invalid_type_error: "La firma del proveedor no es válida." }).nullish(),
    })
    .nullish(),
});

/**
 * Reintentos de SIESA de una recepción de proveedor (entrada y nota crédito): solo
 * piden quién los hace. Lo demás (estado, envíos) lo decide el modelo leyendo la base.
 */
const reintentarSiesaProveedorSchema = z.object({
  por: correo("El correo de quien reintenta no es válido."),
});

// ─── Recepciones de proveedor: lado del admin ──────────────────────────────

// Un filtro vacío (`?estado=`) es "sin filtro", no un valor inválido: así lo manda
// un `<select>` en "Todos".
const vacioASinFiltro = (v) => (v === "" || v === null ? undefined : v);

// ─── Bonificación de chorizos ──────────────────────────────────────────────

const baseBonificacionSchema = z.object({
  qr_token: z
    .string({
      required_error: "Escaneá el código QR de la sede.",
      invalid_type_error: "Escaneá el código QR de la sede.",
    })
    .trim()
    .min(8, "El código quedó incompleto. Volvé a escanear.")
    .max(64),
  // Sin `producto` (clientes viejos) es chorizo.
  producto: z
    .enum(CLAVES_PRODUCTO_BONIFICACION, { errorMap: () => ({ message: "El producto no es válido." }) })
    .default(PRODUCTO_DEFECTO),
  // El rango y los decimales dependen del producto: se revisan abajo (chorizo entero 1..500,
  // jamonada hasta 3 decimales y 200 kg).
  cantidad: z.coerce.number({ invalid_type_error: "Escribí la cantidad." }),
  recibido_por: correo("El correo del recibidor no es válido.").optional(),
  // Generada por el cliente (uuid) y conservada hasta el éxito: un doble toque o un
  // reintento nunca crea dos documentos en SIESA.
  idempotency_key: z
    .string({
      required_error: "Falta la clave del envío. Recargá la pantalla.",
      invalid_type_error: "Falta la clave del envío. Recargá la pantalla.",
    })
    .trim()
    .min(16, "La clave del envío no es válida.")
    .max(64, "La clave del envío no es válida.")
    .regex(/^[A-Za-z0-9_-]+$/, "La clave del envío no es válida."),
});

const crearBonificacionSchema = baseBonificacionSchema
  .superRefine((d, ctx) => {
    const mensaje = mensajeCantidad(d.producto, d.cantidad);
    if (mensaje) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["cantidad"], message: mensaje });
  })
  // Ya validada: se normaliza a 3 decimales (2.3450000001 → 2.345).
  .transform((d) => ({ ...d, cantidad: Number(d.cantidad.toFixed(3)) }));

const verificarQrBonificacionSchema = baseBonificacionSchema.pick({ qr_token: true });

const listarBonificacionesQuerySchema = z.object({
  limite: z.preprocess(
    vacioASinFiltro,
    z.coerce.number().int().min(1).max(200).default(100),
  ),
  estado: z.preprocess(
    vacioASinFiltro,
    z.enum(["enviando", "ok", "error", "sin_confirmar", "apagado", "no_llego"]).optional(),
  ),
});

const resolverBonificacionSchema = z.object({
  resultado: z.enum(["ok", "no_llego"], {
    errorMap: () => ({ message: "El resultado debe ser ok o no_llego." }),
  }),
  referencia: z.string().trim().min(1).max(20).optional(),
  por: correo("El correo de quien resuelve no es válido.").optional(),
});

const idFiltro = (mensaje) =>
  z.preprocess(
    vacioASinFiltro,
    z.coerce
      .number({ invalid_type_error: mensaje })
      .int(mensaje)
      .positive(mensaje)
      .safe(mensaje)
      .optional(),
  );

/** `YYYY-MM-DD` que además sea un día del calendario (no "2026-02-31"). */
const fechaFiltro = (mensaje) =>
  z.preprocess(
    vacioASinFiltro,
    z
      .string({ invalid_type_error: mensaje })
      .regex(/^\d{4}-\d{2}-\d{2}$/, mensaje)
      .refine((v) => {
        const [a, m, d] = v.split("-").map(Number);
        const fecha = new Date(Date.UTC(a, m - 1, d));
        return fecha.getUTCFullYear() === a && fecha.getUTCMonth() === m - 1 && fecha.getUTCDate() === d;
      }, mensaje)
      .optional(),
  );

const listarRecepcionesProveedorQuerySchema = z
  .object({
    estado: z.preprocess(
      vacioASinFiltro,
      z
        .enum(Object.values(ESTADOS_PROVEEDOR), {
          errorMap: () => ({ message: `debe ser uno de: ${Object.values(ESTADOS_PROVEEDOR).join(", ")}.` }),
        })
        .optional(),
    ),
    proveedor_id: idFiltro("no es válido."),
    sede_id: idFiltro("no es válido."),
    desde: fechaFiltro("debe ser una fecha AAAA-MM-DD."),
    hasta: fechaFiltro("debe ser una fecha AAAA-MM-DD."),
    // Fragmento de la factura: se busca por su clave (solo letras y números).
    factura: z.preprocess(
      vacioASinFiltro,
      z
        .string({ invalid_type_error: "no es válida." })
        .trim()
        .max(40, "no puede pasar de 40 caracteres.")
        .refine((v) => normalizarFactura(v).clave.length > 0, "tiene que tener letras o números.")
        .optional(),
    ),
    limite: z.preprocess(
      vacioASinFiltro,
      z.coerce
        .number({ invalid_type_error: "no es válido." })
        .int("no es válido.")
        .min(1, "no es válido.")
        .max(LIMITE_LISTA_MAX, `no puede pasar de ${LIMITE_LISTA_MAX}.`)
        .default(LIMITE_LISTA_DEFECTO),
    ),
  })
  .refine((v) => !v.desde || !v.hasta || v.desde <= v.hasta, {
    message: "desde no puede ser posterior a hasta.",
  });

/**
 * Lista de CONTABILIDAD: los mismos filtros que la del admin, sin `estado` (el
 * servidor lo fija en Enviada_SIESA) y con `aprobacion`.
 */
const listarContabilidadQuerySchema = listarRecepcionesProveedorQuerySchema
  .innerType()
  .omit({ estado: true })
  .extend({
    aprobacion: z.preprocess(
      vacioASinFiltro,
      z
        .enum(FILTROS_APROBACION, {
          errorMap: () => ({ message: `debe ser uno de: ${FILTROS_APROBACION.join(", ")}.` }),
        })
        .default("todas"),
    ),
  })
  .refine((v) => !v.desde || !v.hasta || v.desde <= v.hasta, {
    message: "desde no puede ser posterior a hasta.",
  });

/**
 * "Mi historial" del recibidor (Talleres y Proveedores). El correo es obligatorio:
 * con `CARNES_AUTH` activo el controlador lo reemplaza por el de la sesión, pero
 * sin él la petición no tiene sentido. Las fechas son opcionales (el modelo puro
 * pone la ventana de 60 días).
 */
const listarMisRecepcionesQuerySchema = z
  .object({
    recibido_por: correo("El correo del recibidor no es válido."),
    desde: fechaFiltro("debe ser una fecha AAAA-MM-DD."),
    hasta: fechaFiltro("debe ser una fecha AAAA-MM-DD."),
    limite: z.preprocess(
      vacioASinFiltro,
      z.coerce
        .number({ invalid_type_error: "no es válido." })
        .int("no es válido.")
        .min(1, "no es válido.")
        .max(LIMITE_HISTORIAL_MAX, `no puede pasar de ${LIMITE_HISTORIAL_MAX}.`)
        .default(LIMITE_HISTORIAL_DEFECTO),
    ),
    offset: z.preprocess(
      vacioASinFiltro,
      z.coerce
        .number({ invalid_type_error: "no es válido." })
        .int("no es válido.")
        .min(0, "no es válido.")
        .max(OFFSET_HISTORIAL_MAX, "no es válido.")
        .default(0),
    ),
  })
  .refine((v) => !v.desde || !v.hasta || v.desde <= v.hasta, {
    message: "desde no puede ser posterior a hasta.",
  });

/**
 * "Recepciones en curso" del recibidor: solo los borradores que abrió su correo.
 * Con `CARNES_AUTH` activo el controlador lo reemplaza por el de la sesión.
 */
const listarEnCursoQuerySchema = z.object({
  recibido_por: correo("El correo del recibidor no es válido."),
});

/** Acta de devolución del "Mi historial": el correo de quien la firmó (el `:id` lo valida `idParam`). */
const actaRecepcionProveedorQuerySchema = z.object({
  recibido_por: correo("El correo del recibidor no es válido."),
});

/**
 * `:id` (params) + `recibido_por` (query) en un solo `datosValidados`: `validar` lo
 * reemplaza en cada pasada, así que encadenar `idParam` y el de la query perdería el id.
 */
const validarActaRecepcionProveedor = (req, res, next) => {
  validar(idParamSchema, "params")(req, res, (errorId) => {
    if (errorId) return next(errorId);
    const { id } = req.datosValidados;
    validar(actaRecepcionProveedorQuerySchema, "query")(req, res, (errorQuery) => {
      if (errorQuery) return next(errorQuery);
      req.datosValidados = { ...req.datosValidados, id };
      next();
    });
  });
};

// ─── Foto de la factura (sql/036) ──────────────────────────────────────────
// Solo la FORMA. Cantidad total, tipo y tamaño permitidos los decide
// `shared/facturaProveedor.js` (una sola copia de cada regla); el tope de 20 de acá
// solo evita que un cuerpo absurdo llegue al modelo.

const solicitarSubidasFacturaSchema = z.object({
  editado_por: correo("El correo de quien sube la factura no es válido.").nullish(),
  archivos: z
    .array(
      z.object({
        nombre: z.string({ invalid_type_error: "El nombre del archivo no es válido." }).max(300),
        tipo: z.string({ invalid_type_error: "El tipo del archivo no es válido." }).max(100),
        tamano: z.coerce
          .number({ invalid_type_error: "El tamaño del archivo no es válido." })
          .int("El tamaño del archivo no es válido.")
          .nonnegative("El tamaño del archivo no es válido."),
      }),
      { required_error: "Adjunta al menos un archivo.", invalid_type_error: "Los archivos no son válidos." },
    )
    .min(1, "Adjunta al menos un archivo.")
    .max(20, "Son demasiados archivos."),
});

const rutaFacturaSchema = z.string({ invalid_type_error: "La ruta del archivo no es válida." }).max(300);

const confirmarFacturaSchema = z.object({
  editado_por: correo("El correo de quien sube la factura no es válido.").nullish(),
  archivos: z
    .array(
      z.object({
        path: rutaFacturaSchema,
        nombre: z.string({ invalid_type_error: "El nombre del archivo no es válido." }).max(300).nullish(),
      }),
      { required_error: "Indica los archivos subidos.", invalid_type_error: "Los archivos no son válidos." },
    )
    .min(1, "Indica los archivos subidos.")
    .max(20, "Son demasiados archivos."),
});

const quitarFacturaSchema = z.object({
  path: rutaFacturaSchema,
});

/** Corregir la referencia de factura para SIESA: quién y la referencia nueva (el formato lo valida el modelo puro). */
const corregirFacturaSiesaProveedorSchema = z.object({
  por: correo("El correo de quien corrige no es válido."),
  factura_siesa: z
    .string({
      required_error: "Escribí la referencia para SIESA.",
      invalid_type_error: "La referencia para SIESA no es válida.",
    })
    .trim()
    .min(1, "Escribí la referencia para SIESA.")
    .max(40, "La referencia para SIESA no puede pasar de 40 caracteres."),
});

/**
 * Anular: quién, por qué (obligatorio: queda como trazabilidad) y, si la recepción
 * ya está en SIESA, que alguien ya anuló el documento allá (`anulado_en_siesa`,
 * booleano de verdad: un "true" de texto se rechaza para que un descuido no
 * confirme algo que nadie confirmó).
 */
const anularRecepcionProveedorSchema = z.object({
  por: correo("El correo de quien anula no es válido."),
  motivo: z
    .string({
      required_error: "Escribí el motivo de la anulación.",
      invalid_type_error: "El motivo no es válido.",
    })
    .trim()
    .min(3, "Escribí el motivo de la anulación.")
    .max(500, "El motivo no puede pasar de 500 caracteres."),
  anulado_en_siesa: z.boolean({ invalid_type_error: "anulado_en_siesa debe ser true o false." }).optional(),
});

/** Aprobar por contabilidad: quién aprueba (con `CARNES_AUTH=exigir` se reemplaza por el de la sesión). */
// `por` es opcional: con CARNES_AUTH=exigir el autor sale del token; sin auth, el
// controlador responde 400 si falta.
const aprobarContabilidadSchema = z.object({
  por: correo("El correo de quien aprueba no es válido.").optional(),
});

/**
 * Observación de logística: texto de hasta 1000 caracteres; vacío o `null` la borra.
 * `por` es opcional por lo mismo que en aprobar (con CARNES_AUTH=exigir sale del token).
 */
const observacionLogisticaSchema = z.object({
  observacion: z
    .string({ invalid_type_error: "La observación no es válida." })
    .trim()
    .max(1000, "La observación no puede pasar de 1000 caracteres.")
    .nullable(),
  por: correo("El correo de quien escribe la observación no es válido.").optional(),
});

// ─── Recibidores (gestión del admin) ───────────────────────────────────────

const cedulaRecibidor = z.union([z.string().max(50), z.number()], {
  required_error: "Escribí la cédula.",
  invalid_type_error: "La cédula no es válida.",
});
const nombreRecibidor = z
  .string({ required_error: "Escribí el nombre.", invalid_type_error: "El nombre no es válido." })
  .max(300);
const ordenRecibidor = z.coerce
  .number({ invalid_type_error: "El orden no es válido." })
  .int("El orden no es válido.")
  .min(0, "El orden no es válido.")
  .max(1_000_000, "El orden no es válido.")
  .nullish();

const crearRecibidorSchema = z.object({
  cedula: cedulaRecibidor,
  nombre: nombreRecibidor,
  orden: ordenRecibidor,
});

const actualizarRecibidorSchema = z
  .object({
    cedula: cedulaRecibidor.optional(),
    nombre: nombreRecibidor.optional(),
    activo: z.boolean({ invalid_type_error: "activo debe ser true o false." }).optional(),
    orden: ordenRecibidor,
  })
  .refine(
    (v) => v.cedula !== undefined || v.nombre !== undefined || v.activo !== undefined || (v.orden ?? undefined) !== undefined,
    { message: "No hay nada para cambiar." },
  );

/**
 * Reenviar vísceras a SIESA desde la liquidación. `eliminado_en_siesa` es un
 * booleano de verdad (un "true" de texto se rechaza para que un descuido no
 * confirme algo que nadie confirmó); si hace falta, lo exige el modelo según el
 * estado de cada recepción.
 */
const reenviarViscerasSchema = z.object({
  recepcion_ids: z
    .array(
      z.coerce
        .number({ invalid_type_error: "Una recepción no es válida." })
        .int("Una recepción no es válida.")
        .positive("Una recepción no es válida.")
        .safe("Una recepción no es válida."),
      { required_error: "Indicá qué recepciones reenviar.", invalid_type_error: "Indicá qué recepciones reenviar." },
    )
    .min(1, "Indicá qué recepciones reenviar.")
    .max(100, "Son demasiadas recepciones."),
  eliminado_en_siesa: z
    .boolean({ invalid_type_error: "eliminado_en_siesa debe ser true o false." })
    .optional(),
  por: z.string({ invalid_type_error: "Quién reenvía no es válido." }).trim().max(150).optional(),
  motivo: z
    .string({ invalid_type_error: "El motivo no es válido." })
    .trim()
    .max(500, "El motivo no puede pasar de 500 caracteres.")
    .optional(),
});

// Dinero de la preliquidación: número o texto numérico, no negativo.
const preliqDinero = z
  .union([z.number(), z.string().trim().regex(/^\d+(\.\d+)?$/, "El valor debe ser un número.")], {
    errorMap: () => ({ message: "El valor debe ser un número no negativo." }),
  })
  .refine((v) => Number(v) >= 0, "El valor no puede ser negativo.");

/** Valor de un saldo: con signo (puede ser negativo), hasta 2 decimales y dentro de NUMERIC(14,2). */
const preliqSaldoValor = z
  .union([z.number(), z.string()], { errorMap: () => ({ message: "El valor del saldo debe ser un número." }) })
  .refine(
    (v) => /^-?\d+(\.\d{1,2})?$/.test(String(v).trim()) && Math.abs(Number(v)) < 1e12,
    "El valor del saldo debe ser un número con hasta 2 decimales.",
  );

const preliqAnimales = z.coerce
  .number({ invalid_type_error: "Los animales deben ser un número entero." })
  .int("Los animales deben ser un número entero.")
  .positive("Los animales deben ser mayores que cero.");

/**
 * Kilos totales de una preliquidación de res: mayor que cero, con hasta dos decimales y dentro de NUMERIC(12,2).
 * Llega como número o texto de un <input>. La regla "solo res" la aplican el modelo y la base.
 */
const preliqKilosTotales = z
  .union([z.number(), z.string().trim().regex(/^\d+(\.\d{1,2})?$/, "Los kilos totales deben tener hasta dos decimales.")], {
    errorMap: () => ({ message: "Los kilos totales deben ser un número mayor que cero." }),
  })
  .refine((v) => Number.isFinite(Number(v)) && Number(v) > 0, "Los kilos totales deben ser mayores que cero.")
  .refine((v) => Math.abs(Number(v) * 100 - Math.round(Number(v) * 100)) < 1e-6, "Los kilos totales deben tener hasta dos decimales.")
  .refine((v) => Number(v) < 1e10, "Los kilos totales son demasiado grandes.");

// ─── Kits (combos) y su composición (sql/056) ──────────────────────────────

/** Código de ítem de SIESA: llega como texto o número; se guarda sin ceros a la izquierda ("0018045" → "18045"). */
const codigoItemKit = (etiqueta) =>
  z
    .union([z.string(), z.number()], {
      required_error: `Falta el ítem ${etiqueta}.`,
      invalid_type_error: `El ítem ${etiqueta} no es válido.`,
    })
    .transform(normalizarCodigoKit)
    .refine((v) => v.length > 0 && v !== "0", `Falta el ítem ${etiqueta}.`)
    .refine((v) => v.length <= LARGO_CODIGO_ITEM, `El ítem ${etiqueta} admite hasta ${LARGO_CODIGO_ITEM} caracteres.`)
    .refine(
      (v) => /^[A-Za-z0-9._-]+$/.test(v),
      `El ítem ${etiqueta} solo admite letras, números, punto, guion y guion bajo.`,
    )
    // Igual que el CHECK de sql/056: un cero seguido de un dígito (p. ej. "01A") no es un código válido.
    .refine((v) => !/^0[0-9]/.test(v), `El ítem ${etiqueta} no puede empezar con cero seguido de un dígito.`);

/** Cantidad digitada (coma o punto). Se valida con las mismas reglas que el gemelo del front. */
const cantidadKit = (validarUna) =>
  z.any().transform((valor, ctx) => {
    const r = validarUna(valor);
    if (!r.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: r.mensaje });
      return z.NEVER;
    }
    return r.valor;
  });

/**
 * Costo inicial del kit (COP, opcional). Ausente = no se toca al editar; vacío o null = se borra; con valor,
 * > 0 y hasta 2 decimales (acepta formato colombiano: "70.000", "70.000,50").
 */
const costoInicialKit = z
  .any()
  .transform((valor, ctx) => {
    const r = validarCostoInicial(valor);
    if (!r.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: r.mensaje });
      return z.NEVER;
    }
    return r.valor;
  })
  .optional();

const componenteKitSchema = z.object({
  codigo_item: codigoItemKit("del componente"),
  descripcion: z
    .union([z.string().trim().max(LARGO_DESCRIPCION, `La descripción del componente admite hasta ${LARGO_DESCRIPCION} caracteres.`), z.null()], {
      invalid_type_error: "La descripción del componente no es válida.",
    })
    .optional()
    .transform((v) => (v ? v : null)),
  unidad_medida: z.preprocess(
    (v) => (typeof v === "string" ? v.trim().toUpperCase() : v),
    z.enum(UNIDADES_KIT, { errorMap: () => ({ message: `La unidad debe ser ${UNIDADES_KIT.join(" o ")}.` }) }),
  ),
  cantidad_base: cantidadKit(validarCantidadBase),
  cantidad_requerida: cantidadKit(validarCantidadRequerida),
});

const guardarKitSchema = z
  .object({
    por: correo("El correo de quien guarda el kit no es válido."),
    codigo_item: codigoItemKit("del kit"),
    descripcion: z
      .string({ required_error: "Falta la descripción del kit.", invalid_type_error: "La descripción del kit no es válida." })
      .trim()
      .min(1, "Falta la descripción del kit.")
      .max(LARGO_DESCRIPCION, `La descripción del kit admite hasta ${LARGO_DESCRIPCION} caracteres.`),
    activo: opcionBooleana("Activo debe ser verdadero o falso.").optional(),
    costo_inicial: costoInicialKit,
    componentes: z
      .array(componenteKitSchema, {
        required_error: "El kit necesita al menos un componente.",
        invalid_type_error: "Los componentes no son válidos.",
      })
      .min(1, "El kit necesita al menos un componente.")
      .max(MAX_COMPONENTES, `Un kit admite hasta ${MAX_COMPONENTES} componentes.`),
  })
  .superRefine((kit, ctx) => {
    const vistos = new Set();
    kit.componentes.forEach((c, i) => {
      if (c.codigo_item === kit.codigo_item) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["componentes", i, "codigo_item"],
          message: "Un kit no puede contenerse a sí mismo como componente.",
        });
      }
      if (vistos.has(c.codigo_item)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["componentes", i, "codigo_item"],
          message: `El ítem ${c.codigo_item} está repetido en los componentes.`,
        });
      }
      vistos.add(c.codigo_item);
    });
  });

const cambiarActivoKitSchema = z.object({
  por: correo("El correo de quien cambia el kit no es válido."),
  activo: opcionBooleana("Activo debe ser verdadero o falso."),
});

const listarKitsQuerySchema = z.object({
  activo: z.enum(["1", "true", "0", "false"], { errorMap: () => ({ message: "activo debe ser 1 o 0." }) }).optional(),
});

const itemKitParamsSchema = z.object({ codigo: codigoItemKit("a buscar") });

export const validators = {
  verificarSede: validar(verificarSedeSchema),
  reenviarVisceras: validar(reenviarViscerasSchema),

  listarProveedores: validar(listarProveedoresQuerySchema, "query"),
  idParam: validar(idParamSchema, "params"),
  crearProveedor: validar(crearProveedorSchema),
  actualizarProveedor: validar(actualizarProveedorSchema),
  guardarKit: validar(guardarKitSchema),
  cambiarActivoKit: validar(cambiarActivoKitSchema),
  listarKits: validar(listarKitsQuerySchema, "query"),
  itemKitParams: validar(itemKitParamsSchema, "params"),
  cargarPlantillaProveedor: validar(cargarPlantillaProveedorSchema),
  buscarCortes: validar(buscarCortesQuerySchema, "query"),
  agregarCorteProveedor: validar(agregarCorteProveedorSchema),
  agregarCorteAdicional: validar(agregarCorteAdicionalSchema),
  plantillaFilaParams: validar(plantillaFilaParamsSchema, "params"),
  editarEquivalenciaProveedor: validar(editarEquivalenciaProveedorSchema),
  agregarEquivalenciaProveedor: validar(agregarEquivalenciaProveedorSchema),
  corteAdicionalParams: validar(corteAdicionalParamsSchema, "params"),

  crearBonificacion: validar(crearBonificacionSchema),
  verificarQrBonificacion: validar(verificarQrBonificacionSchema),
  listarBonificaciones: validar(listarBonificacionesQuerySchema, "query"),
  resolverBonificacion: validar(resolverBonificacionSchema),

  abrirRecepcionProveedor: validar(abrirRecepcionProveedorSchema),
  guardarRecepcionProveedor: validar(guardarRecepcionProveedorSchema),
  finalizarRecepcionProveedor: validar(finalizarRecepcionProveedorSchema),
  reintentarSiesaProveedor: validar(reintentarSiesaProveedorSchema),
  solicitarSubidasFactura: validar(solicitarSubidasFacturaSchema),
  confirmarFactura: validar(confirmarFacturaSchema),
  quitarFactura: validar(quitarFacturaSchema),
  listarRecepcionesProveedor: validar(listarRecepcionesProveedorQuerySchema, "query"),
  listarMisRecepciones: validar(listarMisRecepcionesQuerySchema, "query"),
  listarEnCurso: validar(listarEnCursoQuerySchema, "query"),
  actaRecepcionProveedor: validarActaRecepcionProveedor,
  corregirFacturaSiesaProveedor: validar(corregirFacturaSiesaProveedorSchema),
  anularRecepcionProveedor: validar(anularRecepcionProveedorSchema),
  listarContabilidad: validar(listarContabilidadQuerySchema, "query"),
  aprobarContabilidad: validar(aprobarContabilidadSchema),
  observacionLogistica: validar(observacionLogisticaSchema),

  crearRecibidor: validar(crearRecibidorSchema),
  actualizarRecibidor: validar(actualizarRecibidorSchema),

  abrirRecepcion: validar(abrirRecepcionSchema),
  guardarBorrador: validar(guardarBorradorSchema),

  agregarAdicional: validar(
    z.object({
      descripcion: z
        .string({ required_error: "Escribí qué llegó." })
        .trim()
        .min(2, "Escribí qué llegó.")
        .max(200),
      cantidad: z.coerce.number().nonnegative("La cantidad no puede ser negativa.").default(0),
    }),
  ),

  // Talleres: solo la FORMA, igual que proveedores. Que recibidor y firma sean
  // obligatorios (y válidos) lo decide `Recepcion.model.js#finalizar` con las
  // reglas de `shared/finalizarProveedor.js`.
  finalizar: validar(
    z.object({
      recibido_por: correo("El correo del recibidor no es válido.").optional(),
      recibidor: recibidorCuerpoSchema,
      firma_data: firmaCuerpoSchema,
    }),
  ),

  // El costo base es obligatorio y POSITIVO: un adicional homologado con costo 0
  // entra a SIESA valiendo cero y deja el margen de ese producto en 100%. Sube
  // sin error, así que no lo descubre nadie.
  homologarAdicional: validar(
    z.object({
      codigo_item: codigoSiesa("Falta el código de SIESA."),
      codigo_tabla: z.coerce.number().int().nonnegative().optional(),
      descripcion: z.string().trim().min(1).max(200).optional(),
      costo_base: z.coerce
        .number({ required_error: "Falta el costo base." })
        .positive("El costo base tiene que ser mayor a 0."),
    }),
  ),

  // El ADMIN agrega un corte fuera de plantilla sobre una recepción ya
  // cerrada. A diferencia de `agregarAdicional` (el del recibidor), acá
  // código y costo son OBLIGATORIOS: el admin ya sabe qué es, y este endpoint
  // existe justamente para no dejar el renglón pendiente de homologar.
  agregarRenglonAdmin: validar(
    z.object({
      codigo_item: codigoSiesa("El código de SIESA es obligatorio."),
      descripcion: z
        .string({ required_error: "La descripción es obligatoria." })
        .trim()
        .min(1, "La descripción es obligatoria."),
      cantidad: z.coerce
        .number({ required_error: "Falta la cantidad.", invalid_type_error: "La cantidad debe ser un número." })
        .positive("La cantidad tiene que ser mayor a 0."),
      // Mismo criterio que `homologarAdicional`: un costo base en 0 entra a
      // SIESA valiendo cero y deja el margen de ese producto en 100%.
      costo_base: z.coerce
        .number({ required_error: "Falta el costo base.", invalid_type_error: "El costo base debe ser un número." })
        .positive("El costo base tiene que ser mayor a 0."),
      agregado_por: correo("El correo de quien agrega no es válido.").optional(),
    }),
  ),

  // Corrección del admin sobre un renglón cerrado. Todo opcional: se manda
  // solo lo que cambió. `editado_por` sí es obligatorio — sin él la corrección
  // queda anónima, y el rastro es la mitad del punto de este endpoint.
  editarItem: validar(
    z.object({
      cantidad: z.coerce
        .number({ invalid_type_error: "La cantidad debe ser un número." })
        .nonnegative("La cantidad no puede ser negativa.")
        .optional(),
      costo_base: z.coerce
        .number({ invalid_type_error: "El costo base debe ser un número." })
        .nonnegative("El costo base no puede ser negativo.")
        .optional(),
      codigo_item: z.union([z.string(), z.number()]).transform((x) => String(x).trim()).optional(),
      descripcion: z.string().trim().min(1, "La descripción no puede quedar vacía.").max(200).optional(),
      editado_por: correo("Falta el correo de quien edita."),
    }),
  ),

  // El admin corrige los novillos (o canales, en cerdo) de una recepción ya
  // cerrada. Dispara el recálculo de las vísceras que se cuentan por novillo
  // (`shared/visceras.js`) — ver `editarNovillos` en `Recepcion.model.js`.
  editarNovillos: validar(
    z.object({
      novillos: z.coerce
        .number({
          required_error: "Falta la cantidad.",
          invalid_type_error: "La cantidad debe ser un número.",
        })
        .int("La cantidad debe ser un número entero.")
        .positive("La cantidad debe ser mayor que cero."),
      editado_por: correo("Falta el correo de quien edita."),
    }),
  ),

  // Beneficiarios de una liquidación. El nombre y la cuenta se escriben a mano
  // —no hay maestro de terceros acá—; lo que importa es que la suma cuadre con
  // los gastos, y eso se valida al costear, no al guardar.
  guardarPagos: validar(
    z.object({
      filas: z
        .array(
          z.object({
            id: z.coerce.number().int().positive().optional(),
            nombre: z.string().trim().min(1, "El beneficiario necesita un nombre.").max(120),
            cuenta: z.string().trim().max(80).nullable().optional(),
            valor: z.coerce
              .number({ invalid_type_error: "El valor debe ser un número." })
              .nonnegative("El valor no puede ser negativo."),
            orden: z.coerce.number().int().nonnegative().optional(),
          }),
        )
        .default([]),
    }),
  ),

  crearLiquidacion: validar(
    z.object({
      especie: z.enum(ESPECIES, { errorMap: () => ({ message: "Elegí Res o Cerdo." }) }),
      fecha: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "La fecha debe tener el formato AAAA-MM-DD")
        .optional(),
      proveedor: z.string().trim().max(120).nullable().optional(),
      viceras_bonificacion: z.coerce.boolean().default(false),
    }),
  ),

  actualizarLiquidacion: validar(
    z.object({
      fecha: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "La fecha debe tener el formato AAAA-MM-DD")
        .optional(),
      proveedor: z.string().trim().max(120).nullable().optional(),
      viceras_bonificacion: z.coerce.boolean().optional(),
      observaciones: z.string().trim().max(2000).nullable().optional(),
    }),
  ),

  guardarGastos: validar(
    z.object({
      filas: z
        .array(
          z.object({
            id: z.coerce.number().int().positive().optional(),
            concepto_id: z.coerce.number().int().positive().nullable().optional(),
            concepto: z.string().trim().min(1, "El concepto es obligatorio").max(80),
            // Solo 1 o -1 — ver `carnes_conceptos_gasto.signo`. Un 0 acá anularía
            // el gasto sin que nada lo diga.
            signo: z.coerce
              .number()
              .refine((n) => n === 1 || n === -1, "El signo debe ser 1 o -1")
              .default(1),
            // Se permite negativo: así es como el admin carga hoy las retomas de
            // res, que en el Excel suman con el valor en negativo.
            valor: z.coerce.number({ invalid_type_error: "El valor debe ser un número." }),
            // Peso y Precio KL son OPCIONALES: cuando ambos vienen cargados, el
            // modelo recalcula `valor` a partir de ellos (ver `shared/gastos.js`)
            // y le gana a lo que haya tipeado el cliente. "" o ausente → null,
            // no 0 — un 0 sí dispararía el cálculo si el otro campo también
            // viniera en 0, y acá lo que se pide es "no cargado".
            peso: numeroOpcionalNoNegativo("El peso no puede ser negativo."),
            precio_kilo: numeroOpcionalNoNegativo("El precio por kilo no puede ser negativo."),
            observaciones: z.string().trim().max(500).nullable().optional(),
          }),
        )
        .default([]),
    }),
  ),

  // Retomas de la entrega (cerdo). Acá solo la FORMA; las reglas (negativos,
  // repetidos, ítems del catálogo, topes) las aplica `validarFilasRetomas` en el
  // modelo, que es la misma función que prueban los tests. `""` (un input vacío)
  // llega como está: `leerNumero` lo cuenta como 0 y todo lo que no sea número lo
  // rechaza — no se coacciona acá para que un "abc" no se vuelva 0 en silencio.
  guardarRetomas: validar(
    z.object({
      por: z.string().trim().max(150).nullable().optional(),
      filas: z
        .array(
          z.object({
            vicera_item_id: z.coerce
              .number({ invalid_type_error: "La retoma no es válida." })
              .int()
              .positive("La retoma no es válida."),
            kilos: z.union([z.number(), z.string()]).nullable().optional(),
            precio: z.union([z.number(), z.string()]).nullable().optional(),
          }),
        )
        .default([]),
    }),
  ),

  // ─── Preliquidación de talleres (res / cerdo) ─────────────────────────────
  // Los valores de dinero llegan como número o texto de un <input>; se aceptan
  // los dos y se rechaza lo que no sea un valor no negativo.
  crearPreliquidacion: validar(
    z.object({
      especie: z.enum(ESPECIES, { errorMap: () => ({ message: "La especie debe ser res o cerdo." }) }),
      animales: preliqAnimales,
      animal_en_pie: preliqDinero.optional(),
      servicio: preliqDinero.nullable().optional(),
      tercero_id: z.string().trim().min(1).max(30).optional(),
      kilos_totales: preliqKilosTotales.nullable().optional(),
    }).refine((v) => v.kilos_totales == null || v.especie === "res", {
      message: "Los kilos totales solo aplican a la preliquidación de res.",
      path: ["kilos_totales"],
    }),
  ),

  actualizarPreliquidacion: validar(
    z
      .object({
        animales: preliqAnimales.optional(),
        animal_en_pie: preliqDinero.optional(),
        servicio: preliqDinero.optional(),
        servicio_por_animal: preliqDinero.optional(),
        tercero_id: z.string().trim().min(1).max(30).optional(),
        // null quita los kilos totales (vuelve el reparto por animales). La regla "solo res" la aplica el modelo.
        kilos_totales: preliqKilosTotales.nullable().optional(),
      })
      .refine((v) => Object.keys(v).length > 0, "No hay nada que actualizar."),
  ),

  // Cierre manual: ISO con desfase o null. El formato fino y las reglas de negocio las valida el modelo
  // (mensajes de negocio en español); aquí solo se exige que la clave venga y sea texto o null.
  fijarCortePreliquidacion: validar(
    z
      .object({
        corte: z.union([z.string({ invalid_type_error: "El cierre no es válido." }), z.null()], {
          errorMap: () => ({ message: "Indique el cierre (fecha y hora con zona horaria) o null para restablecer el automático." }),
        }),
      })
      .strict(),
  ),

  guardarGastosPreliquidacion: validar(
    z.object({
      filas: z
        .array(
          z.object({
            concepto: z.string().trim().min(1, "El gasto necesita un concepto.").max(120),
            valor: preliqDinero,
            signo: z.union([z.literal(1), z.literal(-1)], {
              errorMap: () => ({ message: "El signo debe ser 1 o -1." }),
            }),
          }),
        )
        .default([]),
    }),
  ),

  // Recalcular no enviadas: `cambios` vacío = recosteo puro. Solo los campos que se pueden cambiar
  // con la preliquidación ya liquidada; cualquier otro (p. ej. liquidada_at) se rechaza.
  recalcularPreliquidacion: validar(
    z.object({
      cambios: z
        .object({
          animales: preliqAnimales.optional(),
          animal_en_pie: preliqDinero.optional(),
          servicio_por_animal: preliqDinero.optional(),
          tercero_id: z.string().trim().min(1).max(30).optional(),
          kilos_totales: preliqKilosTotales.nullable().optional(),
          gastos: z
            .array(
              z.object({
                concepto: z.string().trim().min(1, "El gasto necesita un concepto.").max(120),
                valor: preliqDinero,
                signo: z.union([z.literal(1), z.literal(-1)], {
                  errorMap: () => ({ message: "El signo debe ser 1 o -1." }),
                }),
              }),
            )
            .optional(),
          retomas: z
            .array(
              z.object({
                vicera_item_id: z.coerce.number().int().positive().nullable().optional(),
                nombre: z.string().trim().min(1, "La retoma necesita un nombre.").max(80),
                unidad: z.string().trim().min(1).max(5).optional(),
                kilos: z.coerce.number({ invalid_type_error: "Los kilos deben ser un número." }).min(0, "Los kilos no pueden ser negativos."),
                precio: preliqDinero,
                precio_catalogo: preliqDinero.optional(),
              }),
            )
            .optional(),
        })
        .strict("Hay campos que no se pueden cambiar al recalcular.")
        .default({}),
      motivo: z.string().trim().max(500, "El motivo no puede pasar de 500 caracteres.").optional(),
    }),
  ),

  // Anular una sede enviada: la anulación en SIESA la hace una persona; el admin confirma que ya pasó.
  anularSedePreliquidacion: validar(
    z
      .object({
        confirmado_en_siesa: z.literal(true, {
          errorMap: () => ({ message: "Confirme que la entrada oficial ya se anuló en SIESA." }),
        }),
        motivo: z.string().trim().max(500, "El motivo no puede pasar de 500 caracteres.").optional(),
      })
      .strict(),
  ),

  // Omitir la CEA inicial de una recepción (sql/044): el cuerpo va vacío (o ausente). `.strict()` rechaza campos
  // desconocidos; el motivo no se pide porque la auditoría es quién y cuándo (columnas de la recepción).
  omitirInicialPreliquidacion: validar(z.preprocess((cuerpo) => cuerpo ?? {}, z.object({}).strict())),

  // Omitir la inicial de varias sedes de una preliquidación: las sedes se listan de forma explícita; no se omite
  // nada que no esté en `sede_ids`.
  omitirInicialSedesPreliquidacion: validar(
    z
      .object({
        sede_ids: z
          .array(z.coerce.number().int().positive("Cada sede debe ser un número entero positivo."))
          .min(1, "Indique al menos una sede."),
      })
      .strict(),
  ),

  // Saldos pendientes. La lectura filtra por especie y estado ("todos" = historial).
  listarSaldosPreliquidacion: validar(
    z.object({
      especie: z.enum(["res", "cerdo"], { errorMap: () => ({ message: "Especie inválida. Debe ser: res o cerdo." }) }).optional(),
      estado: z
        .enum(["pendiente", "aplicado", "movido", "descartado", "todos"], {
          errorMap: () => ({ message: "Estado inválido. Debe ser: pendiente, aplicado, movido, descartado o todos." }),
        })
        .optional(),
    }),
    "query",
  ),

  // PATCH de un saldo: EXACTAMENTE una acción (editar el valor, quitarlo o moverlo de destino).
  actualizarSaldoPreliquidacion: validar(
    z
      .object({
        valor: preliqSaldoValor.optional(),
        descartar: z.literal(true, { errorMap: () => ({ message: "descartar solo admite true." }) }).optional(),
        destino_id: z.coerce
          .number({ invalid_type_error: "El destino debe ser un número." })
          .int("El destino debe ser un número entero.")
          .positive("El destino no es válido.")
          .optional(),
      })
      .strict()
      .refine(
        (v) => [v.valor, v.descartar, v.destino_id].filter((x) => x !== undefined).length === 1,
        "Indique exactamente una acción: valor, descartar o destino_id.",
      ),
  ),

  // Anular la preliquidación completa: el motivo queda como trazabilidad (`motivo_anulacion`).
  anularPreliquidacion: validar(
    z
      .object({
        motivo: z
          .string({ required_error: "Escriba el motivo de la anulación.", invalid_type_error: "El motivo no es válido." })
          .trim()
          .min(3, "Escriba el motivo de la anulación.")
          .max(500, "El motivo no puede pasar de 500 caracteres."),
      })
      .strict(),
  ),

  // Anular una preliquidación ya enviada a SIESA (sql/046): confirmación explícita de que los oficiales ya se
  // anularon a mano en SIESA, más el motivo (trazabilidad).
  asociarViscerasAnticipadas: validar(
    z.object({
      recepcion_id: z.coerce
        .number({ invalid_type_error: "La recepción no es válida." })
        .int()
        .positive("La recepción no es válida."),
    }),
  ),
  anularViscerasRecepcion: validar(
    z
      .object({
        confirmo_anulacion_siesa: z.literal(true, {
          errorMap: () => ({ message: "Confirme que el documento de vísceras ya se anuló en SIESA." }),
        }),
        motivo: z
          .string({ required_error: "Escriba el motivo de la anulación.", invalid_type_error: "El motivo no es válido." })
          .trim()
          .min(3, "Escriba el motivo de la anulación.")
          .max(500, "El motivo no puede pasar de 500 caracteres."),
        por: z.string().optional(),
      })
      .strict(),
  ),
  anularPreliquidacionEnviada: validar(
    z
      .object({
        confirmo_anulacion_siesa: z.literal(true, {
          errorMap: () => ({ message: "Confirme que todos los documentos oficiales ya se anularon en SIESA." }),
        }),
        motivo: z
          .string({ required_error: "Escriba el motivo de la anulación.", invalid_type_error: "El motivo no es válido." })
          .trim()
          .min(3, "Escriba el motivo de la anulación.")
          .max(500, "El motivo no puede pasar de 500 caracteres."),
      })
      .strict(),
  ),

  // Descartar el aviso "requiere corrección": decisión humana, queda el motivo en el log.
  descartarCorreccionPreliquidacion: validar(
    z
      .object({
        motivo: z
          .string({ required_error: "Escriba el motivo.", invalid_type_error: "El motivo no es válido." })
          .trim()
          .min(3, "Escriba el motivo.")
          .max(500, "El motivo no puede pasar de 500 caracteres."),
      })
      .strict(),
  ),

  guardarConfigPreliquidacion: validar(
    z.object({ servicio_por_animal: preliqDinero }),
  ),

  vincularRecepciones: validar(
    z.object({
      recepcion_ids: z
        .array(z.coerce.number().int().positive())
        .min(1, "Elegí al menos una recepción."),
      permitir_anterior: z.boolean().optional(),
    }),
  ),

  reordenar: validar(
    z.object({
      orden: z
        .array(
          z.object({
            id: z.coerce.number().int().positive(),
            orden: z.coerce.number().int().nonnegative(),
          }),
        )
        .min(1, "No hay nada que reordenar"),
    }),
  ),

  actualizarSede: validar(
    z.object({
      codigo_co: z.string().trim().max(10).nullable().optional(),
      nombre: z.string().trim().min(1).max(80).optional(),
      activo: z.coerce.boolean().optional(),
      // Cadena "Sub Cliente" del informe de desposte, ej. "MK - 380 - BARRIO
      // LOPEZ". Es lo que permite detectar que el admin adjuntó el PDF de otra
      // sede sin que nadie lo lea a ojo.
      subcliente_desposte: z
        .string()
        .trim()
        .max(120)
        .nullable()
        .optional()
        .transform((v) => (v ? v : null)),
    }),
  ),
};
