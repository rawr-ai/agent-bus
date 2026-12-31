import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The caller owns the private temporary directory and removes it in finally. */
export function installStationIdentity(root: string, dnsName = "bus-authority.test"): void {
  const cert = join(root, "authority.pem");
  const key = join(root, "authority.key");
  for (const path of [cert, key]) writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  const generated = Bun.spawnSync(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      `/CN=${dnsName}`,
      "-addext",
      `subjectAltName=DNS:${dnsName}`,
      "-addext",
      "basicConstraints=critical,CA:FALSE",
      "-addext",
      "extendedKeyUsage=serverAuth",
    ],
    { stdout: "ignore", stderr: "ignore", timeout: 5000 }
  );
  if (!generated.success) throw new Error("Could not create the disposable station authority.");
  for (const path of [cert, key]) chmodSync(path, 0o600);
}
