// RSS 2.0 feed of the app's releases, built from the same data as the changelog page.
import { getReleases, KIND_LABEL } from "../lib/releases";

const SITE = "https://kovra.link";

// XML text and attribute escaping
const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

const pubDate = (date: string) => new Date(`${date}T00:00:00Z`).toUTCString();

export const GET = () => {
  const releases = getReleases();
  const pageUrl = `${SITE}/changelog/`;

  const items = releases.map((r) => {
    const link = `${pageUrl}#v${r.version}`;
    const title = `Kovra v${r.version}${r.title ? ` · ${r.title}` : ""}`;
    const description = r.changes.map((c) => `${KIND_LABEL[c.kind]}：${c.text}`).join("\n");
    return [
      "    <item>",
      `      <title>${esc(title)}</title>`,
      `      <link>${esc(link)}</link>`,
      `      <guid isPermaLink="true">${esc(link)}</guid>`,
      `      <pubDate>${pubDate(r.date)}</pubDate>`,
      `      <description>${esc(description)}</description>`,
      "    </item>",
    ].join("\n");
  });

  const lastBuild = releases.length ? pubDate(releases[0].date) : new Date().toUTCString();

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    "  <channel>",
    "    <title>Kovra 更新日志</title>",
    `    <link>${esc(pageUrl)}</link>`,
    "    <description>Kovra 每个版本的新增、改进与修复。</description>",
    "    <language>zh-CN</language>",
    `    <lastBuildDate>${lastBuild}</lastBuildDate>`,
    `    <atom:link href="${esc(`${SITE}/changelog.xml`)}" rel="self" type="application/rss+xml" />`,
    ...items,
    "  </channel>",
    "</rss>",
    "",
  ].join("\n");

  return new Response(xml, { headers: { "Content-Type": "application/rss+xml; charset=utf-8" } });
};
