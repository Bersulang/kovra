import { defineCollection, z } from "astro:content";
import { glob } from "astro/loaders";

// The documentation pages: one Markdown file per page, in src/content/docs.
const docs = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/content/docs" }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    group: z.string(),
    order: z.number().default(0),
  }),
});

export const collections = { docs };
