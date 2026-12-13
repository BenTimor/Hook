import releaseConfig from "../release.config.json";

export const origin = "https://hookcode.io";
export const repository = "https://github.com/BenTimor/Hook";
export const microsoftStore = `https://apps.microsoft.com/detail/${encodeURIComponent(releaseConfig.store.productId)}`;
export const workspacePath = "/workspace";
const workspaceStoreId = encodeURIComponent(releaseConfig.products.workspace.store.productId);

export const workspace = {
  name: "Hook Workspace",
  description: "Track tasks on boards, write shared docs, map milestones, and brainstorm with your team. Ask Hook about the work on your screen.",
  storeApp: `ms-windows-store://pdp/?productid=${workspaceStoreId}`,
  storeWeb: `https://apps.microsoft.com/detail/${workspaceStoreId}`,
};

export const product = {
  name: "Hook",
  title: "Hook · Open-source AI chat and coding agents",
  description: "Hook is an open-source app for AI chat and coding agents. Bring your own API key or connect a compatible local model server.",
  byokLead: "Bring your own API key (BYOK).",
  intro: "Open-source AI chat and coding agents with your provider or a local model.",
  license: "AGPL-3.0-only",
  desktopAccess: "Free to run on desktop without a Hook account.",
  providerBilling: "With bring your own key (BYOK), model requests go directly to the provider you configure. Any usage charges come from that provider.",
  payments: "Hook does not currently sell model usage or take payments. A Hook-managed payment service is planned for a later release.",
  sync: "You can use Hook on desktop without signing in. An eligible Hook account with cloud sync enabled can sync conversations and compatible model settings across devices.",
};

export const pages = {
  [workspacePath]: {
    title: workspace.name,
    description: workspace.description,
  },
  "/getting-started": {
    title: "Getting started",
    description: "Build Hook from source, connect an OpenAI-compatible model provider, and start a chat on desktop.",
  },
  "/pricing": {
    title: "Pricing",
    description: "Hook is free to build and run on desktop. Learn what your own model provider may charge and how payments work today.",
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
  { name: "Build Hook on your computer", text: "Follow the GitHub quick start for Windows or macOS." },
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
