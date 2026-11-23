import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import { isFullscreen } from "./api.ts";
import { applyTheme, loadTheme } from "./theme.ts";
import "./styles.css";

applyTheme(loadTheme());
// On macOS the window has no title bar: the header makes room for the close, minimise and zoom buttons.
// Full screen hides them, and the room is given back.
if (navigator.userAgent.includes("Mac")) {
  const root = document.documentElement;
  const fit = () =>
    void isFullscreen()
      .then((full) => (root.dataset.platform = full ? "mac-fullscreen" : "mac"))
      .catch(() => {});
  root.dataset.platform = "mac";
  fit();
  window.addEventListener("resize", fit);
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
