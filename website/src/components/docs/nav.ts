import { getCollection, render } from "astro:content";
import type { Locale } from "../../i18n";

/** The sidebar groups, in this order. A page whose `group` is not listed here goes last. */
export const GROUP_ORDER: Record<Locale, string[]> = {
  zh: ["开始", "使用", "参考"],
  en: ["Getting Started", "Guides", "Reference"],
};

export interface Heading {
  depth: number;
  slug: string;
  text: string;
}

export interface DocPage {
  /** slug without locale prefix (e.g. "quick-start") */
  id: string;
  title: string;
  description: string;
  group: string;
  order: number;
  url: string;
  /** h2 and h3 only, for the 「本页内容」 / "On this page" list and search */
  headings: Heading[];
}

export interface NavGroup {
  name: string;
  pages: DocPage[];
}

export interface SearchItem {
  /** the page title */
  p: string;
  /** the heading text, empty for the page itself */
  h: string;
  /** the group name */
  g: string;
  /** the URL, with the #anchor when it is a heading */
  u: string;
}

const cache: Partial<Record<Locale, Promise<DocPage[]>>> = {};

/** Every page for the given locale, sorted by group and then by order. Built once per build. */
export function getDocs(locale: Locale = "zh"): Promise<DocPage[]> {
  cache[locale] ??= (async () => {
    const entries = await getCollection("docs", (entry) =>
      locale === "en" ? entry.id.startsWith("en/") : !entry.id.startsWith("en/"),
    );
    const order = GROUP_ORDER[locale];
    const rank = (g: string) => {
      const i = order.indexOf(g);
      return i < 0 ? order.length : i;
    };
    const sorted = [...entries].sort(
      (a, b) => rank(a.data.group) - rank(b.data.group) || a.data.order - b.data.order || a.id.localeCompare(b.id),
    );
    const pages: DocPage[] = [];
    for (const e of sorted) {
      const { headings } = await render(e);
      const slug = locale === "en" ? e.id.replace(/^en\//, "") : e.id;
      const prefix = locale === "en" ? "/en/docs/" : "/docs/";
      pages.push({
        id: slug,
        title: e.data.title,
        description: e.data.description,
        group: e.data.group,
        order: e.data.order,
        url: `${prefix}${slug}/`,
        headings: headings
          .filter((h) => h.depth === 2 || h.depth === 3)
          .map((h) => ({ depth: h.depth, slug: h.slug, text: h.text })),
      });
    }
    return pages;
  })();
  return cache[locale]!;
}

export function groupPages(pages: DocPage[], locale: Locale = "zh"): NavGroup[] {
  const names = [...GROUP_ORDER[locale], ...pages.map((p) => p.group).filter((g) => !GROUP_ORDER[locale].includes(g))];
  const out: NavGroup[] = [];
  for (const name of new Set(names)) {
    const list = pages.filter((p) => p.group === name);
    if (list.length) out.push({ name, pages: list });
  }
  return out;
}

/** The client-side search index: one entry per page and one per h2 / h3. */
export function searchItems(pages: DocPage[]): SearchItem[] {
  const out: SearchItem[] = [];
  for (const p of pages) {
    out.push({ p: p.title, h: "", g: p.group, u: p.url });
    for (const h of p.headings) out.push({ p: p.title, h: h.text, g: p.group, u: `${p.url}#${h.slug}` });
  }
  return out;
}
