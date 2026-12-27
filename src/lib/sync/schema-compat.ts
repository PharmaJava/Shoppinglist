/**
 * La web se despliega sola al mergear y las migraciones se aplican a mano, así
 * que puede haber un rato —o semanas— en que el código es nuevo y la base
 * todavía no. La compra no puede romperse por eso.
 */

/** «Esa tabla no existe»: PostgREST (PGRST205) o PostgreSQL (42P01). */
export function isMissingTable(error: { code?: string } | null): boolean {
  return error?.code === "PGRST205" || error?.code === "42P01";
}

/**
 * Quita `section_id` cuando ninguna fila lo usa, que es toda la compra: sin la
 * migración 0018 la columna no existe y el servidor rechazaría la fila entera,
 * que la cola daría por perdida. Se quita de todas o de ninguna, porque
 * PostgREST exige las mismas columnas en un envío de varias filas.
 */
export function withoutEmptySection<Row extends object>(rows: Row[]): Row[] {
  if (rows.some((row) => (row as { section_id?: unknown }).section_id)) return rows;
  return rows.map((row) => {
    const { section_id: _unused, ...rest } = row as Row & { section_id?: unknown };
    return rest as unknown as Row;
  });
}
