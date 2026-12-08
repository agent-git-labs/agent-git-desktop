import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

// Bundled runtime code retains the original third-party notices.
const destination = 'dist/licenses';
await mkdir(destination, { recursive: true });
for (const name of ['react', 'react-dom', 'scheduler', 'diff', 'dompurify', 'lucide-react', 'monaco-editor']) {
  await copyFile(join('node_modules', name, 'LICENSE'), join(destination, `${name}.txt`));
}
await copyFile('node_modules/marked/LICENSE.md', join(destination, 'marked.txt'));
await copyFile('node_modules/monaco-editor/ThirdPartyNotices.txt', join(destination, 'monaco-editor-third-party.txt'));
