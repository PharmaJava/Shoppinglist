import { expect, test } from "@playwright/test";
import { conSupabaseDeMentira } from "./support/supabase-falso";

test.describe("Selector de idioma", () => {
  /**
   * Cambiar sólo `/es/` por `/en/` daba 404 en cada plantilla, guía y
   * artículo, porque en cada idioma se llaman de otra forma. Se comprueba en
   * todas las páginas del sitemap, en el HTML que sale del servidor.
   */
  test("en ninguna página del sitemap lleva a un 404", async ({ request }) => {
    const sitemap = await (await request.get("/sitemap.xml")).text();
    const paginas = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(
      (m) => new URL(m[1] ?? "").pathname,
    );
    expect(paginas.length).toBeGreaterThan(40);

    const destinos = new Set<string>();
    for (const pagina of paginas) {
      const html = await (await request.get(pagina)).text();
      const otro = pagina.startsWith("/en") ? "ES" : "EN";
      const enlace = html.match(new RegExp(`<a[^>]*href="([^"]+)"[^>]*>${otro}</a>`));
      expect(enlace, `sin selector en ${pagina}`).not.toBeNull();
      destinos.add(enlace?.[1] ?? "");
    }

    for (const destino of destinos) {
      expect((await request.get(destino)).status(), destino).toBe(200);
    }
  });
});

test.describe("Lista", () => {
  async function crearLista(page: import("@playwright/test").Page) {
    await page.goto("/es");
    await page.getByPlaceholder(/Ej\. leche/).fill("leche pan 2 kg de tomates, huevos");
    await page.getByRole("button", { name: "Crear mi lista" }).click();
    await page.waitForURL(/\/l\//);
  }

  test("con el aviso de medición delante se puede seguir añadiendo", async ({ page }) => {
    await conSupabaseDeMentira(page);
    await crearLista(page);

    await expect(page.getByRole("region", { name: "Medición de la web" })).toBeVisible();
    await expect(page.getByText("Tomates", { exact: true })).toBeVisible();
    // Sin contestar el aviso: el campo tiene que estar por encima de él.
    await page.getByPlaceholder("Añadir producto…").click({ timeout: 5000 });
    await page.getByPlaceholder("Añadir producto…").fill("sal");
    await page.getByRole("button", { name: "Añadir", exact: true }).click({ timeout: 5000 });
    await expect(page.getByText("Sal", { exact: true })).toBeVisible();
  });

  test("Escape cierra «Compartir»", async ({ page }) => {
    await conSupabaseDeMentira(page);
    await crearLista(page);
    await page.getByRole("button", { name: "Compartir", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Compartir lista" })).toBeVisible();

    await page.keyboard.press("Escape");

    await expect(page.getByRole("heading", { name: "Compartir lista" })).toHaveCount(0);
  });

  test("una lista que no existe lo dice enseguida", async ({ page }) => {
    await conSupabaseDeMentira(page);

    await page.goto("/l/11111111-1111-4111-8111-000000000000");

    await expect(page.getByText("Esta lista no se puede abrir")).toBeVisible({ timeout: 4000 });
  });
});
