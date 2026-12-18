/**
 * Makes the window's view and the GPU device, first of everything (index.ts imports this before
 * the rest), so the page's size (innerWidth, a full-window canvas's clientWidth) and the device
 * are known while the page installs. The window itself shows after the page's modules ran.
 */
import { config } from "./config.ts";
import { openWindow } from "./frame.ts";

const c = config();
openWindow(c.width, c.height, c.title);
