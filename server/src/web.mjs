// `npm run web`: serves the saved lab drawings without an MCP client, so the
// page stays up when Claude Code is closed. It reads LAB_DOJO_WEB_HOST,
// LAB_DOJO_WEB_PORT and LAB_DOJO_WEB_DIR like the MCP server does.
import { startWeb } from "./drawing.mjs";

try {
  const { url, shared } = await startWeb({ keepAlive: true });
  console.log(shared ? `lab-dojo drawings are already served at ${url}` : `lab-dojo drawings: ${url} (Ctrl-C stops it)`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
