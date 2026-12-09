const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const compiler = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const output = path.join(root, 'build', 'taskbar-helper.exe');
fs.mkdirSync(path.dirname(output), { recursive: true });
const result = spawnSync(compiler, ['/nologo', '/target:exe',
  `/out:${output}`, path.join(root, 'taskbar-helper.cs')], {
  stdio: 'inherit',
});
if (result.error) {
  console.error('De Windows-compiler voor de taakbalkhulp kon niet worden gestart:', result.error);
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status || 1);
