/**
 * Failures of an album source. The message is safe to show and to log:
 * no credential, no share key, no password, and no URL that still carries
 * a `key=` or `password=` query.
 */

export class SourceError extends Error {
  /**
   * @param {string} message
   * @param {{ code: "format" | "auth" | "link" | "http" | "redirect" | "unsupported" }} details
   */
  constructor(message, details) {
    super(message);
    this.name = "SourceError";
    this.code = details.code;
  }
}
