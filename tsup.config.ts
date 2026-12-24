import { defineConfig } from "tsup";

export default defineConfig({
    // `index` is the library; `cli` is the `@tilua/compiler` binary; `worker`
    // is a thread of a build, which `parallel.ts` starts by its path.
    entry: ["src/index.ts", "src/cli.ts", "src/worker.ts"],
    format: ["esm", "cjs"],
    dts: true,
    clean: true,
    sourcemap: false,
    target: "node18",
    platform: "node",
    shims: true,
});
