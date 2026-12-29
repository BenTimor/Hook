export const origin = "https://hookcode.io";
export const discordInvite = "https://discord.gg/NEUgSVkKVk";
export const repository = "https://github.com/BenTimor/Hook";
// The one-line install commands the website shows. They run the scripts in
// public/, which read the release index and download the published installer —
// these remain available alongside each product's store listing.
export const installCommand = `irm ${origin}/install.ps1 | iex`;
export const workspaceInstallCommand = `irm ${origin}/install-workspace.ps1 | iex`;
export const storeLinks = {
  chat: "https://apps.microsoft.com/store/detail/9NX9J93HP25M?cid=DevShareMCLPCS",
  workspace: "https://apps.microsoft.com/store/detail/9P8M5Z8NPQNJ?cid=DevShareMCLPCS",
  android: "https://play.google.com/store/apps/details?id=app.hook.mobile&pli=1",
} as const;
export const workspacePath = "/workspace";
export const mobilePath = "/mobile";
export const mobile = {
  title: "Hook for mobile",
  description: "Pick up your Hook chats and Workspace projects on your phone. Available on Android, with iOS coming soon.",
};
export const browser = {
  name: "Hook Browser",
  description: "Research, compare information across tabs, and ask questions about the page you’re on.",
};

function webApp(publicUrl: string, port: number) {
  const local = import.meta.env.VITE_WAITLIST_WEB_ORIGIN as string | undefined;
  if (!local) return publicUrl;
  const url = new URL(local);
  url.port = String(port);
  return url.href;
}

export const chatWeb = webApp("https://chat.hookcode.io/", 1432);
export const workspaceWeb = webApp("https://workspace.hookcode.io/", 1431);

export const workspace = {
  name: "Hook Workspace",
  description: "Track tasks on boards, write shared docs, map milestones, and brainstorm with your team. Ask Hook about the work on your screen.",
};

export const product = {
  name: "Hook",
  title: "Hook · Open-source AI chat and coding agents",
  description: "Hook is an open-source app for AI chat and coding agents. Bring your own API key or connect a compatible local model server.",
  intro: "Hook is open source. Bring your own API key or connect a local model server.",
  license: "AGPL-3.0-only",
  desktopAccess: "Free to run on desktop without a Hook account.",
  providerBilling: "With bring your own key (BYOK), model requests go directly to the provider you configure. Any usage charges come from that provider.",
  payments: "Hook does not currently sell model usage or take payments. A Hook-managed payment service is planned for a later release.",
  sync: "You can use Hook on desktop without signing in. An eligible Hook account with cloud sync enabled can sync conversations and compatible model settings across devices.",
};

// The link-preview card every public page shares. The picture is rendered by
// scripts/build-og-image.mjs; keep title, description and alt in step with it.
export const social = {
  title: "Hook · One AI, every screen",
  description: "Open-source AI chat, coding and projects on desktop, web, phone and browser — one ecosystem, everything stays in sync.",
  image: {
    path: "/og-image.jpg",
    type: "image/jpeg",
    width: 1200,
    height: 630,
    alt: "Hook on desktop, web, phone and browser, connected through one sync: “One AI. Every screen.”",
  },
};

export const pages = {
  [mobilePath]: mobile,
  [workspacePath]: {
    title: workspace.name,
    description: workspace.description,
  },
  "/getting-started": {
    title: "Getting started",
    description: "Install Hook on Windows from Microsoft Store or with PowerShell, connect an OpenAI-compatible model provider, and start a chat on desktop.",
  },
  "/pricing": {
    title: "Pricing",
    description: "Hook is free to install, build and run on desktop. Learn what your own model provider may charge and how payments work today.",
  },
  "/faq": {
    title: "Frequently asked questions",
    description: "What Hook does, how it differs from a browser extension, when you need an account, and how model costs and sync work.",
  },
  "/privacy": {
    title: "Privacy",
    description: "What Hook stores locally, what can sync to your account, and what your configured model provider receives.",
  },
  "/terms": {
    title: "Terms",
    description: "Terms for using hookcode.io and Hook's early-access service.",
  },
} as const;

export const guidePaths = ["/getting-started", "/pricing", "/faq"] as const;
export type GuidePath = (typeof guidePaths)[number];

export const setupSteps = [
  { name: "Install Hook on your computer", text: `On Windows, get Hook Chat from Microsoft Store or run the install command in PowerShell: ${installCommand} — or follow the GitHub quick start to build it from source on Windows or macOS.` },
  { name: "Choose how to start", text: "In the desktop app, select “Continue without an account” to work locally, or sign in for account features." },
  { name: "Connect a model provider", text: "In Settings, open “Your model providers” and select “Add provider.” Enter your OpenAI-compatible endpoint and its API key if required." },
  { name: "Pick a model and start a chat", text: "Use the model picker in the composer. Check that the model supports tool calling if you want to use coding agents." },
];

export const questions = [
  {
    question: "What is Hook?",
    answer: product.description,
  },
  {
    question: "How is Hook different from an AI browser extension?",
    answer: "Hook is a standalone app with AI chat and coding agents. On desktop you can configure a model provider, chat outside the browser, and work with code in a local project folder.",
  },
  {
    question: "Which models can I use?",
    answer: "You can connect an OpenAI-compatible endpoint from a hosted provider or a local model server. Available models and features depend on the endpoint. Features such as coding agents also need a model and endpoint that support tool calling.",
  },
  {
    question: "Do I need an account, and what can sync?",
    answer: product.sync,
  },
  {
    question: "How much does Hook cost today?",
    answer: `${product.desktopAccess} ${product.providerBilling} ${product.payments}`,
  },
];