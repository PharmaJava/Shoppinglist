import {
  getGuideByKey,
  getGuides,
  getPostByKey,
  getPosts,
  getTemplateByKey,
  getTemplates,
} from "@/content";
import { type AppLocale, routing } from "@/i18n/routing";

/**
 * De cada plantilla, guía y artículo, su dirección en el otro idioma.
 *
 * Los slugs no coinciden —«lista-compra-semanal» es «weekly-grocery-list»—,
 * así que cambiar sólo el `/es/` por `/en/` llevaba a un 404. Se calcula en el
 * servidor para que el selector de idioma no cargue todo el contenido en el
 * navegador.
 */
export function contentLanguagePairs(): Record<string, string> {
  const secciones = [
    { pathname: "/plantillas/[slug]", todas: getTemplates, gemela: getTemplateByKey },
    { pathname: "/guias/[slug]", todas: getGuides, gemela: getGuideByKey },
    { pathname: "/blog/[slug]", todas: getPosts, gemela: getPostByKey },
  ] as const;

  const pares: Record<string, string> = {};
  for (const { pathname, todas, gemela } of secciones) {
    const ruta = routing.pathnames[pathname];
    const direccion = (locale: AppLocale, slug: string) =>
      `/${locale}${(typeof ruta === "string" ? ruta : ruta[locale]).replace("[slug]", slug)}`;

    for (const locale of routing.locales) {
      const otro: AppLocale = locale === "es" ? "en" : "es";
      for (const pieza of todas(locale)) {
        const par = gemela(otro, pieza.key);
        if (par) pares[direccion(locale, pieza.slug)] = direccion(otro, par.slug);
      }
    }
  }
  return pares;
}
