import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { GuidePage } from "./GuidePage";
import { Waitlist } from "./Waitlist";
import { WorkspacePage } from "./WorkspacePage";
import { MobilePage } from "./MobilePage";
import { browser, chatWeb, guidePaths, installCommand, mobile, mobilePath, origin, pages, product, questions, repository, setupSteps, social, storeLinks, workspace, workspaceInstallCommand, workspacePath, workspaceWeb, type GuidePath } from "./publicContent";

const schema = "https://schema.org";
const organizationId = `${origin}/#organization`;
const productId = `${origin}/#hook`;
const organization = {
  "@type": "Organization",
  "@id": organizationId,
  name: product.name,
  url: origin,
  logo: `${origin}/favicon.svg`,
};

const software = {
  "@type": "SoftwareApplication",
  "@id": productId,
  name: product.name,
  description: product.description,
  url: `${origin}/`,
  applicationCategory: "DeveloperApplication",
  operatingSystem: ["Windows", "macOS"],
  installUrl: storeLinks.chat,
  isAccessibleForFree: true,
  license: `${repository}/blob/main/LICENSE`,
  publisher: { "@id": organizationId },
  offers: {
    "@type": "Offer",
    name: "Hook desktop from source",
    description: product.desktopAccess,
    price: 0,
    priceCurrency: "USD",
    url: `${repository}#quick-start`,
  },
};

function socialTags(title: string, description: string, path: string) {
  const image = origin + social.image.path;
  return (
    <>
      <meta property="og:type" content="website" />
      <meta property="og:site_name" content={product.name} />
      <meta property="og:title" content={title} />
      <meta property="og:description" content={description} />
      <meta property="og:url" content={origin + path} />
      <meta property="og:image" content={image} />
      <meta property="og:image:type" content={social.image.type} />
      <meta property="og:image:width" content={String(social.image.width)} />
      <meta property="og:image:height" content={String(social.image.height)} />
      <meta property="og:image:alt" content={social.image.alt} />
      <meta name="twitter:card" content="summary_large_image" />
      <meta name="twitter:title" content={title} />
      <meta name="twitter:description" content={description} />
      <meta name="twitter:image" content={image} />
      <meta name="twitter:image:alt" content={social.image.alt} />
    </>
  );
}

function metadata(title: string, description: string, path: string, shareTitle = title, shareDescription = description) {
  return renderToStaticMarkup(
    <>
      <title>{title}</title>
      <meta name="description" content={description} />
      <link rel="canonical" href={origin + path} />
      {socialTags(shareTitle, shareDescription, path)}
    </>,
  );
}

function jsonLd(graph: object[]) {
  const data = JSON.stringify({ "@context": schema, "@graph": graph }).replaceAll("<", "\\u003c");
  return `<script type="application/ld+json">${data}</script>`;
}

export function renderHome(template: string, prerender = true) {
  const structuredData = jsonLd([
    organization,
    { "@type": "WebSite", "@id": `${origin}/#website`, name: product.name, url: origin, publisher: { "@id": organizationId } },
    software,
  ]);
  const html = template.replace("<!-- public-metadata -->", () => metadata(product.title, product.description, "/", social.title, social.description) + structuredData);
  if (!prerender) return html;
  return html.replace('<div id="root"></div>', () => `<div id="root">${renderToString(<Waitlist />)}</div>`);
}

export function renderWorkspace(template: string) {
  const data = jsonLd([
    organization,
    {
      "@type": "SoftwareApplication",
      "@id": `${origin}${workspacePath}#app`,
      name: workspace.name,
      description: workspace.description,
      url: origin + workspacePath,
      installUrl: storeLinks.workspace,
      applicationCategory: "BusinessApplication",
      operatingSystem: "Windows",
      publisher: { "@id": organizationId },
    },
  ]);
  return template
    .replace("<!-- public-metadata -->", () => metadata(workspace.name, workspace.description, workspacePath) + data)
    .replace('<div id="root"></div>', () => `<div id="root">${renderToString(<WorkspacePage />)}</div>`);
}

export function renderMobile(template: string) {
  return template
    .replace("<!-- public-metadata -->", () => metadata(`${mobile.title} · iOS and Android`, mobile.description, mobilePath))
    .replace('<div id="root"></div>', () => `<div id="root">${renderToString(<MobilePage />)}</div>`);
}

export function renderGuide(path: GuidePath) {
  const page = pages[path];
  const graph: object[] = [{
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Hook", item: `${origin}/` },
      { "@type": "ListItem", position: 2, name: page.title, item: origin + path },
    ],
  }];

  if (path === "/faq") graph.push({
    "@type": "FAQPage",
    url: origin + path,
    mainEntity: questions.map(({ question, answer }) => ({
      "@type": "Question",
      name: question,
      acceptedAnswer: { "@type": "Answer", text: answer },
    })),
  });
  if (path === "/getting-started") graph.push({
    "@type": "HowTo",
    name: page.title,
    description: page.description,
    url: origin + path,
    step: setupSteps.map((step) => ({ "@type": "HowToStep", ...step })),
  });
  if (path === "/pricing") graph.push(organization, software);

  return "<!doctype html>\n" + renderToStaticMarkup(
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${page.title} · Hook`}</title>
        <meta name="description" content={page.description} />
        <link rel="canonical" href={origin + path} />
        {socialTags(`${page.title} · Hook`, page.description, path)}
        <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
        <link rel="stylesheet" href="/legal.css" />
      </head>
      <body>
        <GuidePage path={path} />
      </body>
    </html>,
  ).replace("</head>", () => `${jsonLd(graph)}</head>`);
}

export function renderAuthorize(template: string) {
  return template.replace("<!-- public-metadata -->", '<title>Authorize a device · Hook</title><meta name="robots" content="noindex" />');
}

const entries = Object.entries(pages);

export function renderLlms() {
  return [
    "# Hook", "", `> ${product.description}`, "",
    product.desktopAccess, product.providerBilling, product.payments, "",
    "## Product", "",
    `- [Home](${origin}/): Try the Chat composer and explore Hook for mobile, Hook Workspace, and the upcoming Hook Browser.`,
    `- [${workspace.name}](${origin}${workspacePath}): ${workspace.description} Open it in the browser at ${workspaceWeb} or install the Windows app.`,
    `- [${mobile.title}](${origin}${mobilePath}): ${mobile.description}`,
    `- [${browser.name}](${origin}/#browser): Coming soon. ${browser.description}`,
    ...guidePaths.map((path) => `- [${pages[path].title}](${origin}${path}): ${pages[path].description}`),
    "", "## Install", "",
    `- [Hook Chat on Microsoft Store](${storeLinks.chat}).`,
    `- [Hook Workspace on Microsoft Store](${storeLinks.workspace}).`,
    `- [Hook for Android on Google Play](${storeLinks.android}). iOS is coming soon.`,
    `- Hook for Windows, in PowerShell: \`${installCommand}\``,
    `- ${workspace.name} for Windows, in PowerShell: \`${workspaceInstallCommand}\``,
    `- Both also open in a browser tab: [Hook](${chatWeb}) and [${workspace.name}](${workspaceWeb}).`,
    "", "## Source and policies", "",
    `- [Source code](${repository}): Inspect the source, read the license or follow the build instructions.`,
    ...entries.filter(([path]) => path === "/privacy" || path === "/terms")
      .map(([path, page]) => `- [${page.title}](${origin}${path}): ${page.description}`),
    "",
  ].join("\n");
}

export function renderSitemap() {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...["/", ...entries.map(([path]) => path)].map((path) => `  <url><loc>${origin}${path}</loc></url>`),
    "</urlset>", "",
  ].join("\n");
}

export { guidePaths };
