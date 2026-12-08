/** Thrown for user-facing, actionable errors (bad path, missing note, locked note, etc.). */
export class VaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultError";
  }
}
