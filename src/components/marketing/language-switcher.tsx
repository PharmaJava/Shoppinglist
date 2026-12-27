"use client";

import { usePathname } from "next/navigation";
import { useLocale } from "next-intl";
import { type AppLocale, routing } from "@/i18n/routing";

const LABELS: Record<string, string> = { es: "ES", en: "EN" };

/** La dirección de esta misma página en otro idioma. */
export function pathInLocale(
  pathname: string,
  current: AppLocale,
  target: AppLocale,
  pairs: Record<string, string>,
): string {
  if (current === target) return pathname;
  if (pairs[pathname]) return pairs[pathname];

  const rest = pathname.slice(current.length + 1) || "/";
  for (const value of Object.values(routing.pathnames)) {
    const from = typeof value === "string" ? value : value[current];
    if (from !== rest) continue;
    const to = typeof value === "string" ? value : value[target];
    return to === "/" ? `/${target}` : `/${target}${to}`;
  }
  // Una dirección que no existe en la tabla (un 404): a la portada.
  return `/${target}`;
}

export function LanguageSwitcher({ pairs }: { pairs: Record<string, string> }) {
  const locale = useLocale() as AppLocale;
  const pathname = usePathname();

  return (
    <div className="flex items-center gap-1 text-sm font-medium">
      {routing.locales.map((loc) => (
        <a
          key={loc}
          href={pathInLocale(pathname, locale, loc, pairs)}
          aria-current={loc === locale ? "true" : undefined}
          className="rounded-full px-2 py-1 text-on-surface-muted aria-current:text-on-surface aria-current:underline"
        >
          {LABELS[loc]}
        </a>
      ))}
    </div>
  );
}
