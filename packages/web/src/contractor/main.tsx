import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { CSPProvider } from "@base-ui/react/csp-provider";

import { TooltipProvider } from "@/components/ui/tooltip";
import { applyTheme, resolveInitialTheme } from "@/lib/theme";

import { App } from "./App";
import { HttpContractorClient, type ContractorClient } from "./client";
import "./contractor.css";

applyTheme(resolveInitialTheme());

const root = document.getElementById("root");
if (!root) throw new Error("#root element missing from contractor.html");

const isOn = (name: string) => new URLSearchParams(window.location.search).get(name) === "1";
// The demo and its data exist only on the dev server. A build leaves the import out.
const demo = import.meta.env.DEV && isOn("demo");
const client: ContractorClient = import.meta.env.DEV && demo
  ? new (await import("./demo")).DemoContractorClient(undefined, isOn("send") || isOn("ai"), isOn("ai"))
  : new HttpContractorClient();

createRoot(root).render(
  <StrictMode>
    {/* The page may not use <style> elements, so contractor.css has the styles that Base UI would add. */}
    <CSPProvider disableStyleElements>
      <TooltipProvider>
        <App client={client} demo={demo} />
      </TooltipProvider>
    </CSPProvider>
  </StrictMode>,
);
