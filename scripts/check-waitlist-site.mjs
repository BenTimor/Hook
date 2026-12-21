import assert from "node:assert/strict";

const base = process.argv[2] ?? "http://localhost:4173";
const origin = "https://hookcode.io";
const install = "irm https://hookcode.io/install.ps1 | iex";
const workspaceInstall = "irm https://hookcode.io/install-workspace.ps1 | iex";
const pages = new Map([
  ["/", "Hook is open source. Bring your own API key or connect a local model server."],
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
for (const path of ["/", "/workspace", "/mobile"]) {
  const html = received.get(path);
  const navigation = html.match(/<nav\b[^>]*class="product-links"[^>]*>([^]*?)<\/nav>/)?.[1] ?? "";
  assert.match(navigation, /href="https:\/\/chat\.hookcode\.io\/"[^>]*>Chat<\/a>/);
  assert.match(navigation, /href="https:\/\/workspace\.hookcode\.io\/"[^>]*>Workspace<\/a>/);
  assert.doesNotMatch(navigation, /<details|>Mobile<|>Browser</);
}
const homeHtml = received.get("/").replaceAll("<!-- -->", "");
assert.match(homeHtml, /AI chat and coding\s+<span>with your own models\.<\/span>/);
assert.match(homeHtml, /<section id="chat"[^>]*aria-labelledby="landing-title"/);
assert.match(homeHtml, /<section id="workspace"[^>]*aria-labelledby="workspace-title"/);
assert.match(homeHtml, /id="landing-title"[^]*id="mobile-title"[^]*id="workspace-title"[^]*id="browser-title"/);
assert.match(homeHtml, /Hook Browser <span class="home-soon">Soon<\/span>/);
assert.match(homeHtml, /id="browser-title"[^>]*>An AI browser that works alongside you\.<\/h2>/);
assert.match(homeHtml, /class="workspace-gallery"[^]*class="workspace-views"[^]*class="workspace-stage"/);
assert.match(homeHtml, /<mark>54 × 35 × 21 cm<\/mark>[^]*Does this fit the carry-on limit\?[^]*Yes, it fits\./);
assert.match(received.get("/mobile").replaceAll("<!-- -->", ""), /Start it here\.\s+<em>Finish it anywhere\.<\/em>/);
assert.match(received.get("/"), /aria-label="Start a new Hook chat"/);
assert.match(homeHtml, /class="sync-scene"/);
assert.match(received.get("/mobile"), /class="sync-scene"/);
// The website installs with a command, not a Store listing: no page links the
// Microsoft Store while the chat listing is still being certified.
assert.ok(homeHtml.includes(install), "the home page carries the install command");
assert.ok(homeHtml.includes(workspaceInstall), "the home page carries the Workspace install command");
assert.ok(homeHtml.includes('href="https://chat.hookcode.io/"'), "the home page links the web app");
assert.ok(workspace.includes(workspaceInstall), "the Workspace page carries its install command");
assert.ok(workspace.includes("Open Workspace"), "the Workspace page links the web app");
for (const html of [homeHtml, workspace, received.get("/mobile")]) {
  assert.doesNotMatch(html, /apps\.microsoft\.com|ms-windows-store:/);
}
assert.equal(schema(workspace).SoftwareApplication.installUrl, "https://workspace.hookcode.io/");
assert.equal(schema(workspace).SoftwareApplication.downloadUrl, undefined);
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
