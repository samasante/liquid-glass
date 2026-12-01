import React, { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { Playground } from "./views/Playground";
import { useView } from "./router";

const Examples = lazy(() =>
  import("./views/Examples").then((m) => ({ default: m.Examples })),
);
const Docs = lazy(() =>
  import("./views/Docs").then((m) => ({ default: m.Docs })),
);

// Client-side ?view= router (see ./router) — nav swaps the view in place, no
// full-page reload. Default is the playground (the main page).
const App: React.FC = () => {
  const view = useView();
  switch (view) {
    case "examples":
      return <Examples />;
    case "docs":
      return <Docs />;
    case "playground":
    default:
      return <Playground />;
  }
};

createRoot(document.getElementById("root")!).render(
  <Suspense fallback={<p role="status">Loading…</p>}>
    <App />
  </Suspense>,
);
