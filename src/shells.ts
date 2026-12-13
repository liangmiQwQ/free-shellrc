import type { Markers } from './transform.ts'

export type Shell = 'bash' | 'zsh' | 'fish' | 'powershell' | 'pwsh'

export function createManagedBlock(
  shell: Shell,
  command: string,
  launcherPath: string,
  profilePath: string,
  restartPath: string,
  cleanupPath: string,
  markers: Markers,
  lineEnding: string
): string {
  const powerShell = shell === 'powershell' || shell === 'pwsh'
  const quote = powerShell ? quotePowerShell : shell === 'fish' ? quoteFish : quotePosix
  const args = [cleanupPath, profilePath, markers.packageName, launcherPath, restartPath].map(quote)
  const block = {
    command: command.replaceAll(/\r\n|\n|\r/g, lineEnding),
    helper: args.join(' '),
    launcher: quote(launcherPath),
    paths: quote(`${cleanupPath}.paths`),
    restart: quote(restartPath)
  }
  const lines = powerShell
    ? createPowerShellLines(block)
    : shell === 'fish'
      ? createFishLines(block)
      : createPosixLines(block)
  const warning = `# Please do not edit the comments \`${markers.start}\`, \`${markers.end}\` and the script between them, which probably makes ${markers.packageName}'s feature broken.`
  return [markers.start, warning, ...lines, markers.end, ''].join(lineEnding)
}

interface Block {
  command: string
  helper: string
  launcher: string
  paths: string
  restart: string
}

function createPosixLines({ command, helper, launcher, paths, restart }: Block): string[] {
  return [
    '__free_shellrc_available() {',
    '  local entry manifest',
    `  { [ -f ${launcher} ] || [ -L ${launcher} ]; } || return 1`,
    `  [ -f ${paths} ] && {`,
    '    IFS= read -r entry && IFS= read -r manifest &&',
    '      [ -f "$entry" ] && [ -f "$manifest" ]',
    `  } 2>/dev/null < ${paths}`,
    '}',
    `if __free_shellrc_available || command node ${helper} >/dev/null 2>&1; then`,
    `  if [ -f ${restart} ]; then command rm -f -- ${restart} >/dev/null 2>&1 || true; fi`,
    command,
    'fi',
    'unset -f __free_shellrc_available'
  ]
}

function createFishLines({ command, helper, launcher, paths, restart }: Block): string[] {
  return [
    'if begin',
    `  begin; test -f ${launcher}; or test -L ${launcher}; end`,
    `  and test -f ${paths}`,
    '  and begin',
    '    read -l entry; and read -l manifest',
    '    and test -f "$entry"; and test -f "$manifest"',
    `  end 2>/dev/null < ${paths}`,
    `end; or command node ${helper} >/dev/null 2>&1`,
    `  test -f ${restart}; and command rm -f -- ${restart} >/dev/null 2>&1; or true`,
    command,
    'end'
  ]
}

function createPowerShellLines({ command, helper, launcher, paths, restart }: Block): string[] {
  return [
    'if (& {',
    '  try {',
    `    $launcher = Get-Item -LiteralPath ${launcher} -Force -ErrorAction Stop`,
    `    $unixMode = $launcher.PSObject.Properties['UnixMode']`,
    `    $file = ($launcher -is [IO.FileInfo]) -and ((-not $unixMode) -or ($launcher.UnixMode -like '-*'))`,
    `    if ($file -or $launcher.LinkType -eq 'SymbolicLink') {`,
    `      $paths = [IO.File]::ReadAllLines(${paths})`,
    '      if ($paths.Length -eq 2 -and [IO.File]::Exists($paths[0]) -and [IO.File]::Exists($paths[1])) { return $true }',
    '    }',
    '  } catch {}',
    '  try {',
    `    & node ${helper} *> $null`,
    '    return $LASTEXITCODE -eq 0',
    '  } catch { return $false }',
    '}) {',
    `  if ([IO.File]::Exists(${restart})) {`,
    `    Remove-Item -LiteralPath ${restart} -Force -ErrorAction Ignore`,
    '  }',
    command,
    '}'
  ]
}

function quotePosix(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

function quoteFish(value: string): string {
  return `'${value.replaceAll('\\', String.raw`\\`).replaceAll("'", String.raw`\'`)}'`
}

function quotePowerShell(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}
