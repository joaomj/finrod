import { build } from "esbuild";
import { rm } from "node:fs/promises";

await rm("dist", { recursive: true, force: true });
const node = { bundle: true, platform: "node", format: "esm", target: "node22", packages: "external" };
await Promise.all([
  build({ ...node, entryPoints: ["server/main.ts"], loader: { ".md": "text" }, outfile: "dist/server/main.js" }),
  build({ ...node, entryPoints: ["gateway/main.ts"], outfile: "dist/gateway/main.js" }),
]);
