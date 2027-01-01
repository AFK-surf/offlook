import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {scanPE,validatePE,validateMsix,resolveTargets,sign,verify,credentials,childEnv,PUBLISHER} from './sign-win.mjs'

test('scan every PE, including nested executables, reject malformed inputs', t => {
  const dir = mkdtempSync(join(tmpdir(),'offlook-'))
  t.after(()=>rmSync(dir,{recursive:true}))
  mkdirSync(join(dir,'sub'))
  const data = Buffer.alloc(200)
  data.write('MZ')
  data.writeUInt32LE(64,60)
  data.write('PE',64)
  data.writeUInt16LE(0x20b,88)
  for (const name of ['a.exe','sub/b.DLL','ignore.txt']) writeFileSync(join(dir,name),data)
  assert.deepEqual(scanPE(dir),[join(dir,'a.exe'),join(dir,'sub/b.DLL')])
  writeFileSync(join(dir,'bad.exe'),'')
  assert.throws(()=>scanPE(dir),/Invalid PE/)
})

test('resolveTargets supports explicit --files batches including PE32 NSIS stubs', t => {
  const dir = mkdtempSync(join(tmpdir(),'offlook-files-'))
  t.after(()=>rmSync(dir,{recursive:true}))
  const pe32 = Buffer.alloc(200)
  pe32.write('MZ')
  pe32.writeUInt32LE(64,60)
  pe32.write('PE',64)
  pe32.writeUInt16LE(0x10b,88)
  const pe64 = Buffer.from(pe32)
  pe64.writeUInt16LE(0x20b,88)
  const setup = join(dir,'Offlook-Setup.exe')
  const app = join(dir,'offlook.exe')
  writeFileSync(setup,pe32)
  writeFileSync(app,pe64)
  assert.equal(validatePE(setup),setup)
  assert.deepEqual(resolveTargets(['--files',setup,app,setup]),[setup,app].sort())
  assert.throws(()=>resolveTargets(['--files']),/at least one target/)
  const bad = join(dir,'bad.bin')
  writeFileSync(bad,'not-a-pe')
  assert.throws(()=>resolveTargets(['--files',bad]),/Invalid PE/)

  const msix = join(dir,'windows-x64.msix')
  execFileSync('python3',['-I','-c',`
import sys, zipfile
with zipfile.ZipFile(sys.argv[1],'w') as z:
    z.writestr('AppxManifest.xml','<Package/>')
`,msix])
  assert.equal(validateMsix(msix),msix)
  assert.deepEqual(resolveTargets(['--files',setup,msix]),[setup,msix].sort())

  const badZip = join(dir,'no-manifest.msix')
  execFileSync('python3',['-I','-c',`
import sys, zipfile
with zipfile.ZipFile(sys.argv[1],'w') as z:
    z.writestr('other.txt','x')
`,badZip])
  assert.throws(()=>validateMsix(badZip),/Invalid MSIX/)
  const notZip = join(dir,'corrupt.msix')
  writeFileSync(notZip,'not-a-zip')
  assert.throws(()=>validateMsix(notZip),/Invalid MSIX/)
})

const env = {CERTUM_SIMPLYSIGN_USER:'demo@example.com',CERTUM_SIMPLYSIGN_TOTP_SECRET:'otpauth://totp/test?secret=ab-cd',
  GH_TOKEN:'fixture',OFFLOOK_JSIGN_JAR:'test.jar',OFFLOOK_UPDATE_SIGNING_KEY:'private',Path:'bin'}
const valid = {status:'Valid',timestamp:true,publisher:PUBLISHER}
const report = row => ({status:0,stdout:JSON.stringify([row])})

test('fail closed without both credentials and strip credentials from tools', async () => {
  assert.equal(credentials(env),'demo@example.com|ABCD')
  assert.deepEqual(childEnv(env),{Path:'bin'})
  await assert.rejects(sign(['a.exe'],{}),/credentials/)
  assert.throws(()=>credentials({...env,CERTUM_SIMPLYSIGN_USER:''}))
  assert.throws(()=>credentials({...env,CERTUM_SIMPLYSIGN_TOTP_SECRET:'invalid!'}))
})

test('timestamp, status, count and exact publisher are mandatory', () => {
  for (const patch of [{timestamp:false},{status:'Unknown'},{publisher:PUBLISHER+' Ltd'}]) {
    assert.throws(()=>verify(['a'],env,()=>report({...valid,...patch})))
  }
  assert.throws(()=>verify(['a','b'],env,()=>report(valid)))
  verify(['a'],{...env,OFFLOOK_WIN_SIGN_PUBLISHER:'Other'},()=>report({...valid,publisher:'Other'}))

  const subject = 'CN=Open Source Developer Peng Xiao, O=Open Source Developer, L=Singapore, C=SG'
  verify(['out/windows-x64.msix'],env,()=>report({...valid,subject,manifestPublisher:subject}))
  assert.throws(()=>verify(['out/windows-x64.msix'],env,()=>report({...valid,subject,manifestPublisher:'CN=Other'})),/AppxManifest Publisher/)
  assert.throws(()=>verify(['out/windows-x64.msix'],env,()=>report({...valid,subject,manifestPublisher:null})),/AppxManifest Publisher/)
})

test('retry in the next TOTP window then verify without secrets', async () => {
  const delays = []
  await sign(['app.exe'],env,(cmd,args,opts)=>{
    assert.ok(!args.join(' ').includes('ABCD'))
    assert.ok(!opts.env.CERTUM_SIMPLYSIGN_TOTP_SECRET)
    if (cmd === 'java') {
      assert.ok(args.includes('CERTUMCLOUD') && args.includes('RFC3161'))
      assert.equal(opts.env.OFFLOOK_JSIGN_PASS,credentials(env))
      return {status:delays.length ? 0 : 1}
    }
    assert.ok(!opts.env.OFFLOOK_JSIGN_PASS)
    return report(valid)
  },ms=>delays.push(ms))
  assert.deepEqual(delays,[35000])
})
