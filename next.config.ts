import type { NextConfig } from "next";

// Run the server in Indian Standard Time, so any date the server works out
// (e.g. "today") matches the clock in the stores.
process.env.TZ = "Asia/Kolkata";

const nextConfig: NextConfig = {
  // The free photo check (lib/server-vision.ts) runs ONNX Runtime's native library on the server.
  serverExternalPackages: ["onnxruntime-node"],
};

export default nextConfig;
