// The configuration first (imports run in order, before this module's own code), then the browser, then the
// page, then the window runs (last: it does not return).
import "./setup.ts";
import "@perryts/dom";
import "./page.js";
import "@perryts/dom/run";
