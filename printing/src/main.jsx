import React from "react";
import { createRoot } from "react-dom/client";
import { PrintingAccess } from "./PrintingAccess.jsx";
import "./styles.css";
import "./printing-theme.css";
import "./printing-wallpaper.css";
import "./printing-desk.css";

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <PrintingAccess />
  </React.StrictMode>,
);
