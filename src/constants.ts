/** The plugin's one name (contract §3): its id, namespace, RPC id, tool prefix and bus event prefix. */
export const PLUGIN_ID = "boxd"
/** The command a person runs for the status report. */
export const COMMAND_STEM = "boxd"
/** The vendor's display name, as boxd writes it. */
export const DISPLAY_NAME = "boxd"
/** The OpenCode version the plugin starts on. Equals `capabilities.plugin.host.opencode` in package.json. */
export const SUPPORTED_HOST = "2.6.7"
/** The OpenCode releases every check runs on: empty until stock binary evidence exists. */
export const TESTED_HOSTS: readonly string[] = []

/** The one error shape: `CODE: What happened. Next step: What to do.` Both parts are sentences. */
export const errorText = (code: string, message: string, nextStep: string) => `${code}: ${message} Next step: ${nextStep}`
