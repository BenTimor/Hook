import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const configFile = fileURLToPath(new URL("../waitlist.vite.config.mjs", import.meta.url));
const output = fileURLToPath(new URL("../dist-waitlist/", import.meta.url));
const stagingPrefix = fileURLToPath(new URL("../node_modules/.waitlist-render-", import.meta.url));

await build({ configFile });
const staging = await mkdtemp(stagingPrefix);
try {
  await build({
    configFile,
    build: {
      ssr: "prerender.tsx",
      outDir: staging,
      copyPublicDir: false,
      rollupOptions: { output: { entryFileNames: "prerender.mjs" } },
    },
  });
  const site = await import(pathToFileURL(join(staging, "prerender.mjs")).href);
  const index = join(output, "index.html");
  const template = await readFile(index, "utf8");
  await Promise.all([
    writeFile(index, site.renderHome(template)),
    writeFile(join(output, "workspace.html"), site.renderWorkspace(template)),
    writeFile(join(output, "mobile.html"), site.renderMobile(template)),
    writeFile(join(output, "authorize.html"), site.renderAuthorize(template)),
    writeFile(join(output, "llms.txt"), site.renderLlms()),
    writeFile(join(output, "sitemap.xml"), site.renderSitemap()),
    ...site.guidePaths.map((path) => writeFile(join(output, `${path.slice(1)}.html`), site.renderGuide(path))),
  ]);
} finally {
  if (dirname(staging) !== dirname(stagingPrefix) || !staging.startsWith(stagingPrefix)) {
    throw new Error("Unexpected waitlist staging directory");
  }
  await rm(staging, { recursive: true, force: true });
}
