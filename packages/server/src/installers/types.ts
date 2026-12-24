export type ClientId = 'claude' | 'opencode' | 'copilot' | 'codex';

export interface ClientInfo {
  id: ClientId;
  displayName: string;
}

export interface DetectResult {
  installed: boolean;
  registered: boolean;
  configPath: string;
}

/**
 * An installer throws this from `install()` when its client turns out to be
 * missing only at install time, although `detect()` found its config (for
 * example, the config directory is still there but the client's CLI is not on
 * PATH). Nothing was written. The client is then reported as not installed,
 * with this message, instead of as refused.
 */
export class ClientNotInstalledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClientNotInstalledError';
  }
}

export interface Installer extends ClientInfo {
  /**
   * Where the client's config lives on this OS, if any conventional location
   * is known. Returns the resolved absolute path even when the file does not exist yet.
   */
  configPath(): string;

  /**
   * Whether the client appears installed on the system (config file or directory exists).
   */
  detect(): DetectResult;

  /**
   * Register browser-link in the client's MCP config. Idempotent.
   * Returns a brief description of what was changed.
   * Throws ClientNotInstalledError when the client itself is missing.
   */
  install(command: string, args: string[]): string;

  /**
   * Remove the browser-link entry from the client's MCP config. Idempotent.
   */
  uninstall(): string;
}
