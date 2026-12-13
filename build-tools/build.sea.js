// builds the single executable (VMWV.exe) from _build/app.js with the
// official Node.js runtime pinned in package.json (engines.runtime)
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const pkg = require("../package.json");

const root = path.resolve(__dirname, "..");
const cache = path.join(__dirname, ".cache");
const version = `v${pkg.runtime.node}`;
const zipName = `node-${version}-win-x64.zip`;
const zipPath = path.join(cache, zipName);
const nodeExe = path.join(cache, `node-${version}-win-x64`, "node.exe");
const outDir = path.join(root, "_dist", pkg.name, "required");
const outExe = path.join(outDir, pkg.binaryName);

const download = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
};

const ensureRuntime = async () => {
  if (fs.existsSync(nodeExe)) return;
  fs.mkdirSync(cache, { recursive: true });
  const base = `https://nodejs.org/dist/${version}`;
  const sums = (await download(`${base}/SHASUMS256.txt`)).toString();
  const expected = sums
    .split("\n")
    .find((l) => l.endsWith(`  ${zipName}`))
    ?.split(" ")[0];
  if (!expected) throw new Error(`no checksum for ${zipName}`);
  const zip = await download(`${base}/${zipName}`);
  const actual = crypto.createHash("sha256").update(zip).digest("hex");
  if (actual !== expected) throw new Error(`checksum mismatch for ${zipName}`);
  fs.writeFileSync(zipPath, zip);
  const tar = path.join(process.env.SystemRoot, "System32", "tar.exe");
  execFileSync(tar, ["-xf", zipPath, "-C", cache, `node-${version}-win-x64/node.exe`]);
};

const main = async () => {
  await ensureRuntime();
  fs.mkdirSync(outDir, { recursive: true });

  // icon and version info go on the base runtime before the app is injected
  const base = path.join(cache, `base-${version}.exe`);
  fs.copyFileSync(nodeExe, base);
  const rcedit = path.join(root, "node_modules", "rcedit", "bin", "rcedit-x64.exe");
  const v4 = pkg.version.split(".").concat(["0", "0", "0"]).slice(0, 4).join(".");
  execFileSync(rcedit, [
    base,
    "--set-icon", path.join(root, "src/assets/app-default.ico"),
    "--set-file-version", v4,
    "--set-product-version", v4,
    "--set-version-string", "ProductName", pkg.friendlyName,
    "--set-version-string", "FileDescription", pkg.friendlyName,
    "--set-version-string", "CompanyName", pkg.author,
    "--set-version-string", "OriginalFilename", pkg.binaryName,
    "--set-version-string", "InternalName", pkg.name,
    "--set-version-string", "LegalCopyright", "ISC License",
  ]);

  const config = path.join(cache, "sea-config.json");
  fs.writeFileSync(
    config,
    JSON.stringify({
      main: path.join(root, "_build", "app.js"),
      executable: base,
      output: outExe,
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
    })
  );
  execFileSync(nodeExe, ["--build-sea", config], { stdio: "inherit" });
  console.log(`built ${path.relative(root, outExe)}`);
};

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
