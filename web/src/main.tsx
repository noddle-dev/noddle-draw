import { ensureFonts } from "./shared/fonts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles/tokens.css";
import "./styles/properties.css";
import "./styles/templates.css";
import "./styles/collab-live.css";
import "./styles/generate.css";
import "./styles/editor-chrome.css";
import "./styles/ink-replay.css";
import "./styles/xray.css";

const root = document.getElementById("root");
if (!root) throw new Error("#root not found");

void ensureFonts().catch(() => {}).finally(() => createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
));
