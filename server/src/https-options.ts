import fs from "node:fs";

export function httpsOptions(env: NodeJS.ProcessEnv = process.env) {
  const certificateFile = env.KADY_TLS_CERT_FILE?.trim();
  const keyFile = env.KADY_TLS_KEY_FILE?.trim();
  if (!certificateFile && !keyFile) return undefined;
  if (!certificateFile || !keyFile) {
    throw new Error("KADY_TLS_CERT_FILE and KADY_TLS_KEY_FILE must be configured together");
  }
  return { cert: fs.readFileSync(certificateFile), key: fs.readFileSync(keyFile) };
}
