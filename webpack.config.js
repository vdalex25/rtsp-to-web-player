const path = require("path");

const hevcWasm = path.join(__dirname, "node_modules/@hevcjs/core/dist/wasm");
// ogv 1.9.0 has a SIMD build, but its 64 KB stack is too small for dav1d: it
// crashes on 1080p. 1.8.9 has a 5 MB stack.
const av1Wasm = path.join(__dirname, "node_modules/ogv/dist/ogv-decoder-video-av1-wasm");

const common = {
  mode: "development",
  watch: false,
  resolve: {
    extensions: [".ts", ".js"],
  },
  module: {
    rules: [
      {
        test: /\.ts$/,
        loader: "ts-loader",
        options: {
          configFile: path.join(__dirname, "tsconfig.webpack.json"),
        },
      },
      {
        test: /\.css$/,
        use: ["style-loader", "css-loader"],
      },
    ],
  },
  performance: {
    hints: false,
  },
};

const player = {
  ...common,
  name: "player",
  target: "web",
  entry: {
    RTSPtoWEBPlayer: "./src/rtsp-to-web-player.ts",
  },
  output: {
    path: path.join(__dirname, "dist"),
    filename: "[name].js",
    library: "[name]",
    libraryExport: "default",
    globalObject: "this",
  },
  devServer: {
    static: {
      directory: path.join(__dirname, "dist"),
    },
    compress: true,
    port: 9000,
  },
};

// Worker with software decoders. It is loaded on demand, only when the browser
// cannot play the codec, so it is a separate file next to the player.
const decoder = {
  ...common,
  name: "decoder",
  target: "webworker",
  entry: {
    "RTSPtoWEBPlayer.decoder": "./src/decoder/worker.ts",
  },
  output: {
    path: path.join(__dirname, "dist"),
    filename: "[name].js",
    // The worker resolves file names against the URL passed by the player.
    publicPath: "",
  },
  resolve: {
    ...common.resolve,
    alias: {
      "hevc-decode-glue": path.join(hevcWasm, "hevc-decode.js"),
      "hevc-decode-wasm": path.join(hevcWasm, "hevc-decode.wasm"),
      "av1-decode-glue": `${av1Wasm}.js`,
      "av1-decode-wasm": `${av1Wasm}.wasm`,
    },
  },
  module: {
    rules: [
      ...common.module.rules,
      {
        // CommonJS file in a package marked as ESM.
        test: path.join(hevcWasm, "hevc-decode.js"),
        type: "javascript/dynamic",
      },
      {
        test: /\.wasm$/,
        type: "asset/resource",
        generator: {
          filename: ({filename}) =>
            `RTSPtoWEBPlayer.${filename.includes("av1") ? "av1" : "hevc"}.wasm`,
        },
      },
    ],
  },
  // The Emscripten glue requires them only in Node.js.
  externals: {"node:fs": "null", fs: "null", path: "null"},
  node: {__filename: false, __dirname: false},
  // HEVCDecoder.create() can import the glue by URL; the worker does not use that.
  ignoreWarnings: [{module: /@hevcjs/, message: /Critical dependency/}],
};

module.exports = [player, decoder];
