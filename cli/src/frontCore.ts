/**
 * The parts of front-core a node process can load: its `headless` entry, which reaches no React, image
 * or OPFS code. The package's root barrel also exports React contexts and hooks, and the web's logo images.
 */
export * from "@obsidion/front-core/headless";
