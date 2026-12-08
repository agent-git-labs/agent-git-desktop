import type { CommitSigningSettings } from './types';

export function isCommitSigningConfigured(settings: CommitSigningSettings): boolean {
  // OpenPGP can select a default secret key without an explicit Git signing key.
  return settings.format !== 'ssh' || !!settings.key.trim() || !!settings.hasDefaultKeyCommand;
}
