import { guidePaths, pages, product, questions, repository, setupSteps, storeLinks, type GuidePath } from "./publicContent";

function GettingStarted() {
  return (
    <>
      <p><a href={storeLinks.chat} target="_blank" rel="noopener noreferrer">Get Hook Chat from Microsoft Store</a>, or use the PowerShell command below.</p>
      <ol className="guide-steps">
        {setupSteps.map(({ name, text }) => (
          <li key={name}><strong>{name}.</strong> {text}</li>
        ))}
      </ol>
      <p><a href={`${repository}#quick-start`}>Open the GitHub quick start</a></p>
      <p>{product.sync}</p>
    </>
  );
}

function Pricing() {
  return (
    <>
      <section className="guide-section" aria-labelledby="desktop-cost">
        <h2 id="desktop-cost">Hook on desktop</h2>
        <p>{product.desktopAccess} The source is available under the {product.license} license.</p>
        <a href={`${repository}#quick-start`}>Build Hook from source</a>
      </section>
      <section className="guide-section" aria-labelledby="model-cost">
        <h2 id="model-cost">Model usage</h2>
        <p>{product.providerBilling} You can also connect a compatible local model server that you run yourself.</p>
        <a href="/getting-started">Connect your model provider</a>
      </section>
      <section className="guide-section" aria-labelledby="managed-payments">
        <h2 id="managed-payments">Hook-managed payments</h2>
        <p>{product.payments}</p>
      </section>
    </>
  );
}

function Faq() {
  return questions.map(({ question, answer }) => (
    <section className="guide-section" key={question}>
      <h2>{question}</h2>
      <p>{answer}</p>
    </section>
  ));
}

const guideContent = {
  "/getting-started": GettingStarted,
  "/pricing": Pricing,
  "/faq": Faq,
};

export function GuidePage({ path }: { path: GuidePath }) {
  const page = pages[path];
  const Content = guideContent[path];

  return (
    <main className="page public-guide">
      <nav className="top" aria-label="Breadcrumb">
        <a className="wordmark" href="/">Hook</a>
        <span aria-current="page">{page.title}</span>
      </nav>
      <h1>{page.title}</h1>
      <p className="guide-intro">{page.description}</p>
      <Content />
      <footer>
        <nav aria-label="Explore Hook">
          {guidePaths.filter((link) => link !== path).map((link) => (
            <a key={link} href={link}>{pages[link].title}</a>
          ))}
          <a href="/privacy">Privacy</a>
          <a href="/terms">Terms</a>
          <a href={repository} target="_blank" rel="noopener noreferrer">GitHub</a>
        </nav>
      </footer>
    </main>
  );
}
