import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes,verify} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {buildInfo} from './build-info.mjs'
import {publish,signingKey,platforms} from './publish-r2-release.mjs'

function fixture(t,patch={}) {
  const dir = mkdtempSync(join(tmpdir(),'offlook-'))
  t.after(()=>rmSync(dir,{recursive:true}))
  const seed = randomBytes(32).toString('base64')
  const key = signingKey(seed)
  const env = {GITHUB_SHA:'a'.repeat(40),OFFLOOK_FEED_BASE:'https://example.com/',
    OFFLOOK_UPDATE_SIGNING_KEY:seed,OFFLOOK_UPDATE_PUBLIC_KEY:key.active}
  execFileSync('python3',['-I','-c',`
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]+'/macos-arm64.zip','w') as z:
    for p in ['MacOS/OfflookDesktop','MacOS/offlook','MacOS/offlook-updater','Resources/build.json']:
        z.writestr('Offlook.app/Contents/'+p,sys.argv[2])
with zipfile.ZipFile(sys.argv[1]+'/windows-x64.zip','w') as z:
    for p in ['offlook.exe','offlook-cli.exe','offlook-updater.exe','resources/build.json']:
        z.writestr(p,sys.argv[3])
`,dir,JSON.stringify(buildInfo(env)),JSON.stringify({...buildInfo(env),...patch})])
  return {dir,key,env}
}

test('dry run signs both complete ZIPs without R2 access',async t=>{
  const {env,dir,key} = fixture(t)
  const summary = await publish(env,dir,true,{get:assert.fail,put:assert.fail})
  assert.ok(summary.dryRun)
  for (const platform of platforms) {
    const latest = JSON.parse(readFileSync(join(dir,'dry-run','latest-'+platform+'.json')))
    const {release,signature} = latest.signed
    const data = Buffer.from(release,'base64')
    assert.ok(verify(null,data,key.publicKey,Buffer.from(signature,'base64')))
    assert.equal(latest.file,'releases/0.2.0/'+JSON.parse(data).file)
    assert.equal(latest.versionCode,200)
  }
})

test('a mismatched key or stale archive stops both platforms before upload',async t=>{
  for (const patch of [{updateKeys:{active:randomBytes(32).toString('base64')}},{build:1},{feedBase:''}]) {
    const {env,dir} = fixture(t,patch)
    await assert.rejects(publish(env,dir,false,{get:assert.fail}),/does not pin|wrong/)
  }
  assert.throws(()=>buildInfo({GITHUB_SHA:'a'.repeat(40),OFFLOOK_BUILD_NUMBER:'0'}))
  assert.throws(()=>buildInfo({GITHUB_SHA:'a'.repeat(40),OFFLOOK_VERSION:'../1'}))
})

test('R2 preflight rejects overwrites and regressions, and all archives precede either latest',async t=>{
  const {dir,env} = fixture(t)
  const writes = []
  const store = {put:name=>writes.push(name),get:()=>({versionCode:200})}
  await assert.rejects(publish(env,dir,false,store),/increase/)
  store.get = name=>name.endsWith('.zip') ? true : null
  await assert.rejects(publish(env,dir,false,store),/Immutable/)
  assert.equal(writes.length,0)
  store.get = name=>name.endsWith('.zip') ? null : {versionCode:199}
  await assert.rejects(publish(env,dir,false,{...store,put:name=>{
    assert.ok(name.endsWith('.zip'))
    if (name.includes('windows')) throw Error('upload failed')
  }}),/upload failed/)
  const summary = await publish(env,dir,false,store)
  assert.deepEqual(writes,[...summary.archives,...summary.feeds])
  assert.equal(summary.archives.length,3)
})

test('manual rehearsals work without production keys, publishing never falls back', async t => {
  const {dir} = fixture(t)
  const env = {PATH:process.env.PATH,GITHUB_OUTPUT:join(dir,'plan'),GITHUB_SHA:'a'.repeat(40),
    GITHUB_REF:'refs/heads/main',INPUT_VERSION:'0.3.0',INPUT_BUILD:'300'}
  const plan = () => execFileSync(process.execPath,['scripts/release/prepare.mjs'],{env,stdio:'pipe'})
  plan()
  assert.match(readFileSync(env.GITHUB_OUTPUT,'utf8'),/nonce=[a-f0-9]{64}/)
  env.PUBLISH='true'
  assert.throws(plan,/Production publishing/)
  env.GITHUB_REF='refs/tags/v0.3.0'
  assert.throws(plan,/Production publishing/)
})
