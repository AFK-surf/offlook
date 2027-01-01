import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_INSTALL_DIR,
  UNINSTALL_REG_KEY,
  escapeNsisPath,
  escapeNsisString,
  generateNsisScript,
  installerFilename,
  viProductVersion,
} from './win-installer.mjs'

test('escapeNsisString and escapeNsisPath prevent directive and variable injection', () => {
  assert.equal(escapeNsisString('Offlook $1 "Pro"'), 'Offlook $$1 $\\"Pro$\\"')
  assert.equal(escapeNsisPath('C:\\Users\\A$B\\out\\Release'), 'C:\\Users\\A$$B\\out\\Release')
  assert.throws(() => escapeNsisString('line1\nExecWait "evil"'), /control/)
  assert.throws(() => escapeNsisString('a\rb'), /control/)
  assert.throws(() => escapeNsisString('a\0b'), /control/)
  assert.throws(() => escapeNsisPath('C:\\bad"quote\\file.exe'), /forbidden/)
  assert.throws(() => escapeNsisPath('C:\\bad\nline'), /forbidden/)
  assert.throws(() => escapeNsisPath('   '), /non-empty/)
})

test('viProductVersion and installerFilename validate semver and build bounds', () => {
  assert.equal(viProductVersion('0.2.0', 200), '0.2.0.200')
  assert.equal(viProductVersion('1.2.3', 70000), '1.2.3.4464')
  assert.equal(installerFilename('0.2.0'), 'Offlook-Setup-0.2.0-windows-x64.exe')
  assert.throws(() => viProductVersion('0.2', 1), /Invalid semantic version/)
  assert.throws(() => viProductVersion('0.2.0', -1), /Invalid build number/)
  assert.throws(() => viProductVersion('70000.0.0', 1), /exceeds 65535/)
  assert.throws(() => installerFilename('../0.2.0'), /Invalid semantic version/)
})

test('outer NSIS script installs per-user into LocalAppData\\Programs\\Offlook with signed Uninstall.exe', () => {
  const nsi = generateNsisScript({
    mode: 'outer',
    version: '0.2.1',
    build: 205,
    publisher: 'AFK-surf',
    sourceDir: 'C:\\work\\a$b\\out\\Release',
    iconPath: 'C:\\work\\a$b\\out\\Release\\offlook.ico',
    outFile: 'C:\\work\\a$b\\out\\Offlook-Setup-0.2.1-windows-x64.exe',
    signedUninstallerPath: 'C:\\work\\a$b\\out\\stage\\Uninstall.exe',
  })

  assert.match(nsi, /^Unicode True$/m)
  assert.match(nsi, /^RequestExecutionLevel user$/m)
  assert.match(nsi, /^SetCompressor \/SOLID lzma$/m)
  assert.ok(nsi.includes(`InstallDir "${DEFAULT_INSTALL_DIR}"`))
  assert.ok(nsi.includes(`InstallDirRegKey HKCU "${UNINSTALL_REG_KEY}" "InstallLocation"`))
  assert.ok(nsi.includes('!define MUI_ICON "C:\\work\\a$$b\\out\\Release\\offlook.ico"'))
  assert.ok(nsi.includes('File "C:\\work\\a$$b\\out\\Release\\offlook.exe"'))
  assert.ok(nsi.includes('File "C:\\work\\a$$b\\out\\Release\\offlook-cli.exe"'))
  assert.ok(nsi.includes('File "C:\\work\\a$$b\\out\\Release\\offlook-updater.exe"'))
  assert.ok(nsi.includes('SetOutPath "$INSTDIR\\resources"'))
  assert.ok(nsi.includes('File "C:\\work\\a$$b\\out\\Release\\resources\\build.json"'))
  assert.ok(nsi.includes('File "/oname=Uninstall.exe" "C:\\work\\a$$b\\out\\stage\\Uninstall.exe"'))
  assert.ok(!nsi.includes('WriteUninstaller'))
  assert.ok(!nsi.includes('Section "Uninstall"'))
  assert.ok(nsi.includes('CreateShortcut "$SMPROGRAMS\\Offlook.lnk" "$INSTDIR\\offlook.exe" "" "$INSTDIR\\offlook.exe" 0'))
  assert.ok(nsi.includes('CreateShortcut "$DESKTOP\\Offlook.lnk" "$INSTDIR\\offlook.exe" "" "$INSTDIR\\offlook.exe" 0'))
  assert.ok(nsi.includes(`WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayName" "Offlook"`))
  assert.ok(nsi.includes(`WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayVersion" "0.2.1"`))
  assert.ok(nsi.includes(`WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "Publisher" "AFK-surf"`))
  assert.ok(nsi.includes(`WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayIcon" "$INSTDIR\\offlook.exe,0"`))
  assert.ok(nsi.includes(`WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "UninstallString" '"$INSTDIR\\Uninstall.exe"'`))
  assert.ok(nsi.includes(`WriteRegDWORD HKCU "${UNINSTALL_REG_KEY}" "NoModify" 1`))
  assert.ok(nsi.includes(`WriteRegDWORD HKCU "${UNINSTALL_REG_KEY}" "NoRepair" 1`))
  assert.ok(nsi.includes(`WriteRegDWORD HKCU "${UNINSTALL_REG_KEY}" "EstimatedSize" "$0"`))
  assert.ok(nsi.includes('!define MUI_FINISHPAGE_RUN "$INSTDIR\\offlook.exe"'))
  assert.ok(nsi.includes('Function StopRunningOfflook'))
  assert.ok(nsi.includes('Function CheckTargetsLocked'))
  assert.ok(nsi.includes('SetFileAttributes "$INSTDIR\\offlook.exe" NORMAL'))
  assert.ok(nsi.includes('SetFileAttributes "$INSTDIR\\offlook-cli.exe" NORMAL'))
  assert.ok(nsi.includes('SetFileAttributes "$INSTDIR\\offlook-updater.exe" NORMAL'))
  assert.ok(nsi.includes('Delete "$INSTDIR\\.invar-installed-files"'))
  assert.ok(nsi.includes('Delete "$INSTDIR\\.invar-build-id"'))
  assert.ok(nsi.includes('SetEnvironmentVariableW(w "OFFLOOK_STOP_DIR"'))
  assert.ok(nsi.includes('Abort "Offlook executables in $INSTDIR are still in use'))
  assert.doesNotMatch(nsi, /taskkill/i)
  const encodedMatches = [...nsi.matchAll(/-EncodedCommand ([A-Za-z0-9+/=]+)/g)]
  assert.equal(encodedMatches.length, 2)
  for (const [, b64] of encodedMatches) {
    const ps = Buffer.from(b64, 'base64').toString('utf16le')
    assert.ok(ps.includes('$env:OFFLOOK_STOP_DIR'))
    assert.ok(ps.includes('StartsWith($prefix'))
    assert.ok(ps.includes('offlook.exe') && ps.includes('offlook-cli.exe') && ps.includes('offlook-updater.exe'))
  }
})

test('inner NSIS script generates standalone Uninstall.exe that never deletes user mail data', () => {
  const nsi = generateNsisScript({
    mode: 'inner',
    version: '0.2.1',
    build: 205,
    iconPath: 'C:\\work\\offlook.ico',
    outFile: 'C:\\work\\stage\\make-uninstaller.exe',
    uninstallerOut: 'C:\\work\\stage\\Uninstall.exe',
  })

  assert.match(nsi, /^SetCompress off$/m)
  assert.ok(nsi.includes('!define MUI_ICON "C:\\work\\offlook.ico"'))
  assert.ok(nsi.includes('!define MUI_UNICON "C:\\work\\offlook.ico"'))
  assert.ok(nsi.includes('WriteUninstaller "C:\\work\\stage\\Uninstall.exe"'))
  assert.ok(nsi.includes('Function un.StopRunningOfflook'))
  assert.ok(nsi.includes('Function un.CheckTargetsLocked'))
  assert.ok(nsi.includes('Section "Uninstall"'))
  assert.ok(nsi.includes('Delete "$INSTDIR\\offlook.exe"'))
  assert.ok(nsi.includes('Delete "$INSTDIR\\offlook-cli.exe"'))
  assert.ok(nsi.includes('Delete "$INSTDIR\\offlook-updater.exe"'))
  assert.ok(nsi.includes('Delete "$INSTDIR\\.invar-installed-files"'))
  assert.ok(nsi.includes('Delete "$INSTDIR\\.invar-build-id"'))
  assert.ok(nsi.includes('Delete "$INSTDIR\\resources\\build.json"'))
  assert.ok(nsi.includes('RMDir "$INSTDIR\\resources"'))
  assert.ok(nsi.includes('Delete "$INSTDIR\\Uninstall.exe"'))
  assert.ok(nsi.includes('RMDir "$INSTDIR"'))
  assert.ok(nsi.includes('Delete "$SMPROGRAMS\\Offlook.lnk"'))
  assert.ok(nsi.includes('Delete "$DESKTOP\\Offlook.lnk"'))
  assert.ok(nsi.includes(`DeleteRegKey HKCU "${UNINSTALL_REG_KEY}"`))
  // Fail-closed Abort before deleting anything; never use global taskkill, RMDir /r, or touch %LOCALAPPDATA%\Offlook.
  assert.ok(nsi.includes('Abort "Offlook executables in $INSTDIR are still in use'))
  assert.doesNotMatch(nsi, /taskkill/i)
  assert.doesNotMatch(nsi, /RMDir\s+\/r/i)
  assert.doesNotMatch(nsi, /\$LOCALAPPDATA\\Offlook/i)
})

test('single mode emits both install and uninstall sections cleanly', () => {
  const nsi = generateNsisScript({
    mode: 'single',
    version: '0.2.1',
    build: 205,
    sourceDir: 'C:\\work\\Release',
    iconPath: 'C:\\work\\Release\\offlook.ico',
    outFile: 'C:\\work\\Offlook-Setup-0.2.1-windows-x64.exe',
  })

  assert.ok(nsi.includes('WriteUninstaller "$INSTDIR\\Uninstall.exe"'))
  assert.ok(nsi.includes('Section "Uninstall"'))
  assert.ok(nsi.includes('!define MUI_UNICON "C:\\work\\Release\\offlook.ico"'))
})
