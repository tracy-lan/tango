// Standalone build: bundles the React app with Bun + Tailwind into
// dist/ as plain static files (relative asset paths, so it works on
// GitHub Pages project sites like /tango/ as well as a custom domain).
import tailwind from "bun-plugin-tailwind";
import { cp, mkdir, rm } from "node:fs/promises";

const watch = process.argv.includes("--watch");

async function build() {
  await rm("dist", { recursive: true, force: true });
  await mkdir("dist/assets", { recursive: true });
  const result = await Bun.build({
    entrypoints: ["./src/main.tsx"],
    outdir: "./dist/assets",
    naming: { entry: "[name]-[hash].[ext]", chunk: "[name]-[hash].js", asset: "[name]-[hash].[ext]" },
    splitting: true,
    minify: true,
    target: "browser",
    define: {
      "process.env.NODE_ENV": '"production"',
      // Supabase login/sync config, baked in at build time from the
      // environment (Vercel env vars, or a local .env — Bun loads it
      // automatically). Empty when unset: the app then runs purely
      // local with login disabled. The anon key is public by design
      // (RLS protects the data); never inject the service_role key.
      "import.meta.env.VITE_SUPABASE_URL": JSON.stringify(
        process.env.VITE_SUPABASE_URL ?? "",
      ),
      "import.meta.env.VITE_SUPABASE_ANON_KEY": JSON.stringify(
        process.env.VITE_SUPABASE_ANON_KEY ?? "",
      ),
    },
    plugins: [tailwind],
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  // Point index.html at the hashed entry JS/CSS Bun emitted.
  const js = result.outputs.find((o) => o.kind === "entry-point" && o.path.endsWith(".js"));
  const css = result.outputs.find((o) => o.path.endsWith(".css"));
  const { readFile, writeFile } = await import("node:fs/promises");
  let html = await readFile("index.html", "utf8");
  html = html
    .replace("./assets/main.js", `./assets/${js.path.split("/").pop()}`)
    .replace("./assets/main.css", `./assets/${css.path.split("/").pop()}`);
  await writeFile("dist/index.html", html);
  await cp("public/icon.svg", "dist/icon.svg");
  await cp("public/icon.png", "dist/icon.png");
  // GitHub Pages: stop Jekyll from swallowing files/dirs starting with _.
  await Bun.write("dist/.nojekyll", "");
  for (const out of result.outputs) {
    console.log(`${out.path}  ${(out.size / 1024).toFixed(1)} KiB`);
  }
  console.log(
    process.env.VITE_SUPABASE_URL && process.env.VITE_SUPABASE_ANON_KEY
      ? "Supabase sync: configured (login enabled)"
      : "Supabase sync: not configured (local-only build)",
  );
}

await build();
if (watch) {
  const { watch: fsWatch } = await import("node:fs");
  console.log("watching src/ and index.html …");
  let timer;
  const rebuild = () => {
    clearTimeout(timer);
    timer = setTimeout(() => build().catch(console.error), 150);
  };
  fsWatch("src", { recursive: true }, rebuild);
  fsWatch("index.html", rebuild);
}
