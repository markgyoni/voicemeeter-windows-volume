const path = require("path");
const webpack = require("webpack");
const CopyPlugin = require("copy-webpack-plugin");
const pkg = require("../package.json");

const distDir = `../_dist/${pkg.name}`;

// modules that can't be bundled (native code, or binaries resolved relative to
// the module folder). they are copied next to the executable and loaded from
// there at runtime
const external_modules = ["koffi", "systray2"];
const copied_modules = [
  "koffi",
  "@koromix/koffi-win32-x64",
  "systray2",
  "fs-extra",
  "graceful-fs",
  "jsonfile",
  "universalify",
  "debug",
  "ms",
];

const hard_copy = copied_modules.map((module) => ({
  from: `./node_modules/${module}`,
  to: `${distDir}/required/node_modules/${module}`,
  globOptions: {
    ignore: ["**/*.md", "**/doc/**", "**/vendor/**", "**/*.{cc,hh,S,asm,inc,def}"],
  },
}));

hard_copy.push(
  { from: "./src/assets", to: `${distDir}/required/assets` },
  { from: "./build-tools/include/auto-start-task.ps1", to: `${distDir}/auto-start-task.ps1` },
  { from: "./build-tools/include/app-launcher.vbs", to: `${distDir}/app-launcher.vbs` },
  { from: "./build-tools/include/app-launcher-debug.vbs", to: `${distDir}/app-launcher-debug.vbs` }
);

module.exports = {
  context: path.resolve(__dirname, "../"),
  entry: "./src/index.js",
  output: {
    path: path.resolve(__dirname, "../_build"),
    filename: "app.js",
  },
  target: "node24",
  mode: "production",
  // keep the real __dirname: the folder of the executable (or of app.js
  // when run with plain node)
  node: { __dirname: false, __filename: false },
  externalsType: "var",
  externals: Object.fromEntries(
    external_modules.map((m) => [m, `__requireExternal(${JSON.stringify(m)})`])
  ),
  plugins: [
    // a single executable can only require() builtins, so external modules
    // are resolved from the node_modules folder next to the executable
    new webpack.BannerPlugin({
      raw: true,
      entryOnly: true,
      banner:
        "const __requireExternal = require('node:module').createRequire(" +
        "require('node:path').join(__dirname, 'app.js'));",
    }),
    new CopyPlugin({ patterns: hard_copy }),
  ],
  performance: { hints: false },
};
