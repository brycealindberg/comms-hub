import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "@/App";
import { TooltipProvider } from "@/components/ui/tooltip";
import { applyTheme, resolveInitialTheme } from "@/lib/theme";

import "./index.css";

applyTheme(resolveInitialTheme());

const root = document.getElementById("root");
if (!root) throw new Error("#root element missing from index.html");

createRoot(root).render(
  <StrictMode>
    <TooltipProvider>
      <App />
    </TooltipProvider>
  </StrictMode>,
);
