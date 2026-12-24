import { requireBoundaryGraph } from "@habitat-ai/cli/nx-check";
import nxPlugin from "@nx/eslint-plugin";
import tsParser from "@typescript-eslint/parser";

// Nx matches allow entries as regular expressions. Anchor both ends so an
// approved module cannot be used as a prefix for another import.
function boundaries(files, ...imports) {
  const allow = imports.map((pattern) => `^(?:${pattern.source})$`);
  return {
    files,
    rules: {
      "@nx/enforce-module-boundaries": [
        "error",
        { allow, depConstraints: [], enforceBuildableLibDependency: false },
      ],
    },
  };
}

const parent = /\.\.\/\.\.\/(?:contract|runtime)\.ts/;
export default [
  requireBoundaryGraph(),
  {
    ignores: ["**/dist/**", ".repos/**", ".nx/**", ".fluree/**", ".agents/**", ".claude/skills/**"],
  },
  ...nxPlugin.configs["flat/base"],
  {
    files: ["**/*.{ts,tsx,cts,mts}"],
    languageOptions: { parser: tsParser },
  },
  boundaries(["**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}"]),

  // Each nested provider realizes its own resource. The apps compose plugin entry points.
  boundaries(["resources/*/providers/*/*.ts"], parent),
  boundaries(
    ["resources/installation/providers/files/*.ts"],
    parent,
    /\.\.\/\.\.\/private-record\.ts/
  ),
  boundaries(["resources/store/providers/fluree/*.ts"], parent, /\.\.\/\.\.\/observation\.ts/),
  boundaries(
    ["apps/agent-bus/{agent-bus.app,runtime/processes,src/local-host}.ts"],
    /(?:\.\.\/){2,3}plugins\/server\/(?:local\/reconcile|mcp\/bus)\/src\/index\.ts/
  ),
  boundaries(
    ["apps/viewer/{viewer.app,web}.ts"],
    /(?:\.\.\/){2}plugins\/(?:server\/internal|web\/app)\/viewer\/src\/index\.ts/
  ),
  boundaries(
    ["packages/protocol/src/guidance.ts"],
    /(?:\.\.\/){3}plugin\/skills\/agent-bus\/(?:SKILL|references\/[a-z-]+)\.md/
  ),

  // Retire these exact links as BUS-78 moves the executable, peer and viewer.
  boundaries(["src/bin.ts"], /@agent-bus\/app\/(?:cli|serve|hooks)/),
  boundaries(["src/private-web/{main,service}.ts"], /@agent-bus\/private-peer\/server/),
  boundaries(
    ["apps/private-peer/src/host.ts"],
    /(?:\.\.\/){3}src\/private-web\/(?:identity|peer)\.ts/
  ),
  boundaries(["resources/identity/contract.ts"], /(?:\.\.\/){2}src\/private-web\/identity\.ts/),
  boundaries(["resources/forwarding/contract.ts"], /(?:\.\.\/){2}src\/private-web\/peer\.ts/),
  boundaries(
    ["resources/forwarding/providers/loopback/index.ts"],
    parent,
    /(?:\.\.\/){4}src\/private-web\/peer\.ts/
  ),
  boundaries(
    ["resources/watches/contract.ts"],
    /(?:\.\.\/){2}src\/private-web\/watch-authority\.ts/
  ),
  boundaries(
    ["resources/watches/providers/sqlite/index.ts"],
    parent,
    /(?:\.\.\/){4}src\/private-web\/watch-authority\.ts/
  ),
  boundaries(
    ["apps/viewer/src/host.ts"],
    /(?:\.\.\/){3}viewer\/(?:server\/port|shared\/limits)\.ts/
  ),
  boundaries(["viewer/server/main.ts"], /(?:\.\.\/){2}apps\/viewer\/web\.ts/),
  boundaries(
    ["services/viewer/src/service/**/*.ts"],
    /(?:\.\.\/){7,8}viewer\/shared\/(?:public|validation)\.ts/
  ),

  // Repository-level fixtures exercise internals without adding public exports.
  boundaries(
    ["test/*.ts"],
    /\.\.\/(?:apps|plugins|resources|services)\/[\w/-]+(?:\.ts)?/,
    /@agent-bus\/(?:app\/(?:ledger|server)|private-peer\/server)/
  ),
  boundaries(
    ["scripts/qualify-*.ts", "scripts/fixtures/*.ts", "tools/retired-r1/handoff.ts"],
    /@agent-bus\/app\/ledger/,
    /(?:\.\.\/){1,2}services\/bus\/src\/service\/[\w/-]+\.ts/,
    /(?:\.\.\/){2}resources\/(?:installation\/providers\/files\/identity|native\/providers\/codex\/connections)\.ts/
  ),
  boundaries(
    ["scripts/qualify-private-peer.ts"],
    /@agent-bus\/app\/ledger/,
    /@agent-bus\/private-peer\/server/
  ),
  boundaries(
    ["stories/*.{ts,tsx}"],
    /\.\.\/services\/viewer\/src\/service\/modules\/observations\/model\/policy\/projection\.ts/
  ),
];
