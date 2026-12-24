import { startApp } from "./src/ota/preview-entry";

// A require, not an import: a preview that steps aside for the built-in JS must not load the rest of
// itself (src/ota/preview-start.ts).
startApp(() => {
  // oxlint-disable-next-line import/no-unassigned-import -- Loading it starts the app.
  require("./src/app-entry");
});
