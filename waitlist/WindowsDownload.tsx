import { InstallCommand } from "./InstallCommand";
import { StoreLink } from "./StoreLink";
import { storeLinks } from "./publicContent";

export function WindowsDownload({ product, command }: {
  product: "chat" | "workspace";
  command: string;
}) {
  const name = product === "chat" ? "Hook Chat" : "Hook Workspace";
  return (
    <div className="windows-download">
      <StoreLink store="microsoft" href={storeLinks[product]} product={name} />
      <div className="windows-download-alternative">
        <p className="windows-download-label">Or install with PowerShell</p>
        <InstallCommand command={command} hint="" />
      </div>
    </div>
  );
}
