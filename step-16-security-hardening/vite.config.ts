import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// How `cf dev`, `cf build` and `cf deploy` bundle the Worker. The plugin reads
// everything about the Worker from cloudflare.config.ts. (The widgets have a
// Vite build of their own, in scripts/build-widgets.ts, which ignores this
// file.)
export default defineConfig({
  plugins: [cloudflare()],
});
