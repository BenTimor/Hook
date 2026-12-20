import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const base = process.argv[2] ?? "http://localhost:4173";
const origin = "https://hookcode.io";
const releaseConfig = JSON.parse(await readFile(new URL("../release.config.json", import.meta.url), "utf8"));
const workspaceId = releaseConfig.products.workspace.store.productId;
const pages = new Map([
  ["/", "Chat, code, and build with your favorite open models. Bring your own API key or connect a local model."],
  ["/workspace", "Track tasks on boards, write shared docs, map milestones"],
  ["/mobile", "Hook for iOS and Android is coming soon."],
  ["/getting-started", "Add provider"],
  ["/pricing", "Any usage charges come from that provider."],
  ["/faq", "How is Hook different from an AI browser extension?"],
  ["/privacy", "directly"],
  ["/terms", "That provider handles any charges for your model usage."],
]);
const readers = ["OAI-SearchBot", "ChatGPT-User", "Claude-SearchBot", "Claude-User", "PerplexityBot", "Perplexity-User"];

async function get(path, type, userAgent) {
  const response = await fetch(new URL(path, base), {
    headers: userAgent ? { "user-agent": userAgent } : {},
  });
  assert.equal(response.status, 200, path);
  assert.ok(response.headers.get("content-type")?.includes(type), path);
  return response.text();
}

function schema(html) {
  const match = html.match(/<script type="application\/ld\+json">([^]*?)<\/script>/);
  assert.ok(match, "missing JSON-LD");
  const data = JSON.parse(match[1]);
  assert.equal(data["@context"], "https://schema.org");
  return Object.fromEntries(data["@graph"].map((entry) => [entry["@type"], entry]));
}

const received = new Map();
for (const [path, phrase] of pages) {
  const html = await get(path, "text/html");
  const main = html.match(/<main\b[^>]*>([^]*?)<\/main>/)?.[1] ?? "";
  assert.match(main, /<h1\b/);
  assert.match(html, /<title>[^<]*Hook[^<]*<\/title>/, path);
  assert.ok(main.includes(phrase), `missing public copy in ${path}`);
  assert.ok(html.includes(`rel="canonical" href="${origin}${path}"`), path);
  received.set(path, html);
}

const home = schema(received.get("/"));
for (const type of ["Organization", "WebSite", "SoftwareApplication"]) assert.ok(home[type], type);
const workspace = received.get("/workspace");
assert.ok(received.get("/").includes('href="/workspace"'));
assert.ok(received.get("/").includes('href="/mobile"'));
for (const path of ["/", "/workspace", "/mobile"]) {
  const html = received.get(path);
  const navigation = html.match(/<nav\b[^>]*class="product-links"[^>]*>([^]*?)<\/nav>/)?.[1] ?? "";
  assert.match(navigation, /href="\/workspace"[^>]*>Workspace<\/a>/);
  assert.match(navigation, /class="browser-coming-soon">Browser <span>Soon<\/span>/);
  assert.match(navigation, /href="\/mobile"[^>]*>Mobile<\/a>/);
  assert.doesNotMatch(navigation, /aria-label="Products"|>Chat<\/a>/);
  assert.doesNotMatch(html, /Try Hook/);
}
assert.match(received.get("/").replaceAll("<!-- -->", ""), /A home for\s+<em>the open models you love\.<\/em>/);
assert.match(received.get("/mobile").replaceAll("<!-- -->", ""), /Start it here\.\s+<em>Finish it anywhere\.<\/em>/);
assert.match(received.get("/"), /aria-label="Start a new Hook chat"/);
assert.doesNotMatch(received.get("/"), /class="sync-scene"/);
assert.match(received.get("/mobile"), /class="sync-scene"/);
assert.ok(workspace.includes(`href="ms-windows-store://pdp/?productid=${workspaceId}"`));
assert.equal(schema(workspace).SoftwareApplication.downloadUrl, `https://apps.microsoft.com/detail/${workspaceId}`);
const guide = schema(received.get("/getting-started"));
assert.ok(guide.BreadcrumbList);
for (const step of guide.HowTo.step) assert.ok(received.get("/getting-started").includes(step.text), step.name);
const faq = schema(received.get("/faq"));
assert.ok(faq.BreadcrumbList);
for (const item of faq.FAQPage.mainEntity) {
  assert.ok(received.get("/faq").includes(item.name), item.name);
  assert.ok(received.get("/faq").includes(item.acceptedAnswer.text), item.name);
}
const pricing = schema(received.get("/pricing"));
assert.ok(pricing.BreadcrumbList);
const offer = pricing.SoftwareApplication.offers;
assert.equal(offer.price, 0);
assert.ok(received.get("/pricing").includes(offer.description));
assert.deepEqual(home.SoftwareApplication.offers, offer);
assert.ok(received.get("/").includes(offer.description));

const robots = await get("/robots.txt", "text/plain");
const groups = robots.replace(/^#.*$/gm, "").trim().split(/\r?\n\r?\n/);
for (const reader of [...readers, "*"]) {
  const group = groups.find((entry) => entry.split(/\r?\n/).includes(`User-agent: ${reader}`));
  assert.ok(group?.includes("Allow: /"), reader);
  assert.doesNotMatch(group, /^Disallow: \/\s*$/m);
}
for (const trainer of ["GPTBot", "ClaudeBot"]) {
  assert.match(groups.find((entry) => entry.includes(`User-agent: ${trainer}`)) ?? "", /^Disallow: \/\s*$/m);
}
assert.ok(robots.includes(`Sitemap: ${origin}/sitemap.xml`));
const llms = await get("/llms.txt", "text/plain");
const sitemap = await get("/sitemap.xml", "xml");
for (const path of pages.keys()) {
  assert.ok(llms.includes(`(${origin}${path}): `), path);
  assert.ok(sitemap.includes(`<loc>${origin}${path}</loc>`), path);
}
assert.doesNotMatch(llms + sitemap, /\/authorize|\/api\//);
assert.match(await get("/authorize", "text/html"), /name="robots" content="noindex"/);
assert.equal((await fetch(new URL("/page-that-does-not-exist", base))).status, 404);

const assets = new Set([received.get("/"), workspace, received.get("/mobile")].flatMap((html) =>
  [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(([, url]) => url),
));
assert.ok(assets.size > 0);
await Promise.all([...assets].map(async (url) => {
  const response = await fetch(new URL(url, base), { method: "HEAD" });
  assert.equal(response.status, 200, url);
}));
await Promise.all(readers.map(async (reader) => {
  for (const path of ["/", "/workspace", "/mobile", "/pricing", "/faq"])
    assert.equal(await get(path, "text/html", reader), received.get(path), `${path} for ${reader}`);
}));
console.log(`Verified ${pages.size} public pages, six crawler identities, structured data, discovery files, and routing at ${base}.`);
