import React, { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { CloudAuthGate } from "./CloudAuth";
import { installManagerSessionFetch } from "./managerSession";
import { PageErrorBoundary, trackPageLoadErrors } from "./PageErrorBoundary";
import "./styles.css";

installManagerSessionFetch();
trackPageLoadErrors();

const ReturnsApp = lazy(() => import("./returns/ReturnsApp.jsx"));
const returns = /^\/returns(?:\/scan)?\/?$/u.test(location.pathname);

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <PageErrorBoundary title={returns ? "Не удалось открыть возвраты" : "Не удалось открыть RITM"}>
      {returns ? (
        <Suspense fallback={<div className="ritm-auth-screen" role="status">Открываем возвраты…</div>}>
          <ReturnsApp />
        </Suspense>
      ) : <CloudAuthGate><App /></CloudAuthGate>}
    </PageErrorBoundary>
  </React.StrictMode>,
);
