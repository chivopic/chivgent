/// <reference path="./css.d.ts" />
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "../app/App.js";
import { applyTheme, readInitialTheme } from "../app/theme.js";
import "./styles.css";

// Apply persisted theme synchronously before first render to avoid theme flash.
applyTheme(readInitialTheme());

const root = document.getElementById("root");
if (root === null) {
  throw new Error("Missing #root.");
}
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
