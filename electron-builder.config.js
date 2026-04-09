const path = require("path");
const fs = require("fs");

// --- afterPack: strip bloat from the asar archive ---
// electron-builder v26 has a bug where the `files` config (negation-only,
// positive whitelist, AND FileSet with filter) is only applied to
// nodeModuleFilePatterns (node_modules filtering), NOT to the app directory
// walker (firstOrDefaultFilePatterns). Even the built-in default exclusions
// (e.g. !**/{.git,...}) don't work — .git ends up in the asar.
//
// Workaround: afterPack runs after the asar is packed. We extract it, keep
// ONLY what the app needs at runtime (whitelist), and repack.
const KEEP_ENTRIES = new Set([
  "package.json",
  "index.html",
  "dist",         // Vite-bundled renderer output
  "electron",     // tsup-compiled main/preload (electron/dist/)
  "node_modules", // production dependencies (already filtered by electron-builder)
]);

async function afterPackHook(context) {
  const resourcesDir = ["darwin", "mas"].includes(context.electronPlatformName)
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources")
    : path.join(context.appOutDir, "resources");

  const asarPath = path.join(resourcesDir, "app.asar");
  if (!fs.existsSync(asarPath)) return;

  // @electron/asar is a transitive dep of electron-builder, always available
  const asar = require("@electron/asar");
  const tmpDir = path.join(resourcesDir, "_asar_tmp");

  console.log("  \u2022 afterPack: extracting asar to strip bloat...");
  asar.extractAll(asarPath, tmpDir);

  // Remove everything not in the whitelist
  const entries = fs.readdirSync(tmpDir);
  for (const entry of entries) {
    if (!KEEP_ENTRIES.has(entry)) {
      fs.rmSync(path.join(tmpDir, entry), { recursive: true, force: true });
    }
  }

  // Inside electron/, keep only dist/ (compiled JS), remove src/ and other dev files
  const electronDir = path.join(tmpDir, "electron");
  if (fs.existsSync(electronDir)) {
    for (const sub of fs.readdirSync(electronDir)) {
      if (sub !== "dist") {
        fs.rmSync(path.join(electronDir, sub), { recursive: true, force: true });
      }
    }
  }

  console.log("  \u2022 afterPack: repacking asar...");
  fs.rmSync(asarPath, { force: true });
  await asar.createPackage(tmpDir, asarPath);
  fs.rmSync(tmpDir, { recursive: true, force: true });

  // Log final size for visibility
  const finalSize = fs.statSync(asarPath).size;
  const mb = (finalSize / 1024 / 1024).toFixed(1);
  console.log(`  \u2022 afterPack: asar cleaned \u2014 ${mb} MB`);
}

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: "com.harnss.app",
  productName: "Harnss",

  directories: {
    output: "release/${version}",
    buildResources: "build",
  },

  // --- Files to include in the app ---
  // NOTE: Due to electron-builder v26 bug, these patterns only affect
  // nodeModuleFilePatterns (node_modules filtering). App directory exclusions
  // are handled by the afterPack hook above which strips bloat from the asar.
  files: [
    // Test + spec directories (many packages ship test fixtures)
    "!**/{test,tests,__tests__,__mocks__,spec,specs,example,examples,sample,samples,demo,demos,fixtures}/**",
    // TypeScript declaration files and sourcemaps
    "!**/*.d.ts",
    "!**/*.d.cts",
    "!**/*.d.mts",
    "!**/*.map",
    // Documentation and metadata files that ship inside node_modules
    "!**/*.md",
    "!**/*.markdown",
    "!**/{README,readme,Readme}*",
    "!**/{CHANGELOG,changelog,Changelog}*",
    "!**/{HISTORY,history}*",
    "!**/{AUTHORS,authors}*",
    "!**/{CONTRIBUTORS,contributors}*",
    "!**/{CONTRIBUTING,contributing}*",
    "!**/{LICENSE,license,LICENCE,licence}*",
    "!**/{NOTICE,notice}*",
    "!**/{TODO,todo}*",
    // VCS and editor metadata
    "!**/.github/**",
    "!**/.gitlab/**",
    "!**/.vscode/**",
    "!**/.idea/**",
    "!**/.editorconfig",
    "!**/.eslintrc*",
    "!**/.prettierrc*",
    "!**/.npmrc",
    "!**/.nvmrc",
    "!**/.travis.yml",
    "!**/.circleci/**",
    // Dev-only docs inside deps
    "!**/docs/**",
    "!**/doc/**",
    "!**/man/**",
    // TypeScript source copies that ship alongside compiled JS
    "!**/*.ts",
    "!**/*.tsx",
    "!**/src/**/*.ts",
    "!**/src/**/*.tsx",
  ],

  // --- ASAR packing ---
  asar: true,
  asarUnpack: [
    // node-pty was removed in Plan B's TCP rewire (91e9be0)
    // electron-liquid-glass is now an optional darwin-only dep and
    // will only be present inside .app bundles, where electron-builder's
    // default .node file handling already unpacks it.
    "node_modules/@anthropic-ai/claude-agent-sdk/cli.js",
    "node_modules/@anthropic-ai/claude-agent-sdk/*.wasm",
    "node_modules/@anthropic-ai/claude-agent-sdk/vendor/**",
    "node_modules/@anthropic-ai/claude-agent-sdk/manifest*.json",
  ],

  // Disabled 2026-04-09 for Phase 4.0b: with node-pty removed we have no
  // native modules to rebuild on any platform. Keeping npmRebuild: true
  // was causing electron-builder's @electron/rebuild step to try compiling
  // electron-liquid-glass (macOS-only, includes Objective-C++ via
  // `objc/runtime.h`) on Windows cross-compile, failing with MSBuild
  // error C1083. The root-level postinstall script already uses
  // `--ignore electron-liquid-glass` but that flag doesn't match
  // pnpm's URL-installed package path (`electron-liquid-glass@https_...`),
  // so it got hit here again. False is correct: nothing left to rebuild.
  npmRebuild: false,
  nodeGypRebuild: false,
  includePdb: false,

  // Electron ships pak locale files for ~50 languages by default
  // (50-150 MB of .pak files). Harnss's UI is English-only with
  // some Dutch copy, so we ship en-US + nl and rely on Electron's
  // automatic en-US fallback for every other locale the user's
  // system might request. No user-visible impact; significant size
  // reduction in the packaged NSIS installer.
  electronLanguages: ["en-US", "nl"],

  afterPack: afterPackHook,

  // --- macOS ---
  mac: {
    target: ["dmg", "zip"],
    category: "public.app-category.developer-tools",
    icon: "build/icon.icon",
    darkModeSupport: true,
    hardenedRuntime: true,
    gatekeeperAssess: false,
    entitlements: "build/entitlements.mac.plist",
    entitlementsInherit: "build/entitlements.mac.plist",
    extendInfo: {
      NSMicrophoneUsageDescription: "Harnss uses the microphone for voice dictation to transcribe speech into text.",
    },
  },

  dmg: {
    icon: "build/icon.icns",
    contents: [
      { x: 130, y: 220 },
      { x: 410, y: 220, type: "link", path: "/Applications" },
    ],
    window: { width: 540, height: 380 },
  },

  // --- Windows ---
  win: {
    target: [{ target: "nsis", arch: ["x64", "arm64"] }],
    icon: "build/icon.ico",
    files: [
      "!node_modules/electron-liquid-glass/**",
      "!node_modules/@anthropic-ai/claude-agent-sdk/vendor/ripgrep/arm64-darwin/**",
      "!node_modules/@anthropic-ai/claude-agent-sdk/vendor/ripgrep/x64-darwin/**",
      "!node_modules/@anthropic-ai/claude-agent-sdk/vendor/ripgrep/arm64-linux/**",
      "!node_modules/@anthropic-ai/claude-agent-sdk/vendor/ripgrep/x64-linux/**",
      "!node_modules/node-pty/prebuilds/darwin-*/**",
      "!node_modules/node-pty/prebuilds/linux-*/**",
    ],
  },

  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    perMachine: false,
    deleteAppDataOnUninstall: false,
    // Include arch in filename so x64 and arm64 installers don't collide
    artifactName: "${productName}-Setup-${version}-${arch}.${ext}",
  },

  // --- Linux ---
  linux: {
    target: [
      { target: "AppImage" },
      { target: "deb" },
    ],
    category: "Development",
    icon: "build/icon.png",
    files: [
      "!node_modules/electron-liquid-glass/**",
      "!node_modules/@anthropic-ai/claude-agent-sdk/vendor/ripgrep/arm64-darwin/**",
      "!node_modules/@anthropic-ai/claude-agent-sdk/vendor/ripgrep/x64-darwin/**",
      "!node_modules/@anthropic-ai/claude-agent-sdk/vendor/ripgrep/arm64-win32/**",
      "!node_modules/@anthropic-ai/claude-agent-sdk/vendor/ripgrep/x64-win32/**",
      "!node_modules/node-pty/prebuilds/darwin-*/**",
      "!node_modules/node-pty/prebuilds/win32-*/**",
    ],
  },

  deb: {
    depends: ["libnotify4", "libsecret-1-0"],
  },

  // --- Auto-update ---
  // Phase 4.1 privacy strip: publish block removed. Without a publish
  // provider electron-builder produces artifacts locally and never
  // probes GitHub Releases (or anything else) for updates.
  publish: null,

  afterSign: "scripts/notarize.js",
};
