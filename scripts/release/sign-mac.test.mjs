import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

// Exercise the real shell control flow without touching a user's keychains.
function sign(t,status,legacy=false) {
  const dir = mkdtempSync(join(tmpdir(),'offlook sign-'))
  t.after(()=>rmSync(dir,{recursive:true}))
  const bin = join(dir,'scripts/release')
  mkdirSync(bin,{recursive:true})
  mkdirSync(join(dir,'out/build/Offlook.app/Contents/MacOS'),{recursive:true})
  copyFileSync('scripts/release/sign-mac.sh',join(bin,'sign-mac.sh'))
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
  mock('codesign','[[ $(umask) == 0022 ]]; echo "sign ${!#}" >> "$LOG"')
  mock('ditto','touch "${!#}"')
  mock('xcrun',`
echo "$1 $2" >> "$LOG"
case "$1 $2" in
  "notarytool submit") if [[ "$STATUS" == Error ]]; then exit 1; fi ;;
  "notarytool log") echo "submission log $3" ;;
  "stapler staple") [[ $(umask) == 0022 ]] ;;
esac`)
  mock('plutil','if [[ "$2" == status ]]; then echo "$STATUS"; else echo 12345678-1234-1234-1234-123456789012; fi')
  mock('spctl','echo assessed >> "$LOG"')
  const env = {PATH:bin+':/usr/bin:/bin',TMPDIR:dir,LOG:join(dir,'log'),STATUS:status,LEGACY:String(legacy),
    ASC_PRIVATE_KEY_B64:'fixture',ASC_KEY_ID:'test',ASC_ISSUER_ID:'test',
    ...(legacy?{MACOS_DEVELOPER_ID_KEYCHAIN_B64_1:'a',MACOS_DEVELOPER_ID_KEYCHAIN_B64_2:'b',KEYCHAIN_PASSWORD_AFK:'fixture'}:
      {MAC_DEVELOPER_P12_B64:'fixture',MAC_DEVELOPER_P12_PASSWORD:'fixture',MAC_SIGNING_SHA1:'A'.repeat(40)})}
  const result = spawnSync('/bin/bash',[join(bin,'sign-mac.sh'),'--notarize'],{env,encoding:'utf8',timeout:10000})
  const log = readFileSync(env.LOG,'utf8')
  assert.match(log,/unlock-keychain\nlist-keychains\nmounted/)
  assert.match(log,/restored\ndelete-keychain\n$/)
  return {...result,log}
}

test('mount before identity lookup, repair missing intermediates and staple a readable ticket',t=>{
  const r = sign(t,'Accepted')
  assert.equal(r.status,0,r.stderr)
  assert.match(r.log,/find-identity\nimport\nDeveloperIDCA.cer\nimport\nDeveloperIDG2CA.cer\nfind-identity/)
  assert.match(r.log,/offlook-updater\nsign .*offlook\nsign .*OfflookDesktop\nsign .*Offlook.app\n/)
  assert.match(r.log,/stapler staple\nstapler validate\nassessed/)
})

test('legacy keychain, rejected notarization and submit errors restore search order',t=>{
  for (const failure of ['Invalid','Error']) {
    const r = sign(t,failure,true)
    assert.equal(r.status,1)
    assert.match(r.stderr,/submission log 12345678/)
    assert.doesNotMatch(r.log,/\.cer|stapler/)
  }
})
