import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";
import "./mac.css";
import { initPlatform } from "./lib/platform";

initPlatform();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
