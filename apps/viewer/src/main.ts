import { Schema } from "effect";
import { createViewer } from "../web.ts";
import { ViewerPortInUse } from "./port.ts";

const Manifest = Schema.Array(
  Schema.Struct({
    path: Schema.String,
    file: Schema.String,
    contentType: Schema.String,
  })
);

const port = (value: string | undefined, fallback: number) => {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) throw new Error("Invalid port");
  return parsed;
};

const start = async () => {
  const directory = new URL(
    import.meta.file.endsWith(".ts") ? "../../../dist/viewer/public/" : "./public/",
    import.meta.url
  );
  const manifest = Schema.decodeUnknownSync(Manifest)(
    await Bun.file(new URL("manifest.json", directory)).json()
  );
  const assets = new Map<string, { body: Uint8Array; contentType: string }>();
  for (const entry of manifest) {
    if (
      !/^\/[A-Za-z0-9_.\/-]*$/.test(entry.path) ||
      entry.path.includes("..") ||
      !/^[A-Za-z0-9_.-]+$/.test(entry.file)
    ) {
      throw new Error("Invalid asset manifest");
    }
    assets.set(entry.path, {
      body: new Uint8Array(await Bun.file(new URL(entry.file, directory)).arrayBuffer()),
      contentType: entry.contentType,
    });
  }
  const viewer = await createViewer({
    port: port(process.env.AGENT_BUS_VIEWER_PORT, 4317),
    busPort: port(process.env.AGENT_BUS_PORT, 8096),
    assets,
  });
  console.log(`Agent Bus viewer: ${viewer.url.href}`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void viewer.close().catch(() => {
        console.error("Viewer cleanup failed.");
        process.exitCode = 1;
      });
    });
  }
};

start().catch((error: unknown) => {
  console.error(
    error instanceof ViewerPortInUse
      ? `Viewer port ${error.port} is already in use on 127.0.0.1, 0.0.0.0 or [::]. Choose an unused port with AGENT_BUS_VIEWER_PORT.`
      : "Viewer could not start. Build the viewer and check its local ports."
  );
  process.exitCode = 1;
});
