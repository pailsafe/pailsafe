import { homedir } from "node:os";
import { join } from "node:path";

/** Where the upload token is kept on this computer. */
export const configDir = () => process.env.PAIL_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "pail");
