import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'

const scriptPath = join(dirname(fileURLToPath(import.meta.url)),'build-dmg.sh')

function runBuildDmg(t,hdiutilBody) {
  const dir = mkdtempSync(join(tmpdir(),'offlook-build-dmg-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))

  const bin = join(dir,'bin')
  const app = join(dir,'Offlook.app')
  const dmgOut = join(dir,'out','Offlook-mac.dmg')
  const callsFile = join(dir,'calls.log')
  const sleepFile = join(dir,'sleep.log')
  const countFile = join(dir,'count')
  const metaFile = join(dir,'meta.log')
  const staleFile = join(dir,'stale.log')

  mkdirSync(bin,{recursive:true})
  mkdirSync(join(app,'Contents','MacOS'),{recursive:true})

  writeFileSync(join(bin,'ditto'),'#!/bin/bash\nset -eu\nmkdir -p "$2"\n',{mode:0o755})
  writeFileSync(join(bin,'sleep'),'#!/bin/bash\nset -eu\necho "$1" >> "$SLEEP_LOG"\n',{mode:0o755})
  writeFileSync(join(bin,'hdiutil'),`#!/bin/bash
set -eu
count=0
if [[ -f "$COUNT_FILE" ]]; then
  count=$(cat "$COUNT_FILE")
fi
count=$((count + 1))
echo "$count" > "$COUNT_FILE"
echo "hdiutil $1 #$count" >> "$CALLS_LOG"

out="\${!#}"
if [[ -e "$out" ]]; then
  echo "stale:$count" >> "$STALE_LOG"
fi

stage=""
prev=""
for arg in "$@"; do
  if [[ "$prev" == "-srcfolder" ]]; then
    stage="$arg"
    break
  fi
  prev="$arg"
done
if [[ -n "$stage" && -e "$stage/.metadata_never_index" ]]; then
  echo "present:$count" >> "$META_LOG"
fi

${hdiutilBody}
`,{mode:0o755})

  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    TMPDIR: dir,
    CALLS_LOG: callsFile,
    SLEEP_LOG: sleepFile,
    COUNT_FILE: countFile,
    META_LOG: metaFile,
    STALE_LOG: staleFile,
  }

  const res = spawnSync('/bin/bash',[scriptPath,app,dmgOut,'Offlook'],{env,encoding:'utf8',timeout:10000})
  const readOrEmpty = p => existsSync(p) ? readFileSync(p,'utf8') : ''
  return {
    ...res,
    dmgOut,
    calls: readOrEmpty(callsFile).trim().split('\n').filter(Boolean),
    sleeps: readOrEmpty(sleepFile).trim().split('\n').filter(Boolean),
    metas: readOrEmpty(metaFile).trim().split('\n').filter(Boolean),
    stales: readOrEmpty(staleFile).trim().split('\n').filter(Boolean),
  }
}

test('retries hdiutil create on Resource busy and succeeds on 3rd attempt',t=>{
  const r = runBuildDmg(t,`
if (( count < 3 )); then
  printf 'partial' > "$out"
  echo "hdiutil: create failed - Resource busy" >&2
  exit 1
fi
printf 'fake-dmg' > "$out"
`)
  assert.equal(r.status,0,r.stderr)
  assert.equal(r.stdout,`build-dmg.sh: ${r.dmgOut} (8 bytes)\n`)
  assert.equal(readFileSync(r.dmgOut,'utf8'),'fake-dmg')
  assert.equal(r.calls.length,3)
  assert.deepEqual(r.sleeps,['1','2'])
  assert.deepEqual(r.stales,[])
  assert.deepEqual(r.metas,['present:1','present:2','present:3'])
})

test('fails immediately without retry on non-Resource-busy error and forwards stderr',t=>{
  const r = runBuildDmg(t,`
echo "hdiutil: create failed - Permission denied" >&2
exit 2
`)
  assert.equal(r.status,2)
  assert.match(r.stderr,/hdiutil: create failed - Permission denied/)
  assert.equal(r.calls.length,1)
  assert.deepEqual(r.sleeps,[])
  assert.ok(!existsSync(r.dmgOut))
})

test('gives up after 5 consecutive Resource busy failures and forwards stderr',t=>{
  const r = runBuildDmg(t,`
echo "hdiutil: create failed - Resource busy (attempt $count)" >&2
exit 1
`)
  assert.equal(r.status,1)
  assert.match(r.stderr,/hdiutil: create failed - Resource busy \(attempt 5\)/)
  assert.equal(r.calls.length,5)
  assert.deepEqual(r.sleeps,['1','2','4','4'])
  assert.ok(!existsSync(r.dmgOut))
})
