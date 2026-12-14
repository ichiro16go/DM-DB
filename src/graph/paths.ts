import { join } from "node:path";
import { DATA_DIR } from "../lib/raw.js";

/** Default location of the synergy graph (rebuilt by npm run graph:build; learned stats survive rebuilds). */
export const DEFAULT_GRAPH_PATH = join(DATA_DIR, "graph.sqlite");
