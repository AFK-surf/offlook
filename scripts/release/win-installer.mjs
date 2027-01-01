import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {validatePE} from './sign-win.mjs'

export const DEFAULT_INSTALL_DIR = '$LOCALAPPDATA\\Programs\\Offlook'
export const UNINSTALL_REG_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Offlook'
export const DEFAULT_PUBLISHER = 'AFK-surf'
export const MANAGED_EXES = ['offlook.exe', 'offlook-cli.exe', 'offlook-updater.exe']

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export function escapeNsisString(value) {
  if (typeof value !== 'string') throw Error('NSIS string must be a string')
  if (/[\x00-\x1f\x7f]/.test(value)) throw Error('NSIS string contains control characters')
  return value.replace(/\$/g, () => '$$').replace(/"/g, () => '$\\"')
}

export function escapeNsisPath(value) {
  if (typeof value !== 'string' || !value.trim()) throw Error('NSIS path must be a non-empty string')
  if (/[\x00-\x1f\x7f"]/.test(value)) throw Error('NSIS path contains forbidden characters')
  return value.replace(/\$/g, () => '$$')
}

export function viProductVersion(version, build = 0) {
  if (!SEMVER_RE.test(version)) throw Error('Invalid semantic version: ' + version)
  const parts = version.split('.').map(Number)
  const b = Number(build)
  if (!Number.isSafeInteger(b) || b < 0) throw Error('Invalid build number: ' + build)
  if (parts.some(n => n > 65535)) throw Error('Version component exceeds 65535: ' + version)
  return [...parts, b & 0xffff].join('.')
}

export function installerFilename(version) {
  if (!SEMVER_RE.test(version)) throw Error('Invalid semantic version: ' + version)
  return 'Offlook-Setup-' + version + '-windows-x64.exe'
}

function psEncodedCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64')
}

// Scoped strictly to processes whose ExecutablePath lies inside $env:OFFLOOK_STOP_DIR (never kills portable copies elsewhere).
const PS_STOP_GRACEFUL = psEncodedCommand([
  '$dir = $env:OFFLOOK_STOP_DIR',
  'if (-not $dir) { exit 0 }',
  '$prefix = [IO.Path]::GetFullPath($dir).TrimEnd("\\", "/") + "\\"',
  '$names = @("offlook.exe", "offlook-cli.exe", "offlook-updater.exe")',
  'Get-CimInstance Win32_Process -Filter "Name=\'offlook.exe\' OR Name=\'offlook-cli.exe\' OR Name=\'offlook-updater.exe\'" -ErrorAction SilentlyContinue | Where-Object {',
  '  $_.ExecutablePath -and [IO.Path]::GetFullPath($_.ExecutablePath).StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -and',
  '  ($names -contains [IO.Path]::GetFileName($_.ExecutablePath).ToLowerInvariant())',
  '} | ForEach-Object {',
  '  try {',
  '    $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue',
  '    if ($p -and $p.MainWindowHandle -ne 0) { [void]$p.CloseMainWindow() }',
  '  } catch {}',
  '}',
].join('\n'))

const PS_STOP_FORCE = psEncodedCommand([
  '$dir = $env:OFFLOOK_STOP_DIR',
  'if (-not $dir) { exit 0 }',
  '$prefix = [IO.Path]::GetFullPath($dir).TrimEnd("\\", "/") + "\\"',
  '$names = @("offlook.exe", "offlook-cli.exe", "offlook-updater.exe")',
  'Get-CimInstance Win32_Process -Filter "Name=\'offlook.exe\' OR Name=\'offlook-cli.exe\' OR Name=\'offlook-updater.exe\'" -ErrorAction SilentlyContinue | Where-Object {',
  '  $_.ExecutablePath -and [IO.Path]::GetFullPath($_.ExecutablePath).StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -and',
  '  ($names -contains [IO.Path]::GetFileName($_.ExecutablePath).ToLowerInvariant())',
  '} | ForEach-Object {',
  '  try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {}',
  '}',
].join('\n'))

function checkTargetsLockedFunction(prefix = '') {
  const fn = prefix + 'CheckTargetsLocked'
  const lines = [
    `Function ${fn}`,
    '  StrCpy $R0 0',
  ]
  for (const exe of MANAGED_EXES) {
    const nextLbl = 'chk_next_' + exe.replace(/[^a-z0-9]/gi, '_')
    lines.push(
      `  IfFileExists "$INSTDIR\\${exe}" 0 ${nextLbl}`,
      `  SetFileAttributes "$INSTDIR\\${exe}" NORMAL`,
      '  ClearErrors',
      `  FileOpen $0 "$INSTDIR\\${exe}" a`,
      '  IfErrors chk_locked',
      '  FileClose $0',
      `${nextLbl}:`,
    )
  }
  lines.push(
    '  Return',
    'chk_locked:',
    '  StrCpy $R0 1',
    'FunctionEnd',
  )
  return lines
}

function stopRunningFunction(prefix = '') {
  const fn = prefix + 'StopRunningOfflook'
  const checkFn = prefix + 'CheckTargetsLocked'
  return [
    ...checkTargetsLockedFunction(prefix),
    '',
    `Function ${fn}`,
    `  Call ${checkFn}`,
    '  IntCmp $R0 0 stop_done',
    '',
    '  ; Prefer native 64-bit PowerShell when running under 32-bit WoW64 NSIS.',
    '  StrCpy $4 "$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe"',
    '  IfFileExists "$WINDIR\\Sysnative\\WindowsPowerShell\\v1.0\\powershell.exe" 0 +2',
    '    StrCpy $4 "$WINDIR\\Sysnative\\WindowsPowerShell\\v1.0\\powershell.exe"',
    '  StrCpy $5 "$INSTDIR"',
    '  System::Call \'Kernel32::SetEnvironmentVariableW(w "OFFLOOK_STOP_DIR", w r5)\'',
    '',
    `  nsExec::ExecToStack '"$4" -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${PS_STOP_GRACEFUL}'`,
    '  Pop $1',
    '  Pop $2',
    '  StrCpy $3 0',
    'stop_wait_graceful:',
    `  Call ${checkFn}`,
    '  IntCmp $R0 0 stop_cleanup',
    '  IntCmp $3 15 stop_try_force',
    '  Sleep 200',
    '  IntOp $3 $3 + 1',
    '  Goto stop_wait_graceful',
    'stop_try_force:',
    `  nsExec::ExecToStack '"$4" -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${PS_STOP_FORCE}'`,
    '  Pop $1',
    '  Pop $2',
    '  StrCpy $3 0',
    'stop_wait_force:',
    `  Call ${checkFn}`,
    '  IntCmp $R0 0 stop_cleanup',
    '  IntCmp $3 15 stop_still_locked',
    '  Sleep 200',
    '  IntOp $3 $3 + 1',
    '  Goto stop_wait_force',
    'stop_still_locked:',
    '  System::Call \'Kernel32::SetEnvironmentVariableW(w "OFFLOOK_STOP_DIR", i 0)\'',
    '  Abort "Offlook executables in $INSTDIR are still in use. Please close Offlook and retry."',
    'stop_cleanup:',
    '  System::Call \'Kernel32::SetEnvironmentVariableW(w "OFFLOOK_STOP_DIR", i 0)\'',
    'stop_done:',
    'FunctionEnd',
  ]
}

function uninstallSection() {
  return [
    ...stopRunningFunction('un.'),
    '',
    'Section "Uninstall"',
    '  SetShellVarContext current',
    '  Call un.StopRunningOfflook',
    '',
    '  ; Only delete installed application files and Invar updater markers; never touch %LOCALAPPDATA%\\Offlook user data.',
    '  Delete "$INSTDIR\\offlook.exe"',
    '  Delete "$INSTDIR\\offlook-cli.exe"',
    '  Delete "$INSTDIR\\offlook-updater.exe"',
    '  Delete "$INSTDIR\\.invar-installed-files"',
    '  Delete "$INSTDIR\\.invar-build-id"',
    '  Delete "$INSTDIR\\resources\\build.json"',
    '  RMDir "$INSTDIR\\resources"',
    '  Delete "$INSTDIR\\Uninstall.exe"',
    '  RMDir "$INSTDIR"',
    '',
    '  Delete "$SMPROGRAMS\\Offlook.lnk"',
    '  Delete "$DESKTOP\\Offlook.lnk"',
    `  DeleteRegKey HKCU "${UNINSTALL_REG_KEY}"`,
    'SectionEnd',
  ]
}

export function generateNsisScript(opts) {
  const mode = opts.mode || 'single'
  if (!['inner', 'outer', 'single'].includes(mode)) throw Error('Unknown NSIS mode: ' + mode)
  const version = opts.version
  const build = opts.build ?? 0
  const viVer = viProductVersion(version, build)
  const publisher = escapeNsisString(opts.publisher || DEFAULT_PUBLISHER)
  const verStr = escapeNsisString(version)
  const icon = escapeNsisPath(opts.iconPath)

  const header = [
    '; Generated by scripts/release/win-installer.mjs',
    'Unicode True',
    'Name "Offlook"',
    'RequestExecutionLevel user',
    mode === 'inner' ? 'SetCompress off' : 'SetCompressor /SOLID lzma',
    '',
    `VIProductVersion "${viVer}"`,
    'VIAddVersionKey "ProductName" "Offlook"',
    `VIAddVersionKey "CompanyName" "${publisher}"`,
    'VIAddVersionKey "FileDescription" "Offlook Setup"',
    `VIAddVersionKey "FileVersion" "${viVer}"`,
    `VIAddVersionKey "ProductVersion" "${verStr}"`,
    '',
    '!include "MUI2.nsh"',
  ]

  if (mode === 'inner') {
    const innerOut = escapeNsisPath(opts.outFile)
    const uninstOut = escapeNsisPath(opts.uninstallerOut)
    return [
      ...header,
      `OutFile "${innerOut}"`,
      `!define MUI_ICON "${icon}"`,
      `!define MUI_UNICON "${icon}"`,
      '!insertmacro MUI_PAGE_INSTFILES',
      '!insertmacro MUI_UNPAGE_CONFIRM',
      '!insertmacro MUI_UNPAGE_INSTFILES',
      '!insertmacro MUI_LANGUAGE "English"',
      '',
      'Function .onInit',
      '  SetSilent silent',
      `  WriteUninstaller "${uninstOut}"`,
      '  SetErrorLevel 0',
      '  Quit',
      'FunctionEnd',
      '',
      'Section "Dummy"',
      'SectionEnd',
      '',
      ...uninstallSection(),
      '',
    ].join('\n')
  }

  const outFile = escapeNsisPath(opts.outFile)
  const srcDir = escapeNsisPath(opts.sourceDir).replace(/[\\/]+$/, '')
  const signedUninst = mode === 'outer' ? escapeNsisPath(opts.signedUninstallerPath) : null

  const lines = [
    ...header,
    '!include "FileFunc.nsh"',
    `OutFile "${outFile}"`,
    `InstallDir "${DEFAULT_INSTALL_DIR}"`,
    `InstallDirRegKey HKCU "${UNINSTALL_REG_KEY}" "InstallLocation"`,
    '',
    `!define MUI_ICON "${icon}"`,
    ...(mode === 'single' ? [`!define MUI_UNICON "${icon}"`] : []),
    '!define MUI_ABORTWARNING',
    '!define MUI_FINISHPAGE_RUN "$INSTDIR\\offlook.exe"',
    '!define MUI_FINISHPAGE_RUN_TEXT "Launch Offlook"',
    '!insertmacro MUI_PAGE_WELCOME',
    '!insertmacro MUI_PAGE_DIRECTORY',
    '!insertmacro MUI_PAGE_INSTFILES',
    '!insertmacro MUI_PAGE_FINISH',
    ...(mode === 'single'
      ? ['!insertmacro MUI_UNPAGE_CONFIRM', '!insertmacro MUI_UNPAGE_INSTFILES']
      : []),
    '!insertmacro MUI_LANGUAGE "English"',
    '',
    ...stopRunningFunction(''),
    '',
    'Section "Offlook" SecMain',
    '  SetShellVarContext current',
    '  Call StopRunningOfflook',
    '',
    '  ; Clear stale Invar portable updater markers before overwriting binaries.',
    '  Delete "$INSTDIR\\.invar-installed-files"',
    '  Delete "$INSTDIR\\.invar-build-id"',
    '',
    '  SetOutPath "$INSTDIR"',
    `  File "${srcDir}\\offlook.exe"`,
    `  File "${srcDir}\\offlook-cli.exe"`,
    `  File "${srcDir}\\offlook-updater.exe"`,
    '  SetOutPath "$INSTDIR\\resources"',
    `  File "${srcDir}\\resources\\build.json"`,
    '  SetOutPath "$INSTDIR"',
    ...(signedUninst
      ? [`  File "/oname=Uninstall.exe" "${signedUninst}"`]
      : ['  WriteUninstaller "$INSTDIR\\Uninstall.exe"']),
    '',
    '  CreateShortcut "$SMPROGRAMS\\Offlook.lnk" "$INSTDIR\\offlook.exe" "" "$INSTDIR\\offlook.exe" 0',
    '  CreateShortcut "$DESKTOP\\Offlook.lnk" "$INSTDIR\\offlook.exe" "" "$INSTDIR\\offlook.exe" 0',
    '',
    `  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayName" "Offlook"`,
    `  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayVersion" "${verStr}"`,
    `  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "Publisher" "${publisher}"`,
    `  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayIcon" "$INSTDIR\\offlook.exe,0"`,
    `  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "InstallLocation" "$INSTDIR"`,
    `  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "UninstallString" '"$INSTDIR\\Uninstall.exe"'`,
    `  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "QuietUninstallString" '"$INSTDIR\\Uninstall.exe" /S'`,
    `  WriteRegDWORD HKCU "${UNINSTALL_REG_KEY}" "NoModify" 1`,
    `  WriteRegDWORD HKCU "${UNINSTALL_REG_KEY}" "NoRepair" 1`,
    '  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2',
    '  IntFmt $0 "0x%08X" $0',
    `  WriteRegDWORD HKCU "${UNINSTALL_REG_KEY}" "EstimatedSize" "$0"`,
    'SectionEnd',
  ]

  if (mode === 'single') {
    lines.push('', ...uninstallSection())
  }
  lines.push('')
  return lines.join('\n')
}

export function findMakensis(env = process.env) {
  const candidates = [
    env.MAKENSIS,
    'C:\\Program Files (x86)\\NSIS\\makensis.exe',
    'C:\\Program Files\\NSIS\\makensis.exe',
  ].filter(Boolean)
  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }
  return 'makensis'
}

function readBuildMeta(releaseDir) {
  const infoPath = join(releaseDir, 'resources', 'build.json')
  if (!existsSync(infoPath)) throw Error('Missing build metadata: ' + infoPath)
  const meta = JSON.parse(readFileSync(infoPath, 'utf8'))
  const iconPath = join(releaseDir, 'offlook.ico')
  if (!existsSync(iconPath)) throw Error('Missing icon file: ' + iconPath)
  for (const bin of MANAGED_EXES) {
    validatePE(join(releaseDir, bin))
  }
  return {version: meta.version, build: meta.build, iconPath}
}

function runMakensis(nsiPath, env = process.env) {
  const bin = findMakensis(env)
  const res = spawnSync(bin, ['/V2', nsiPath], {stdio: 'inherit', timeout: 120000})
  if (res.error) throw Error('Failed to launch makensis (' + bin + '): ' + res.error.message)
  if (res.status !== 0) throw Error('makensis failed with exit code ' + res.status)
}

export function prepareUninstaller(releaseDir, stageDir, env = process.env) {
  const absRelease = resolve(releaseDir)
  const absStage = resolve(stageDir)
  mkdirSync(absStage, {recursive: true})
  const {version, build, iconPath} = readBuildMeta(absRelease)
  const innerExe = join(absStage, 'make-uninstaller.exe')
  const uninstallerOut = join(absStage, 'Uninstall.exe')
  const nsiPath = join(absStage, 'make-uninstaller.nsi')
  const script = generateNsisScript({
    mode: 'inner',
    version,
    build,
    publisher: env.OFFLOOK_WIN_PUBLISHER?.trim() || DEFAULT_PUBLISHER,
    iconPath,
    outFile: innerExe,
    uninstallerOut,
  })
  writeFileSync(nsiPath, script, 'utf8')
  runMakensis(nsiPath, env)
  const gen = spawnSync(innerExe, ['/S'], {stdio: 'inherit', timeout: 60000})
  if (gen.error) throw Error('Failed to run make-uninstaller.exe: ' + gen.error.message)
  if (gen.status !== 0) throw Error('make-uninstaller.exe failed with exit code ' + gen.status)
  validatePE(uninstallerOut)
  return uninstallerOut
}

export function buildInstaller(releaseDir, outFile, opts = {}, env = process.env) {
  const absRelease = resolve(releaseDir)
  const absOut = resolve(outFile)
  mkdirSync(dirname(absOut), {recursive: true})
  const {version, build, iconPath} = readBuildMeta(absRelease)
  const signedUninst = opts.signedUninstallerPath ? resolve(opts.signedUninstallerPath) : null
  if (signedUninst) validatePE(signedUninst)
  const nsiPath = join(dirname(absOut), 'offlook-installer.nsi')
  const script = generateNsisScript({
    mode: signedUninst ? 'outer' : 'single',
    version,
    build,
    publisher: env.OFFLOOK_WIN_PUBLISHER?.trim() || DEFAULT_PUBLISHER,
    iconPath,
    sourceDir: absRelease,
    outFile: absOut,
    signedUninstallerPath: signedUninst,
  })
  writeFileSync(nsiPath, script, 'utf8')
  runMakensis(nsiPath, env)
  validatePE(absOut)
  return absOut
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === '--prepare-uninstaller' && rest.length === 2) {
    const out = prepareUninstaller(rest[0], rest[1])
    console.log('win-installer.mjs: generated ' + out)
  } else if (cmd === '--build' && (rest.length === 2 || (rest.length === 4 && rest[2] === '--signed-uninstaller'))) {
    const out = buildInstaller(rest[0], rest[1], {signedUninstallerPath: rest[3]})
    console.log('win-installer.mjs: built ' + out)
  } else {
    throw Error('Usage: win-installer.mjs --prepare-uninstaller <releaseDir> <stageDir> | --build <releaseDir> <outFile> [--signed-uninstaller <path>]')
  }
}
