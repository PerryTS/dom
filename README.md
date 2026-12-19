# @perryts/dom

A browser for web games, natively under [Perry](https://github.com/PerryTS/perry).
A game's own `index.html`, CSS and scripts run unchanged.

It provides:
- the DOM, HTML parsing and CSS layout
- events from the keyboard and mouse
- `<canvas>` with 2D and WebGL 2
- Web Audio and `<audio>`
- `fetch` for the game's files
- `localStorage` that persists

The window comes from perry/ui and sound from perry/audio. Everything is drawn
with WebGPU through [@perryts/webgpu](https://github.com/PerryTS/webgpu) and
[@perryts/webgl2](https://github.com/PerryTS/webgl2).

Built from Bloom Engine's web layer (MIT, see `LICENSE.bloom`).

## Use

Configure it in a module of its own, which the entry imports first:

```ts
// setup.ts
import { configure } from "@perryts/dom/config";
configure({ app: "mygame", title: "My Game", width: 1280, height: 800,
  root: new URL("./web/", import.meta.url).pathname });   // where index.html is

// main.ts
import "./setup.ts";
import "@perryts/dom";
import "./web/src/game.js";      // the game, unchanged
import "@perryts/dom/run";       // last: the load events, then the window runs (it does not return)
```

`@perryts/dom/run` must be the last import: the window's run loop starts there and never
returns. Without it, the program stops at startup with an error that says so.

```json
"perry": { "allow": { "nativeLibrary": ["@perryts/webgpu"] } }
```

- **Scripted runs:** for tests and screenshots, set
  `PERRY_DOM_SCRIPT="30 shot /tmp/frame.png; 34 quit"`. Each step runs at a
  frame number. `shot` writes the frame as a PNG.
- **Test page:** see `examples/hello`.

## What it draws

- **Page:** backgrounds, borders and radii, shadows, transforms, opacity,
  overflow clipping, images (PNG and JPEG), and canvases where their boxes are.
- **Text:** the system's fonts are matched as Chrome does on macOS, and
  rasterized by its own TrueType/CFF reader (`src/text/ttf.ts`).
- **2D canvas:** paths, gradients, clips, transforms, shadows, composite
  operations, `drawImage`, and `fillText`/`strokeText` from glyph outlines.

## Not there yet

- Pointer lock, mouse wheel, `navigator.gpu`.
- A WebGL canvas as an image source (throws).
- Text shaping: no ligatures.
- Variable fonts draw their default instance.
- GIF and WebP images (throw).
- Audio filters, reverb and compression pass the sound through unchanged.

Phones, tablets and TVs are not supported yet. The page is laid out for a
desktop window.

## License

MIT; parts from Bloom Engine are MIT (`LICENSE.bloom`).
