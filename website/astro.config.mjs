import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://kovra.link",
  devToolbar: { enabled: false },
  i18n: {
    defaultLocale: "zh",
    locales: ["zh", "en"],
    routing: {
      prefixDefaultLocale: false,
    },
  },
});
