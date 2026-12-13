// zips _dist/<name> into the portable release archive
const path = require("path");
const { execFileSync } = require("child_process");
const pkg = require("../package.json");

const dist = path.resolve(__dirname, "../_dist");
const zipName = `Portable_${pkg.name}_v${pkg.version}_x64.zip`;
const tar = path.join(process.env.SystemRoot, "System32", "tar.exe");

execFileSync(tar, ["-a", "-c", "-f", zipName, pkg.name], { cwd: dist });
console.log(`'${zipName}' created.`);
