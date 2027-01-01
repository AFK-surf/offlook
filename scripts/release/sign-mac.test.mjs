import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

// Exercise the real shell control flow without touching a user's keychains.
function sign(t,status,legacy=false,dmgStatus=status) {
  const dir = mkdtempSync(join(tmpdir(),'offlook sign-'))
  t.after(()=>rmSync(dir,{recursive:true}))
  const bin = join(dir,'scripts/release')
  mkdirSync(bin,{recursive:true})
  mkdirSync(join(dir,'out/build/Offlook.app/Contents/MacOS'),{recursive:true})
  copyFileSync('scripts/release/sign-mac.sh',join(bin,'sign-mac.sh'))
  copyFileSync('scripts/release/build-dmg.sh',join(bin,'build-dmg.sh'))
  function mock(name,body) {
    writeFileSync(join(bin,name),'#!/bin/bash\nset -eu\n'+body+'\n',{mode:0o755})
  }
  mock('security',`
echo "$1" >> "$LOG"
case "$1" in
  list-keychains)
    if [[ $# == 3 ]]; then
      printf '    "/first with spaces"  \\n    "/second"\\n'
    else
      shift 4
      if [[ $# == 3 ]]; then [[ -f "$1" ]]; shift; echo mounted >> "$LOG"
      else echo restored >> "$LOG"; fi
      [[ $# == 2 && "$1" == "/first with spaces" && "$2" == "/second" ]]
    fi ;;
  create-keychain) touch "$4" ;;
  import) basename "$2" >> "$LOG" ;;
  find-identity)
    if [[ "$LEGACY" == true ]] || grep -q '^DeveloperIDG2CA.cer$' "$LOG"; then
      echo '1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: Test (D9AAN3VJK8)"'
    fi ;;
esac`)
  mock('base64','[[ $(umask) == 0077 ]]; cat')
  mock('curl','[[ "$1 $2 $3" == "--fail --silent --show-error" ]]; touch "$8"')
  mock('codesign','[[ $(umask) == 0022 ]]; echo "codesign $1 ${!#}" >> "$LOG"')
  mock('ditto','if [[ "$1" == "-c" ]]; then touch "${!#}"; else mkdir -p "$2"; fi')
  mock('hdiutil',`
echo "hdiutil $1 \${!#}" >> "$LOG"
if [[ "$1" == create ]]; then
  printf 'dummy-dmg-content' > "\${!#}"
fi`)
  mock('xcrun',`
echo "$1 $2 $(basename "$3")" >> "$LOG"
case "$1 $2" in
  "notarytool submit")
    if [[ "$3" == *.dmg ]]; then
      echo "$DMG_STATUS" > "$TMPDIR/last-status"
      if [[ "$DMG_STATUS" == Error ]]; then exit 1; fi
    else
      echo "$STATUS" > "$TMPDIR/last-status"
      if [[ "$STATUS" == Error ]]; then exit 1; fi
    fi ;;
  "notarytool log") echo "submission log $3" ;;
  "stapler staple") [[ $(umask) == 0022 ]] ;;
esac`)
  mock('plutil','if [[ "$2" == status ]]; then cat "$TMPDIR/last-status"; else echo 12345678-1234-1234-1234-123456789012; fi')
  mock('spctl','echo "assessed $3 $(basename "${!#}")" >> "$LOG"')
  const env = {PATH:bin+':/usr/bin:/bin',TMPDIR:dir,LOG:join(dir,'log'),STATUS:status,DMG_STATUS:dmgStatus,LEGACY:String(legacy),
    ASC_PRIVATE_KEY_B64:'fixture',ASC_KEY_ID:'test',ASC_ISSUER_ID:'test',
    ...(legacy?{MACOS_DEVELOPER_ID_KEYCHAIN_B64_1:'a',MACOS_DEVELOPER_ID_KEYCHAIN_B64_2:'b',KEYCHAIN_PASSWORD_AFK:'fixture'}:
      {MAC_DEVELOPER_P12_B64:'fixture',MAC_DEVELOPER_P12_PASSWORD:'fixture',MAC_SIGNING_SHA1:'A'.repeat(40)})}
  const result = spawnSync('/bin/bash',[join(bin,'sign-mac.sh'),'--notarize'],{env,encoding:'utf8',timeout:10000})
  const log = readFileSync(env.LOG,'utf8')
  assert.match(log,/unlock-keychain\nlist-keychains\nmounted/)
  assert.match(log,/restored\ndelete-keychain\n$/)
  return {...result,log,dir}
}

test('sign, notarize and staple both Offlook.app (ZIP) and Offlook-mac.dmg',t=>{
  const r = sign(t,'Accepted')
  assert.equal(r.status,0,r.stderr)
  assert.match(r.log,/find-identity\nimport\nDeveloperIDCA.cer\nimport\nDeveloperIDG2CA.cer\nfind-identity/)
  assert.match(r.log,/offlook-updater\ncodesign --keychain .*offlook\ncodesign --keychain .*OfflookDesktop\ncodesign --keychain .*Offlook.app\n/)
  assert.match(r.log,/notarytool submit submit\.zip\nstapler staple Offlook\.app\nstapler validate Offlook\.app\nassessed execute Offlook\.app/)
  assert.match(r.log,/hdiutil create .*out\.dmg\ncodesign --keychain .*Offlook-mac\.dmg\ncodesign --verify .*Offlook-mac\.dmg\nnotarytool submit Offlook-mac\.dmg\nstapler staple Offlook-mac\.dmg\nstapler validate Offlook-mac\.dmg\nassessed open Offlook-mac\.dmg/)
  assert.ok(existsSync(join(r.dir,'out/build/Offlook-mac.zip')))
  assert.ok(existsSync(join(r.dir,'out/build/Offlook-mac.dmg')))
})

test('legacy keychain, rejected app or DMG notarization restore search order',t=>{
  for (const failure of ['Invalid','Error']) {
    const r = sign(t,failure,true)
    assert.equal(r.status,1)
    assert.match(r.stderr,/submission log 12345678/)
    assert.doesNotMatch(r.log,/\.cer|stapler/)
  }
  const dmgFail = sign(t,'Accepted',false,'Invalid')
  assert.equal(dmgFail.status,1)
  assert.match(dmgFail.stderr,/Offlook-mac\.dmg/)
  assert.match(dmgFail.stderr,/submission log 12345678/)
  assert.ok(!existsSync(join(dmgFail.dir,'out/build/Offlook-mac.zip')))
  assert.ok(!existsSync(join(dmgFail.dir,'out/build/Offlook-mac.dmg')))
})

test('without --require-signing, sign-mac.sh never unlocks keychains even when real-format secrets are in env',t=>{
  const dir = mkdtempSync(join(tmpdir(),'offlook-dry-sign-'))
  t.after(()=>rmSync(dir,{recursive:true}))
  const bin = join(dir,'scripts/release')
  mkdirSync(bin,{recursive:true})
  mkdirSync(join(dir,'out/build/Offlook.app/Contents/MacOS'),{recursive:true})
  copyFileSync('scripts/release/sign-mac.sh',join(bin,'sign-mac.sh'))
  for (const tool of ['security','codesign','xcrun','hdiutil']) {
    writeFileSync(join(bin,tool),'#!/bin/bash\necho "FORBIDDEN '+tool+'" >> "$LOG"\nexit 99\n',{mode:0o755})
  }
  const logFile = join(dir,'forbidden.log')
  const env = {
    PATH: bin + ':/usr/bin:/bin',
    TMPDIR: dir,
    LOG: logFile,
    MACOS_DEVELOPER_ID_KEYCHAIN_B64_1: 'ZmFrZS1rZXljaGFpbi0x',
    MACOS_DEVELOPER_ID_KEYCHAIN_B64_2: 'ZmFrZS1rZXljaGFpbi0y',
    KEYCHAIN_PASSWORD_AFK: 'fixture-pass',
    MAC_DEVELOPER_P12_B64: 'ZmFrZS1wMTI=',
    MAC_DEVELOPER_P12_PASSWORD: 'fixture-p12-pass',
    MAC_SIGNING_SHA1: 'A'.repeat(40),
  }
  const res = spawnSync('/bin/bash',[join(bin,'sign-mac.sh')],{env,encoding:'utf8',timeout:10000})
  assert.equal(res.status,0,res.stderr)
  assert.match(res.stdout,/Dry run \(--require-signing not set\)/)
  assert.ok(!existsSync(logFile),'must never invoke security, codesign, xcrun, or hdiutil without --require-signing')
})
