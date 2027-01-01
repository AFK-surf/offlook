import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes,verify} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {buildInfo} from './build-info.mjs'
import {publish,signingKey,platforms,rehearsal} from './publish-release.mjs'

function fixture(t,patch={},dryRun=false) {
  const dir = mkdtempSync(join(tmpdir(),'offlook-'))
  t.after(()=>rmSync(dir,{recursive:true}))
  const nonce = randomBytes(32).toString('hex')
  const seed = dryRun ? rehearsal({OFFLOOK_TEST_NONCE:nonce}).OFFLOOK_UPDATE_SIGNING_KEY : randomBytes(32).toString('base64')
  const key = signingKey(seed)
  const env = {GITHUB_SHA:'a'.repeat(40),PUBLISH:String(!dryRun),OFFLOOK_TEST_NONCE:dryRun ? nonce : '',
    OFFLOOK_FEED_BASE:dryRun ? 'https://offlook.invalid' : 'https://example.com/',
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

test('dry run signs both complete ZIPs without GitHub access',async t=>{
  const {env,dir,key} = fixture(t,{},true)
  const summary = await publish(env,dir,true,{get:assert.fail,gh:assert.fail})
  assert.ok(summary.dryRun)
  for (const platform of platforms) {
    const latest = JSON.parse(readFileSync(join(dir,'dry-run','latest-'+platform+'.json')))
    const {release,signature} = latest.signed
    const data = Buffer.from(release,'base64')
    assert.ok(verify(null,data,key.publicKey,Buffer.from(signature,'base64')))
    assert.equal(latest.file,JSON.parse(data).file)
    assert.equal(latest.file,platform==='macos-arm64'?'Offlook-0.2.0-macos-arm64.zip':'Offlook-0.2.0-windows-x64-build200.zip')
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

test('production defaults to GitHub Releases and rejects rehearsal URLs',t=>{
  const {env} = fixture(t)
  delete env.OFFLOOK_FEED_BASE
  assert.equal(buildInfo(env).feedBase,'https://github.com/AFK-surf/offlook/releases/latest/download')
  for (const url of ['http://example.com','https://test.invalid/','https://example.invalid./test']) {
    assert.throws(()=>buildInfo({...env,OFFLOOK_FEED_BASE:url}))
  }
  assert.equal(buildInfo({...env,PUBLISH:'false'}).feedBase,'')
})

test('published versions, mismatched tags and non-increasing builds block the entire draft',async t=>{
  const {dir,env} = fixture(t)
  const current = 'releases/tags/v0.2.0'
  const objects = {[current]:{id:1},'releases?per_page=100':[]}
  const client = {gh:assert.fail,get:path=>objects[path] ?? null}
  const attempt = () => publish(env,dir,false,client)
  await assert.rejects(attempt(),/already exists/)
  delete objects[current]
  objects['git/ref/tags/v0.2.0'] = {}
  objects['commits/v0.2.0'] = {sha:'b'.repeat(40)}
  await assert.rejects(attempt(),/another commit/)
  objects['commits/v0.2.0'].sha = env.GITHUB_SHA
  objects['releases/latest'] = {assets:platforms.map((p,id)=>({id,name:'latest-'+p+'.json'}))}
  objects['releases/assets/0'] = {versionCode:201}
  objects['releases/assets/1'] = {versionCode:200}
  await assert.rejects(attempt(),/increase for latest-macos/)
  objects['releases/assets/0'].versionCode = 199
  await assert.rejects(attempt(),/increase for latest-windows/)
  objects['releases/assets/1'] = {}
  await assert.rejects(attempt(),/increase for latest-windows/)
})

test('a same-tag draft blocks creation even when the by-tag endpoint returns 404',async t=>{
  const {dir,env} = fixture(t)
  const draft = {tag_name:'v0.2.0',draft:true}
  for (const first of [[draft],Array(100).fill({tag_name:'v0.1.0'})]) {
    const pages = {'releases?per_page=100':first,'releases?per_page=100&page=2':[draft]}
    const client = {get:path=>pages[path] ?? null,gh:assert.fail}
    await assert.rejects(publish(env,dir,false,client),/Release or draft already exists: v0\.2\.0/)
  }
})

test('only a complete draft becomes latest, including on the first release',async t=>{
  const {dir,env} = fixture(t)
  const tag = 'v0.2.0'
  const client = {}
  const run = () => publish(env,dir,false,client)
  for (const stop of [1,2,3,4,0]) {
    const calls = []
    client.get = path=>path==='releases?per_page=100' ? (calls.length ? [{tag_name:tag,draft:true}] : []) : null
    client.gh = (...args) => {
      calls.push(args)
      if (calls.length===stop) throw Error('interrupted')
    }
    if (stop) {
      await assert.rejects(run(),/interrupted/)
      assert.equal(calls.filter(([cmd])=>cmd==='edit').length,stop===4?1:0)
      if (stop===1) assert.equal(calls.length,1)
      else assert.deepEqual(calls.at(-1),['delete',tag,'--yes'])
      continue
    }
    const summary = await run()
    const files = names=>names.map(name=>join(dir,'release',name))
    assert.equal(calls.length,4)
    assert.equal(calls[0][0],'create')
    assert.ok(calls[0].includes('--draft') && calls[0].includes(env.GITHUB_SHA))
    assert.deepEqual(calls[1],['upload',tag,...files([...summary.archives,'SHA256SUMS.txt'])])
    assert.deepEqual(calls[2],['upload',tag,...files(summary.feeds)])
    assert.deepEqual(calls[3],['edit',tag,'--draft=false','--latest'])
    const sums = readFileSync(join(dir,'release','SHA256SUMS.txt'),'utf8')
    for (const name of summary.feeds) {
      const feed = JSON.parse(readFileSync(join(dir,'release',name)))
      assert.ok(sums.includes(feed.sha256+'  '+feed.file+'\n'))
      assert.equal(readFileSync(join(dir,'release',feed.file)).length,feed.size)
    }
  }
})

test('a lost publish response never deletes a release that is already live',async t=>{
  const {dir,env} = fixture(t)
  let published = false
  const client = {
    get:path=>path==='releases?per_page=100' ? (published ? [{tag_name:'v0.2.0',draft:false}] : []) : null,
    gh:cmd=>{
      if (cmd==='delete') published = false
      if (cmd==='edit') { published = true; throw Error('lost response') }
    }
  }
  await assert.rejects(publish(env,dir,false,client),/lost response/)
  assert.ok(published)
})

test('manual rehearsals work without production keys, publishing never falls back', async t => {
  const {dir,env:production} = fixture(t)
  const env = {PATH:process.env.PATH,GITHUB_OUTPUT:join(dir,'plan'),GITHUB_SHA:'a'.repeat(40),
    GITHUB_REF:'refs/heads/main',INPUT_VERSION:'0.3.0',INPUT_BUILD:'300'}
  const plan = () => execFileSync(process.execPath,['scripts/release/prepare.mjs'],{env,stdio:'pipe'})
  plan()
  assert.match(readFileSync(env.GITHUB_OUTPUT,'utf8'),/nonce=[a-f0-9]{64}/)
  env.PUBLISH='true'
  assert.throws(plan,/Production publishing/)
  env.GITHUB_REF='refs/tags/v0.3.0'
  assert.throws(plan,/Production publishing/)
  env.OFFLOOK_UPDATE_PUBLIC_KEY=production.OFFLOOK_UPDATE_PUBLIC_KEY
  env.OFFLOOK_UPDATE_SIGNING_KEY=production.OFFLOOK_UPDATE_SIGNING_KEY
  plan()
  assert.match(readFileSync(env.GITHUB_OUTPUT,'utf8'),/version=0\.3\.0\nbuild=300\nnonce=\n$/)
})

test('a fully configured environment still rehearses with an isolated URL and fresh key', async t => {
  const {dir,env:production} = fixture(t)
  const env = {...production, PATH:process.env.PATH, PUBLISH:'false', INPUT_VERSION:'0.3.0', INPUT_BUILD:'300',
    GITHUB_REF:'refs/heads/main', GITHUB_OUTPUT:join(dir,'plan'), GITHUB_ENV:join(dir,'output'),
    GH_TOKEN:'test', OFFLOOK_UPDATE_NEXT_PUBLIC_KEY:production.OFFLOOK_UPDATE_PUBLIC_KEY}
  const run = name => execFileSync(process.execPath,['scripts/release/'+name+'.mjs'],{env,stdio:'pipe'})
  run('prepare')
  env.OFFLOOK_TEST_NONCE = readFileSync(env.GITHUB_OUTPUT,'utf8').match(/^nonce=([a-f0-9]{64})$/m)[1]
  run('configure-build')
  const config = readFileSync(env.GITHUB_ENV,'utf8')
  assert.match(config,/^OFFLOOK_FEED_BASE=https:\/\/offlook\.invalid$/m)
  assert.match(config,/^OFFLOOK_UPDATE_NEXT_PUBLIC_KEY=$/m)
  const testKey = config.match(/^OFFLOOK_UPDATE_PUBLIC_KEY=(.+)$/m)[1]
  assert.notEqual(testKey,production.OFFLOOK_UPDATE_PUBLIC_KEY)
  assert.equal(testKey,rehearsal(env).OFFLOOK_UPDATE_PUBLIC_KEY)
  assert.equal(rehearsal(env).GH_TOKEN,undefined)
  // No nonce must never silently select the production key in either step.
  env.OFFLOOK_TEST_NONCE = ''
  assert.throws(()=>run('configure-build'),/rehearsal nonce/)
  await assert.rejects(publish(env,dir,true),/rehearsal nonce/)
  env.OFFLOOK_UPDATE_SIGNING_KEY = 'unusable'
  run('prepare')
  const nonces = readFileSync(env.GITHUB_OUTPUT,'utf8').match(/^nonce=.+$/gm)
  assert.equal(new Set(nonces).size,2)
})
