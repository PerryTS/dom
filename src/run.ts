/**
 * Import this module last in the entry module, after the page's own modules:
 *
 *   import "./setup.ts";          // configure()
 *   import "@perryts/dom";        // the browser globals
 *   import "./game.js";           // the page's code
 *   import "@perryts/dom/run";    // load events, then the window runs (this import does not return)
 */
import { startPage } from "./index.ts";

startPage();
