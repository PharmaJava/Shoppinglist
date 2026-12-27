import { describe, expect, it } from "vitest";
import { contentLanguagePairs } from "@/lib/seo/language-pairs";
import { pathInLocale } from "./language-switcher";

const pairs = contentLanguagePairs();

describe("selector de idioma", () => {
  it("lleva a la pieza equivalente aunque el slug sea otro", () => {
    expect(pathInLocale("/es/plantillas/lista-compra-semanal", "es", "en", pairs)).toBe(
      "/en/templates/weekly-grocery-list",
    );
  });

  /** Ida y vuelta: ninguna pareja puede apuntar a una dirección sin pareja. */
  it("todas las parejas vuelven a su origen", () => {
    for (const [from, to] of Object.entries(pairs)) expect(pairs[to]).toBe(from);
  });

  it("traduce las páginas fijas", () => {
    expect(pathInLocale("/es/mis-listas", "es", "en", pairs)).toBe("/en/my-lists");
    expect(pathInLocale("/en/pricing", "en", "es", pairs)).toBe("/es/precios");
    expect(pathInLocale("/es", "es", "en", pairs)).toBe("/en");
  });

  it("desde una dirección que no existe va a la portada", () => {
    expect(pathInLocale("/es/no-existe", "es", "en", pairs)).toBe("/en");
  });
});
