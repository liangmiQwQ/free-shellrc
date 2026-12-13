/* oxlint-disable node/no-sync -- Tests and fixtures complete filesystem operations before asserting results. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import {
  appendFile,
  chmod,
  lstat,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile
} from 'node:fs/promises'
import { EOL, platform, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, expect, it } from 'vite-plus/test'
import { whichCommandSync } from 'which-command'

import { cleanupScriptPath, installCleanupScript } from '../src/cleanup.ts'
import { installShellrc, shellrcGuard } from '../src/index.ts'
import { createManagedBlock } from '../src/shells.ts'
import { createMarkers } from '../src/transform.ts'

const temporaryDirectories: string[] = []
const temporaryRestartPaths: string[] = []
const originalEnvironment = {
  FREE_SHELLRC_PROBE: process.env.FREE_SHELLRC_PROBE,
  HOME: process.env.HOME,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  PATH: process.env.PATH,
  PATHEXT: process.env.PATHEXT,
  SHELL: process.env.SHELL,
  TEMP: process.env.TEMP,
  TMPDIR: process.env.TMPDIR,
  TMP: process.env.TMP,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  ZDOTDIR: process.env.ZDOTDIR
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { force: true, recursive: true })
  }
  for (const path of temporaryRestartPaths.splice(0)) {
    await rm(path, { force: true })
  }
  restoreEnvironment()
})

it('installs a Bash block once without changing user content', async () => {
  const home = await createHome()
  const profile = join(home, '.bashrc')
  const userContent = 'export USER_VALUE="kept"'
  await writeFile(profile, userContent)

  await expect(installShellrc(() => "alias demo='demo shell'", ['bash'])).resolves.toBeTruthy()
  const installed = await readFile(profile, 'utf8')
  const installedMetadata = await stat(profile)

  expect(installed.startsWith(`${userContent}${EOL}`)).toBeTruthy()
  expect(installed).toContain(
    `# >>> _demo_START >>>${EOL}# Please do not edit the comments \`# >>> _demo_START >>>\`, \`# <<< _demo_END <<<\` and the script between them, which probably makes demo's feature broken.`
  )
  expect(installed).toContain("alias demo='demo shell'")
  await expect(installShellrc(() => "alias demo='demo shell'", ['bash'])).resolves.toBeFalsy()
  await expect(stat(profile)).resolves.toMatchObject({ ino: installedMetadata.ino })
})

it.each(['bash', 'zsh', 'fish', 'powershell', 'pwsh'] as const)(
  'calls an external cleanup script for %s',
  shell => {
    const markers = createMarkers('demo')
    const block = createManagedBlock(
      shell,
      'demo init',
      "/tmp/demo's/bin/demo",
      "/tmp/demo's/profile",
      '/tmp/demo.restart',
      "/tmp/demo's/cleanup.cjs",
      markers,
      '\n'
    )

    expect(block).not.toContain('function cleanup()')
    expect(Buffer.byteLength(block)).toBeLessThan(1300)
    const quote =
      shell === 'powershell' || shell === 'pwsh'
        ? "''"
        : shell === 'fish'
          ? String.raw`\'`
          : `'"'"'`
    const root = `/tmp/demo${quote}s`
    expect(block).toContain(
      `node '${root}/cleanup.cjs' '${root}/profile' 'demo' '${root}/bin/demo' '/tmp/demo.restart'`
    )
    expect(block).toContain(`'${root}/cleanup.cjs.paths'`)
    expect(block).not.toContain('FREE_SHELLRC_PROBE')
  }
)

it.skipIf(platform() === 'win32')(
  'requires one shell restart after the first installation',
  async () => {
    const home = await createHome()
    const profile = join(home, '.bashrc')

    prepareGuard(home, 'bash')
    await installShellrc(() => 'true', ['bash'])

    const diagnostic = prepareGuard(home, 'bash')
    expect(diagnostic).toMatchObject({ code: 'SHELL_RESTART_REQUIRED' })
    expect(diagnostic).not.toBeInstanceOf(Error)
    execFileSync('bash', ['--noprofile', '--norc', '-c', `source ${quotePosix(profile)}`])
    expect(prepareGuard(home, 'bash')).toBeUndefined()
  }
)

it.skipIf(platform() === 'win32')(
  'loads an unchanged block without calling rm, node or the launcher',
  async () => {
    const home = await createHome()
    const profile = join(home, '.bashrc')
    await installShellrc(() => 'printf loaded', ['bash'])
    const load = () =>
      execFileSync('bash', ['--noprofile', '--norc', '-c', `source ${quotePosix(profile)}`], {
        encoding: 'utf8'
      })
    expect(load()).toBe('loaded')
    for (const name of ['rm', 'node', 'demo']) {
      const path = launcherPath(home, name)
      await writeFile(path, '#!/bin/sh\necho "$0" >> "$HOME/calls"\n', { mode: 0o755 })
    }
    expect(load()).toBe('loaded')
    await expect(readFile(join(home, 'calls'))).rejects.toMatchObject({ code: 'ENOENT' })
  }
)

it.skipIf(platform() === 'win32')(
  'clears the pending restart when the first profile load removes an uninstalled block',
  async () => {
    const home = await createHome()
    const profile = join(home, '.bashrc')
    await installShellrc(() => 'demo init', ['bash'])
    await rm(launcherPath(home, 'demo'))

    execFileSync('bash', ['--noprofile', '--norc', '-c', `source ${quotePosix(profile)}`])
    await createLauncher(home, 'demo')

    expect(prepareGuard(home)).toBeUndefined()
    await expect(installShellrc(() => 'demo init', ['bash'])).resolves.toBeTruthy()
  }
)

it.skipIf(platform() === 'win32')(
  'keeps the pending restart when an uninstalled block cannot clean itself up',
  async () => {
    const home = await createHome()
    const profile = join(home, '.bashrc')
    await installShellrc(() => 'demo init', ['bash'])
    await rm(launcherPath(home, 'demo'))

    execFileSync('bash', [
      '--noprofile',
      '--norc',
      '-c',
      `PATH=/bin; source ${quotePosix(profile)}`
    ])
    await createLauncher(home, 'demo')

    expect(prepareGuard(home)).toMatchObject({ code: 'SHELL_RESTART_REQUIRED' })
    await expect(readFile(profile, 'utf8')).resolves.toContain('# >>> _demo_START >>>')
  }
)

it('answers a probe before checking PATH, the shell or a pending restart', async () => {
  const home = await createHome()
  await installShellrc(() => 'demo init', ['bash'])
  process.env.FREE_SHELLRC_PROBE = '1'
  process.env.PATH = ''
  process.env.SHELL = '/bin/nu'
  const reply = prepareGuard(home)
  expect(reply?.code).toBe('SHELLRC_PROBE')
  expect(JSON.parse(reply!.message)).toStrictEqual({
    version: 1,
    packageName: 'demo',
    entryPath: join(home, 'package', 'entry.mjs'),
    packagePath: join(home, 'package', 'package.json')
  })
  await expect(installShellrc(() => 'never')).rejects.toMatchObject({
    code: 'ERR_SHELLRC_GUARD_REQUIRED'
  })
})

it.skipIf(platform() === 'win32')('rejects an unsupported current shell', async () => {
  const home = await createHome()
  process.env.SHELL = '/bin/nu'

  expect(prepareGuard(home)).toMatchObject({ code: 'UNSUPPORTED_SHELL' })
})

it('reports when the executable is not found on PATH', async () => {
  const home = await createTemporaryDirectory()
  const packageDirectory = join(home, 'package')
  const entryPath = join(packageDirectory, 'entry.mjs')
  await mkdir(packageDirectory)
  await writeFile(join(packageDirectory, 'package.json'), JSON.stringify({ name: 'demo' }))
  await writeFile(entryPath, '')
  process.env.PATH = ''
  process.env.SHELL = '/bin/bash'

  const diagnostic = shellrcGuard(entryPath, 'demo')

  expect(diagnostic).toMatchObject({ code: 'EXECUTABLE_NOT_FOUND' })
  expect(diagnostic).not.toBeInstanceOf(Error)
})

it.skipIf(platform() === 'win32')('skips unreadable directories on PATH', async () => {
  const home = await createHome()
  const unreadableRoot = await createTemporaryDirectory()
  const unreadableBin = join(unreadableRoot, 'bin')
  await mkdir(unreadableBin)
  process.env.PATH = `${unreadableBin}${delimiter}${process.env.PATH}`
  await chmod(unreadableBin, 0o000)

  try {
    expect(prepareGuard(home)).toBeUndefined()
    await installShellrc(() => 'demo init', ['bash'])
    const installed = await readFile(join(home, '.bashrc'), 'utf8')
    expect(installed).toContain(launcherPath(home, 'demo'))
  } finally {
    await chmod(unreadableBin, 0o700)
  }
})

it.skipIf(platform() !== 'win32')(
  'uses PATHEXT instead of an extensionless Windows candidate',
  async () => {
    const home = await createHome()
    const extensionless = join(home, 'bin', 'demo')
    const launcher = launcherPath(home, 'demo')
    await writeFile(extensionless, '')

    expect(prepareGuard(home)).toBeUndefined()
    await installShellrc(() => 'demo init', ['bash'])
    const installed = await readFile(join(home, '.bashrc'), 'utf8')

    expect(installed.toLowerCase()).toContain(`'${launcher.toLowerCase()}'`)
    expect(installed.toLowerCase()).not.toContain(`'${extensionless.toLowerCase()}'`)
  }
)

it.skipIf(platform() !== 'win32')('ignores Windows launchers outside PATH', async () => {
  const home = await createHome()
  const workingDirectory = await createTemporaryDirectory()
  const workingDirectoryLauncher = join(workingDirectory, 'demo.cmd')
  await writeFile(workingDirectoryLauncher, '@echo off\r\n')
  const originalWorkingDirectory = process.cwd()

  try {
    process.chdir(workingDirectory)
    expect(prepareGuard(home)).toBeUndefined()
    await installShellrc(() => 'demo init', ['bash'])
  } finally {
    process.chdir(originalWorkingDirectory)
  }

  const installed = await readFile(join(home, '.bashrc'), 'utf8')
  expect(installed.toLowerCase()).toContain(`'${launcherPath(home, 'demo').toLowerCase()}'`)
  expect(installed.toLowerCase()).not.toContain(`'${workingDirectoryLauncher.toLowerCase()}'`)
})

it.skipIf(platform() === 'win32')(
  'stores the launcher path without resolving its symlink',
  async () => {
    const home = await createHome()
    const launcher = launcherPath(home, 'demo')
    const targetDirectory = await createTemporaryDirectory()
    const target = join(targetDirectory, 'shared-demo')
    await writeFile(target, '#!/bin/sh\n')
    await chmod(target, 0o755)
    await rm(launcher)
    await symlink(target, launcher)

    expect(prepareGuard(home)).toBeUndefined()
    await installShellrc(() => 'demo init', ['bash'])
    const installed = await readFile(join(home, '.bashrc'), 'utf8')

    expect(installed).toContain(launcher)
    expect(installed).not.toContain(target)
  }
)

it.skipIf(platform() === 'win32').each(['directory', 'non-directory path'] as const)(
  'skips a launcher symlink targeting a %s',
  async targetType => {
    const home = await createHome()
    const invalidRoot = await createTemporaryDirectory()
    const invalidBin = join(invalidRoot, 'bin')
    const invalidLauncher = join(invalidBin, 'demo')
    await mkdir(invalidBin)

    let target = await createTemporaryDirectory()
    if (targetType === 'non-directory path') {
      const file = join(invalidRoot, 'file')
      await writeFile(file, '')
      target = join(file, 'demo')
    }
    await symlink(target, invalidLauncher)
    process.env.PATH = `${invalidBin}${delimiter}${process.env.PATH}`

    expect(prepareGuard(home)).toBeUndefined()
    await installShellrc(() => 'demo init', ['bash'])
    const installed = await readFile(join(home, '.bashrc'), 'utf8')

    expect(installed).toContain(launcherPath(home, 'demo'))
    expect(installed).not.toContain(invalidLauncher)
  }
)

it.skipIf(platform() === 'win32')(
  'updates the block when PATH resolves a changed launcher',
  async () => {
    const home = await createHome()
    const profile = join(home, '.bashrc')
    const originalLauncher = launcherPath(home, 'demo')
    await installShellrc(() => 'demo init', ['bash'])
    execFileSync('bash', ['--noprofile', '--norc', '-c', `source ${quotePosix(profile)}`])

    const replacementRoot = await createTemporaryDirectory()
    const replacementLauncher = await createLauncher(replacementRoot, 'demo')
    expect(prepareGuard(home)).toBeUndefined()

    await expect(installShellrc(() => 'demo init', ['bash'])).resolves.toBeTruthy()
    const installed = await readFile(profile, 'utf8')
    expect(installed).toContain(replacementLauncher)
    expect(installed).not.toContain(originalLauncher)
  }
)

it('accepts import.meta.url as the application entry', async () => {
  const home = await createTemporaryDirectory()
  const packageDirectory = join(home, 'package#encoded')
  const entryPath = join(packageDirectory, 'entry.mjs')
  await mkdir(packageDirectory)
  await writeFile(join(packageDirectory, 'package.json'), JSON.stringify({ name: 'demo-url' }))
  await writeFile(entryPath, '')
  await createLauncher(home, 'demo')
  process.env.SHELL = '/bin/bash'
  const originalWorkingDirectory = process.cwd()

  try {
    process.chdir(home)
    expect(shellrcGuard(pathToFileURL(entryPath).href, 'demo')).toBeUndefined()
  } finally {
    process.chdir(originalWorkingDirectory)
  }
})

it('throws unexpected guard errors', async () => {
  const home = await createTemporaryDirectory()
  const entryPath = join(home, 'entry.mjs')
  await writeFile(join(home, 'package.json'), '{')
  await writeFile(entryPath, '')

  expect(() => shellrcGuard(entryPath, 'demo')).toThrow(SyntaxError)
})

it('installs only the current shell when no shell list is provided', async () => {
  const home = await createHome()

  await installShellrc(shellType => `command-for-${shellType}`)

  await expect(readFile(join(home, '.bashrc'), 'utf8')).resolves.toContain('command-for-bash')
  await expect(readFile(join(home, '.zshrc'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('uses an existing CRLF line ending for the managed block', async () => {
  const home = await createHome()
  const profile = join(home, '.bashrc')
  await writeFile(profile, 'export KEEP=1\r\n')

  await installShellrc(() => 'first line\nsecond line', ['bash'])
  const installed = await readFile(profile, 'utf8')

  expect(installed).not.toMatch(/(?<!\r)\n/)
  expect(installed).toContain('first line\r\nsecond line')
})

it('updates the first block in place and removes duplicate blocks', async () => {
  const home = await createHome()
  const profile = join(home, '.bashrc')
  await writeFile(profile, `export BEFORE=1${EOL}`)
  await installShellrc(() => 'old-command', ['bash'])
  const installed = await readFile(profile, 'utf8')
  const blockStart = installed.indexOf('# >>> _demo_START >>>')
  const block = installed.slice(blockStart)
  await appendFile(profile, `export AFTER=1${EOL}${EOL}${block}`)

  await expect(installShellrc(() => 'new-command', ['bash'])).resolves.toBeTruthy()
  const updated = await readFile(profile, 'utf8')

  expect(updated).not.toContain('old-command')
  expect(updated.split(/\r\n|\n|\r/).filter(line => line === '# >>> _demo_START >>>')).toHaveLength(
    1
  )
  expect(updated.indexOf('new-command')).toBeLessThan(updated.indexOf('export AFTER=1'))
  expect(updated.startsWith(`export BEFORE=1${EOL}`)).toBeTruthy()
})

it('does not write a profile containing malformed markers', async () => {
  const home = await createHome()
  const profile = join(home, '.bashrc')
  const malformed = `export KEEP=1${EOL}# >>> _demo_START >>>${EOL}`
  await writeFile(profile, malformed)

  await expect(installShellrc(() => 'demo init', ['bash'])).rejects.toMatchObject({
    code: 'ERR_INVALID_MARKERS'
  })
  await expect(readFile(profile, 'utf8')).resolves.toBe(malformed)
})

it('rejects conflicting caller commands', async () => {
  const home = await createHome()
  await expect(installShellrc(() => '# >>> _demo_START >>>', ['bash'])).rejects.toMatchObject({
    code: 'ERR_INVALID_MARKERS'
  })
  await expect(readFile(join(home, '.bashrc'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['utf8-bom', 'utf16le', 'utf16be'] as const)(
  'preserves %s encoding while installing',
  async encoding => {
    const home = await createHome()
    const profile = join(home, '.bashrc')
    const original = encodeForTest(`export KEEP=é${EOL}`, encoding)
    await writeFile(profile, original)

    await installShellrc(() => 'demo init', ['bash'])
    const installed = await readFile(profile)

    expect(bomFor(encoding).every((byte, index) => installed[index] === byte)).toBeTruthy()
    expect(decodeForTest(installed, encoding)).toContain(`export KEEP=é${EOL}`)
    expect(decodeForTest(installed, encoding)).toContain('demo init')
  }
)

it('rejects invalid unmarked UTF-8 without writing', async () => {
  const home = await createHome()
  const profile = join(home, '.bashrc')
  const invalid = Buffer.from([255, 97])
  await writeFile(profile, invalid)

  await expect(installShellrc(() => 'demo init', ['bash'])).rejects.toMatchObject({
    code: 'ERR_UNSUPPORTED_ENCODING'
  })
  await expect(readFile(profile)).resolves.toStrictEqual(invalid)
})

it('rejects UTF-32 LE without treating it as UTF-16 LE', async () => {
  const home = await createHome()
  const profile = join(home, '.bashrc')
  const unsupported = Buffer.from([255, 254, 0, 0, 97, 0, 0, 0])
  await writeFile(profile, unsupported)

  await expect(installShellrc(() => 'demo init', ['bash'])).rejects.toMatchObject({
    code: 'ERR_UNSUPPORTED_ENCODING'
  })
  await expect(readFile(profile)).resolves.toStrictEqual(unsupported)
})

it.skipIf(platform() === 'win32')('keeps a profile symlink and target permissions', async () => {
  const home = await createHome()
  const targetDirectory = await createTemporaryDirectory()
  const target = join(targetDirectory, 'profile')
  const profile = join(home, '.bashrc')
  await writeFile(target, `export KEEP=1${EOL}`)
  await chmod(target, 0o640)
  await symlink(target, profile)

  await installShellrc(() => 'demo init', ['bash'])

  expect((await lstat(profile)).isSymbolicLink()).toBeTruthy()
  expect((await stat(target)).mode & 0o777).toBe(0o640)
  await expect(readFile(target, 'utf8')).resolves.toContain('demo init')
})

it.skipIf(platform() === 'win32').each(['launcher', 'launcher becomes a directory'] as const)(
  'runs while installed and self-removes when the %s',
  async unavailablePath => {
    const home = await createHome()
    const profile = join(home, '.bashrc')
    const output = join(home, 'loaded')
    const original = 'export KEEP=1'
    await writeFile(profile, original)

    prepareGuard(home)
    await installShellrc(() => `printf loaded > ${quotePosix(output)}`, ['bash'])
    const stateRoot = stateRootForTest(home)
    const [cleanupDirectoryName] = await readdir(stateRoot)
    const cleanupDirectory = join(stateRoot, cleanupDirectoryName)
    execFileSync('bash', ['--noprofile', '--norc', '-c', `source ${quotePosix(profile)}`])
    await expect(readFile(output, 'utf8')).resolves.toBe('loaded')

    await rm(output)
    const missingPath = launcherPath(home, 'demo')
    await rm(missingPath)
    if (unavailablePath === 'launcher becomes a directory') {
      await mkdir(missingPath)
    }
    execFileSync('bash', ['--noprofile', '--norc', '-c', `source ${quotePosix(profile)}`])

    await expect(readFile(profile, 'utf8')).resolves.toBe(original)
    await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(cleanupDirectory)).rejects.toMatchObject({
      code: 'ENOENT'
    })
  }
)

// #15: an upgrade can keep the same launcher and prune the entire old package.
for (const shell of ['bash', 'zsh', 'fish', 'powershell', 'pwsh'] as const) {
  const powerShell = shell === 'powershell' || shell === 'pwsh'
  const supported = (platform() !== 'win32' || powerShell) && whichCommandSync(shell)
  it.skipIf(!supported)(
    `repairs a pruned upgrade once and still cleans up on uninstall in ${shell}`,
    async () => {
      const home = await createHome()
      const launcher = launcherPath(home, 'demo')
      const profile = join(home, powerShell ? 'test.ps1' : '.bashrc')
      const helper = cleanupScriptPath('demo', shell, profile)
      const command = powerShell ? "Write-Output 'loaded'" : 'printf loaded'
      if (shell === 'bash') {
        await installShellrc(() => command, [shell])
      } else {
        // Supply temporary paths even for hosts whose actual profile is outside HOME.
        await installCleanupScript(
          helper,
          join(home, 'package', 'entry.mjs'),
          join(home, 'package', 'package.json')
        )
        await writeFile(
          profile,
          createManagedBlock(
            shell,
            command,
            launcher,
            profile,
            temporaryRestartPaths[0],
            helper,
            createMarkers('demo'),
            EOL
          )
        )
      }
      const args = powerShell
        ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', profile]
        : shell === 'fish'
          ? ['-N', profile]
          : shell === 'zsh'
            ? ['-df', profile]
            : ['--noprofile', '--norc', profile]
      const load = () => execFileSync(shell, args, { encoding: 'utf8', timeout: 5000 }).trim()
      const installed = await readFile(profile)
      expect(load()).toBe('loaded')

      const version = join(home, "demo's v2")
      await mkdir(version)
      const entry = join(version, 'cli.mjs')
      const calls = join(home, 'probes')
      await writeFile(join(version, 'package.json'), '{"name":"demo"}')
      const guard = new URL('../src/guard.ts', import.meta.url).href
      await writeFile(
        entry,
        `import { appendFileSync } from 'node:fs'
import { shellrcGuard } from ${JSON.stringify(guard)}
appendFileSync(${JSON.stringify(calls)}, 'called')
const reply = shellrcGuard(import.meta.url, 'demo')
if (reply?.code !== 'SHELLRC_PROBE') throw Error('Unexpected launch')
console.log(reply.message)
`
      )
      await writeFile(
        launcher,
        platform() === 'win32'
          ? `@echo off\r\n"${process.execPath}" "${entry}"\r\n`
          : `#!/bin/sh\nexec ${quotePosix(process.execPath)} ${quotePosix(entry)}\n`
      )
      await rm(join(home, 'package'), { recursive: true })
      // Another installation now comes first on PATH. Only the original should be probed.
      await createLauncher(join(home, 'shadow'), 'demo')
      expect(load()).toBe('loaded')
      expect(load()).toBe('loaded')
      await expect(readFile(calls, 'utf8')).resolves.toBe('called')
      await expect(readFile(profile)).resolves.toStrictEqual(installed)

      await rm(launcher)
      expect(load()).toBe('')
      await expect(readFile(profile, 'utf8')).resolves.toBe('')
      await expect(stat(helper)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(`${helper}.paths`)).rejects.toMatchObject({ code: 'ENOENT' })
    },
    20_000
  )
}

it
  .skipIf(platform() === 'win32')
  .each(['entry', 'package', 'wrong package', 'timeout', 'invalid JSON', 'nonzero exit'] as const)(
  'skips uncertain initialization and retries after the cooldown (%s)',
  async reason => {
    const home = await createHome()
    const profile = join(home, '.bashrc')
    const launcher = launcherPath(home, 'demo')
    const entryPath = join(home, 'package', 'entry.mjs')
    const packagePath = join(home, 'package', 'package.json')
    await installShellrc(() => 'printf loaded', ['bash'])
    await appendFile(profile, 'printf after\n')
    const installed = await readFile(profile)
    const helper = cleanupScriptPath('demo', 'bash', profile)
    if (reason === 'wrong package') {
      await writeFile(packagePath, '{"name":"other"}')
    }
    const missing =
      reason === 'package' ? packagePath : reason === 'entry' ? entryPath : `${helper}.paths`
    await rm(missing)
    const reply = JSON.stringify({ version: 1, packageName: 'demo', entryPath, packagePath })
    const run =
      reason === 'timeout'
        ? 'exec sleep 10'
        : reason === 'invalid JSON'
          ? 'printf broken'
          : `printf '%s' ${quotePosix(reply)}\nexit ${reason === 'nonzero exit' ? 1 : 0}`
    await writeFile(launcher, `#!/bin/sh\nprintf called >> "$HOME/calls"\n${run}\n`)
    const load = () =>
      execFileSync('bash', ['--noprofile', '--norc', profile], { encoding: 'utf8', timeout: 4000 })
    expect(load()).toBe('after')
    expect(load()).toBe('after')
    await expect(readFile(join(home, 'calls'), 'utf8')).resolves.toBe('called')
    await expect(readFile(profile)).resolves.toStrictEqual(installed)
    expect(prepareGuard(home)).toBeUndefined()
    await writeFile(launcher, `#!/bin/sh\nprintf '%s' ${quotePosix(reply)}\n`)
    await rm(`${helper}.paths`, { force: true })
    await utimes(`${helper}.retry`, 0, 0)
    expect(load()).toBe('loadedafter')
    await expect(stat(`${helper}.retry`)).rejects.toMatchObject({ code: 'ENOENT' })
  }
)

it('restores a missing cleanup helper without changing the profile', async () => {
  const home = await createHome()

  await installShellrc(() => 'demo init', ['bash'])
  const [cleanupDirectoryName] = await readdir(stateRootForTest(home))
  expect(cleanupDirectoryName).not.toMatch(/demo|free-shellrc/)
  const cleanupDirectory = join(stateRootForTest(home), cleanupDirectoryName)
  const cleanupPath = cleanupScriptPath('demo', 'bash', join(home, '.bashrc'))
  await rm(cleanupDirectory, { recursive: true })

  await expect(installShellrc(() => 'demo init', ['bash'])).resolves.toBeFalsy()
  await expect(readFile(cleanupPath, 'utf8')).resolves.toContain('function cleanup()')
  await expect(readFile(`${cleanupPath}.paths`, 'utf8')).resolves.toContain(
    join(home, 'package', 'entry.mjs')
  )
})

it.skipIf(platform() === 'win32')('queries pwsh for its profile path', async () => {
  const home = await createHome()
  const bin = join(home, 'bin')
  const profile = join(home, 'custom', 'profile.ps1')
  await mkdir(bin, { recursive: true })
  const executable = join(bin, 'pwsh')
  await writeFile(executable, `#!/bin/sh${EOL}printf '%s\\n' "$FREE_SHELLRC_PROFILE"${EOL}`)
  await chmod(executable, 0o755)
  process.env.PATH = `${bin}:${process.env.PATH}`
  process.env.FREE_SHELLRC_PROFILE = profile

  await installShellrc(() => 'demo init', ['pwsh'])

  await expect(readFile(profile, 'utf8')).resolves.toContain('demo init')
})

it.skipIf(platform() === 'win32')('reports Windows PowerShell as unavailable', async () => {
  await expect(installShellrc(() => 'demo init', ['powershell'])).rejects.toMatchObject({
    code: 'ERR_UNAVAILABLE_SHELL'
  })
})

async function createHome(): Promise<string> {
  const home = await createTemporaryDirectory()
  process.env.HOME = home
  process.env.TMPDIR = home
  process.env.TMP = home
  process.env.TEMP = home
  process.env.LOCALAPPDATA = join(home, 'state')
  process.env.SHELL = '/bin/bash'
  process.env.XDG_STATE_HOME = join(home, 'state')
  delete process.env.ZDOTDIR
  delete process.env.XDG_CONFIG_HOME
  await createLauncher(home, 'demo')
  const diagnostic = prepareGuard(home)
  if (diagnostic) {
    throw new Error(diagnostic.message)
  }
  return home
}

function prepareGuard(home: string, packageName = 'demo'): ReturnType<typeof shellrcGuard> {
  const packageDirectory = join(home, 'package')
  const entryPath = join(packageDirectory, 'entry.mjs')
  mkdirSync(packageDirectory, { recursive: true })
  writeFileSync(join(packageDirectory, 'package.json'), JSON.stringify({ name: packageName }))
  writeFileSync(entryPath, '')
  const identity = createHash('sha256').update(packageName).digest('hex').slice(0, 24)
  const restartPath = join(tmpdir(), `.free-shellrc-${identity}.restart`)
  if (!temporaryRestartPaths.includes(restartPath)) {
    temporaryRestartPaths.push(restartPath)
  }
  return shellrcGuard(entryPath, 'demo')
}

async function createLauncher(home: string, executable: string): Promise<string> {
  const bin = join(home, 'bin')
  const path = launcherPath(home, executable)
  await mkdir(bin, { recursive: true })
  await writeFile(path, platform() === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n')
  if (platform() !== 'win32') {
    await chmod(path, 0o755)
  }
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ''}`
  return path
}

function launcherPath(home: string, executable: string): string {
  return join(home, 'bin', platform() === 'win32' ? `${executable}.cmd` : executable)
}

async function createTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'free-shellrc-'))
  temporaryDirectories.push(directory)
  return directory
}

function stateRootForTest(home: string): string {
  return platform() === 'darwin'
    ? join(home, 'Library', 'Application Support')
    : join(home, 'state')
}

function restoreEnvironment(): void {
  for (const [name, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) {
      delete process.env[name]
    } else {
      process.env[name] = value
    }
  }
  delete process.env.FREE_SHELLRC_PROFILE
}

function encodeForTest(text: string, encoding: 'utf8-bom' | 'utf16le' | 'utf16be'): Buffer {
  if (encoding === 'utf8-bom') {
    return Buffer.concat([Buffer.from(bomFor(encoding)), Buffer.from(text)])
  }
  const content = Buffer.from(text, 'utf16le')
  if (encoding === 'utf16be') {
    content.swap16()
  }
  return Buffer.concat([Buffer.from(bomFor(encoding)), content])
}

function decodeForTest(bytes: Buffer, encoding: 'utf8-bom' | 'utf16le' | 'utf16be'): string {
  const content = bytes.subarray(bomFor(encoding).length)
  if (encoding === 'utf8-bom') {
    return content.toString('utf8')
  }
  const decoded = Buffer.from(content)
  if (encoding === 'utf16be') {
    decoded.swap16()
  }
  return decoded.toString('utf16le')
}

function bomFor(encoding: 'utf8-bom' | 'utf16le' | 'utf16be'): number[] {
  if (encoding === 'utf8-bom') {
    return [239, 187, 191]
  }
  return encoding === 'utf16le' ? [255, 254] : [254, 255]
}

function quotePosix(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}
