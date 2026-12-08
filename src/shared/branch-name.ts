/** Validates literal branch names; revision shortcuts are not branch names. */
export function isValidBranchName(name: string): boolean {
  return !!name && name !== '@' && !name.startsWith('-') && !name.startsWith('/') && !name.endsWith('/')
    && !name.endsWith('.') && !/[\x00-\x20\x7f~^:?*\[\\]/.test(name)
    && !name.includes('..') && !name.includes('@{') && !name.includes('//')
    && name.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock'));
}

/** Accepts only full SHA-1 or SHA-256 object names, so a value can never be read as a revision expression. */
export function isCommitId(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}
