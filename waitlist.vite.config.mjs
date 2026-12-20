import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

const repo = fileURLToPath(new URL(".", import.meta.url));
const root = fileURLToPath(new URL("./waitlist", import.meta.url));
const ui = fileURLToPath(new URL("./packages/ui/src", import.meta.url));
const templateFile = new URL("./waitlist/index.html", import.meta.url);
const guides = new Set(["/getting-started", "/pricing", "/faq"]);

function publicSite(developmentPreview) {
  return {
    name: "hook-public-site",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const path = new URL(req.url, "http://localhost").pathname.replace(/\/$/, "") || "/";
        const templatePage = ["/", "/authorize", "/workspace", "/mobile"].includes(path);
        if (!templatePage && !guides.has(path) && path !== "/llms.txt" && path !== "/sitemap.xml")
          return next();
        if (req.method !== "GET" && req.method !== "HEAD") return next();
        try {
          const site = await server.ssrLoadModule("/prerender.tsx");
          if (path === "/llms.txt" || path === "/sitemap.xml") {
            const llms = path === "/llms.txt";
            res.setHeader("Content-Type", llms ? "text/plain; charset=utf-8" : "application/xml; charset=utf-8");
            return res.end(llms ? site.renderLlms() : site.renderSitemap());
          }
          let html = "";
          if (templatePage) {
            const template = await server.transformIndexHtml(req.url, await readFile(templateFile, "utf8"));
            if (path === "/") html = site.renderHome(template, !developmentPreview);
            else if (path === "/workspace") html = site.renderWorkspace(template);
            else if (path === "/mobile") html = site.renderMobile(template);
            else html = site.renderAuthorize(template);
          } else {
            html = site.renderGuide(path);
          }
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(html);
        } catch (error) {
          server.ssrFixStacktrace(error);
          next(error);
        }
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, _res, next) => {
        const url = new URL(req.url, "http://localhost");
        const path = url.pathname.replace(/\/$/, "");
        if (guides.has(path) || ["/authorize", "/workspace", "/mobile", "/privacy", "/terms"].includes(path))
          req.url = `${path}.html${url.search}`;
        next();
      });
    },
  };
}

export default defineConfig(({ command }) => {
  const env = {
    ...loadEnv("waitlist", repo, ["GOOGLE_", "WAITLIST_"]),
    ...process.env,
  };
  const developmentPreview =
    command === "serve" && env.WAITLIST_DEV_MODE === "true";
  const publicEnv = loadEnv("waitlist", repo, "VITE_");
  const siteOrigin = new URL(env.WAITLIST_ORIGIN || "http://localhost:5173");
  const localWebOrigin = command === "serve" && !developmentPreview && siteOrigin.protocol === "http:"
    ? siteOrigin.origin
    : "";
  return {
    root,
    appType: "mpa",
    envDir: repo,
    publicDir: "../public",
    resolve: {
      // The landing page shares the mark with the desktop apps.
      alias: { "@hook/ui": `${ui}/index.ts` },
    },
    plugins: [
      react(),
      publicSite(developmentPreview),
      {
        name: "hook-waitlist-api",
        async configureServer(server) {
          if (developmentPreview) {
            // Do not even open the signup database while previewing locally.
            server.middlewares.use("/api", (_req, res) => {
              res.statusCode = 503;
              res.setHeader("Content-Type", "application/json");
              res.setHeader("Cache-Control", "no-store");
              res.end(JSON.stringify({ error: "dev_preview_no_persistence" }));
            });
            return;
          }
          const { default: express } = await import("express");
          const { createPlatform } = await import("./server/platform.mjs");
          const api = createPlatform(env);
          const app = express().disable("x-powered-by");
          app.use(api.router);
          server.middlewares.use("/api", app);
          server.httpServer?.once("close", api.close);
        },
      },
    ],
    server: {
      host: siteOrigin.protocol === "http:" ? siteOrigin.hostname : "localhost",
      port: 5173,
      strictPort: true,
      fs: { allow: [root, ui, `${repo}node_modules`] },
    },
    define: {
      "import.meta.env.VITE_WAITLIST_WEB_ORIGIN": JSON.stringify(localWebOrigin),
      "import.meta.env.VITE_WAITLIST_DEV_MODE":
        JSON.stringify(developmentPreview),
      "import.meta.env.VITE_WAITLIST_ONBOARDING": JSON.stringify(
        publicEnv.VITE_WAITLIST_ONBOARDING === "true",
      ),
      "import.meta.env.VITE_WAITLIST_UNLIMITED_USAGE": JSON.stringify(
        publicEnv.VITE_WAITLIST_UNLIMITED_USAGE ?? "false",
      ),
    },
    build: { outDir: "../dist-waitlist", emptyOutDir: true },
  };
});
