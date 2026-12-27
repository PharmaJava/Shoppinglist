import { describe, expect, it } from "vitest";
import { isMissingTable, withoutEmptySection } from "./schema-compat";

describe("base de datos sin la migración 0018", () => {
  it("reconoce que falta la tabla, y no confunde otros errores con eso", () => {
    expect(isMissingTable({ code: "PGRST205" })).toBe(true);
    expect(isMissingTable({ code: "42P01" })).toBe(true);
    expect(isMissingTable({ code: "42501" })).toBe(false);
    expect(isMissingTable(null)).toBe(false);
  });

  it("no manda section_id en una lista de la compra", () => {
    expect(withoutEmptySection([{ id: "a", section_id: null }, { id: "b" }])).toEqual([
      { id: "a" },
      { id: "b" },
    ]);
  });

  it("si alguna va en una sección, todas llevan las mismas columnas", () => {
    const rows = [
      { id: "a", section_id: "s1" },
      { id: "b", section_id: null },
    ];
    expect(withoutEmptySection(rows)).toEqual(rows);
  });
});
