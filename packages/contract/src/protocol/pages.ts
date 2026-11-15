import { z } from "zod";

/**
 * Pages the agent makes for the owner (they call them artifacts): one folder each in the personal
 * repository under `PAGES_FOLDER`, holding the page and a small manifest. The manifest is what the
 * Library and cards show. Quiet owns `thread`, `created`, `updated` and `schedule`.
 */
export const PAGES_FOLDER = ".quiet/artifacts";
export const PAGE_ENTRYPOINT = "index.html";
export const PAGE_MANIFEST = "page.json";

export const pageManifestSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(500).optional(),
    display: z.enum(["card", "inline"]).optional(),
    /** The conversation key that made the page, which clients open at `/chat/<key>`. */
    thread: z.string().min(1).max(512).optional(),
    created: z.iso.datetime().optional(),
    updated: z.iso.datetime().optional(),
    /** The schedule that keeps the page current. A record only; clients show nothing from it. */
    schedule: z.string().min(1).max(512).optional(),
  })
  .loose();
export type PageManifest = z.infer<typeof pageManifestSchema>;

/** `GET /v1/pages`: the Library folder and every page in it, most recently updated first. */
export const pagesListingSchema = z.object({
  root: z.string().min(1).max(4_096),
  pages: z
    .array(
      z.object({
        folder: z.string().min(1).max(255),
        /** The page's `index.html`, readable through the file routes. */
        path: z.string().min(1).max(4_096),
        /** The parsed `page.json`, or null when it is missing or invalid. */
        manifest: pageManifestSchema.nullable(),
      }),
    )
    .max(10_000),
});
export type PagesListing = z.infer<typeof pagesListingSchema>;
