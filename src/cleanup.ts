import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import cleanupScriptSource from './cleanup.cjs?raw'
import type { Shell } from './shells.ts'

export function cleanupScriptPath(packageName: string, shell: Shell, profilePath: string): string {
  const packageIdentity = createHash('sha256').update(packageName).digest('hex').slice(0, 24)
  const profileIdentity = createHash('sha256').update(profilePath).digest('hex').slice(0, 16)
  return resolve(
    resolveStateDirectory(),
    packageIdentity,
    `cleanup-${shell}-${profileIdentity}.cjs`
  )
}

export async function installCleanupScript(
  cleanupPath: string,
  entryPath: string,
  packagePath: string
): Promise<void> {
  if (/[\r\n]/.test(entryPath) || /[\r\n]/.test(packagePath)) {
    throw new TypeError('Package paths must each fit on one line.')
  }
  await mkdir(dirname(cleanupPath), { mode: 0o700, recursive: true })
  await writeIfChanged(cleanupPath, cleanupScriptSource)
  await writeIfChanged(`${cleanupPath}.paths`, `${entryPath}\n${packagePath}\n`)
  await rm(`${cleanupPath}.retry`, { force: true })
}

async function writeIfChanged(path: string, content: string): Promise<void> {
  try {
    if ((await readFile(path, 'utf8')) === content) {
      return
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }
  const temporary = `${path}.${randomBytes(8).toString('hex')}`
  await writeFile(temporary, content, { flag: 'wx', mode: 0o600 })
  try {
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

function resolveStateDirectory(): string {
  if (platform() === 'win32') {
    return process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
  }
  if (platform() === 'darwin') {
    return join(homedir(), 'Library', 'Application Support')
  }
  return process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state')
}
