import { configure } from "@perryts/dom/config";
configure({ app: "dom-hello", title: "dom hello", width: 900, height: 600, root: new URL("./web/", import.meta.url).pathname });
