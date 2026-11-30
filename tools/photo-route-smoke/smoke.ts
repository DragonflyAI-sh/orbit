// Usage (sends 3 small live requests; NON-PRODUCTION installs only, see docs/photos.md "Verifying a route"):
//   node tools/photo-route-smoke/smoke.ts --confirm-live-smoke
// Run as the instance's service user with its environment (ORBIT_MODEL, STATE_DIRECTORY for the ChatGPT login, or CREDENTIALS_DIRECTORY
// for an OpenAI API key), exactly as ORBIT builds its primary model, WITHOUT the OpenRouter fallback. It sends two synthetic solid-colour
// JPEGs and one no-image control, prints a JSON report (one-word answers only, no token, no image data) and changes nothing.
// Exit 0 passed, 1 did not pass, 2 refused (nothing was sent).
import { chatgptModel, tokenFile } from "../../src/chatgpt.ts";
import { selectModel } from "../../src/model.ts";
import { runPhotoRouteSmoke, smokeCases } from "../../src/photo-route-smoke.ts";
import { PROBE_JPEG } from "../../src/probe-images.ts";

// The automatic photo check stays off here: this tool is the check, run by hand.
const env = { ...process.env, ORBIT_CAPABILITY_PROBE: "off" };
const model = selectModel(env, (name) => chatgptModel(name, tokenFile(env.STATE_DIRECTORY), { capabilities: { operatorFile: env.ORBIT_MODEL_CAPABILITIES || undefined, probe: false }, webSearch: false }));
await model.maintain?.();
const cases = smokeCases((_rgb, colour) => PROBE_JPEG[colour]);
const r = await runPhotoRouteSmoke({ args: process.argv.slice(2), model, cases });
process.stdout.write(JSON.stringify(r, null, 2) + "\n");
process.exit(r.refused ? 2 : r.ok ? 0 : 1);
