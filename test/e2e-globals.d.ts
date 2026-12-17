// Globals that exist inside the Obsidian window, where e2e.js's page.evaluate() callbacks run.
import type { App } from "obsidian";

declare global {
  // Obsidian still defines window.app at runtime; its .d.ts no longer declares it.
  var app: App & { [key: string]: any };
  interface Window { app: App & { [key: string]: any }; __pksTheme?: string[]; __pksTheme2?: string[]; }
  // e2e callbacks query elements by selector; inside Obsidian they are always HTML elements.
  interface Element { dataset: DOMStringMap; click(): void; blur(): void; value?: string; }
}
export {};
