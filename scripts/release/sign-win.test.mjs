import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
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

  // Construct a ZIP64 MSIX matching makeappx.exe (0xFFFFFFFF / 0xFFFF sentinels in 32-bit EOCD + ZIP64 EOCD & Locator).
  function makeZip64Msix(srcPath, dstPath) {
    const src = readFileSync(srcPath)
    const eocd = src.length - 22
    assert.equal(src.readUInt32LE(eocd), 0x06054b50)
    const count = src.readUInt16LE(eocd + 10)
    const cdSize = src.readUInt32LE(eocd + 12)
    const cdOffset = src.readUInt32LE(eocd + 16)
    const prefix = src.subarray(0, eocd)
    const z64Eocd = Buffer.alloc(56)
    z64Eocd.writeUInt32LE(0x06064b50, 0)
    z64Eocd.writeBigUInt64LE(44n, 4)
    z64Eocd.writeUInt16LE(45, 12)
    z64Eocd.writeUInt16LE(45, 14)
    z64Eocd.writeBigUInt64LE(BigInt(count), 24)
    z64Eocd.writeBigUInt64LE(BigInt(count), 32)
    z64Eocd.writeBigUInt64LE(BigInt(cdSize), 40)
    z64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48)
    const z64Loc = Buffer.alloc(20)
    z64Loc.writeUInt32LE(0x07064b50, 0)
    z64Loc.writeBigUInt64LE(BigInt(prefix.length), 8)
    z64Loc.writeUInt32LE(1, 16)
    const eocd32 = Buffer.alloc(22)
    eocd32.writeUInt32LE(0x06054b50, 0)
    eocd32.writeUInt16LE(0xffff, 8)
    eocd32.writeUInt16LE(0xffff, 10)
    eocd32.writeUInt32LE(0xffffffff, 12)
    eocd32.writeUInt32LE(0xffffffff, 16)
    const out = Buffer.concat([prefix, z64Eocd, z64Loc, eocd32])
    writeFileSync(dstPath, out)
    return out
  }

  const msix64 = join(dir,'windows-x64-zip64.msix')
  const msix64Buf = makeZip64Msix(msix, msix64)
  assert.equal(validateMsix(msix64), msix64)
  assert.deepEqual(resolveTargets(['--files',setup,msix64]),[setup,msix64].sort())

  // CLI --validate mode exits 0 on valid PE + ZIP64 MSIX batch and fails on invalid targets.
  execFileSync(process.execPath, ['scripts/release/sign-win.mjs', '--validate', '--files', setup, msix64], {stdio: 'pipe'})
  assert.throws(() => execFileSync(process.execPath, ['scripts/release/sign-win.mjs', '--validate', '--files', bad], {stdio: 'pipe'}))

  // ZIP64 without AppxManifest.xml is rejected.
  const badZip64 = join(dir,'no-manifest-zip64.msix')
  makeZip64Msix(badZip, badZip64)
  assert.throws(()=>validateMsix(badZip64),/Invalid MSIX/)

  // Tampered ZIP64 Locator signature is rejected.
  const badLoc = join(dir,'bad-loc-zip64.msix')
  const badLocBuf = Buffer.from(msix64Buf)
  badLocBuf.writeUInt32LE(0xdeadbeef, badLocBuf.length - 42)
  writeFileSync(badLoc, badLocBuf)
  assert.throws(()=>validateMsix(badLoc),/Invalid MSIX/)

  // Tampered ZIP64 EOCD signature is rejected.
  const badZ64 = join(dir,'bad-z64-zip64.msix')
  const badZ64Buf = Buffer.from(msix64Buf)
  badZ64Buf.writeUInt32LE(0xdeadbeef, badZ64Buf.length - 98)
  writeFileSync(badZ64, badZ64Buf)
  assert.throws(()=>validateMsix(badZ64),/Invalid MSIX/)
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
