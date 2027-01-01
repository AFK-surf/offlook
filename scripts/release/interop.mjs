// Exercise both manifest paths with a fresh, in-memory signing key on every Pion test run.
import {randomBytes} from 'node:crypto'
import {signingKey,makeFeed,platforms} from './publish-r2-release.mjs'
const key = signingKey(randomBytes(32).toString('base64'))
const meta = {version:'0.3.0',build:300,channel:'stable'}
const result = {key:key.active}
for (const platform of platforms) {
  const feed = makeFeed(meta,platform,Buffer.from(platform),key)
  result[platform] = JSON.stringify(feed)
  result[platform+'-changed'] = JSON.stringify({...feed,versionCode:301})
}
console.log(JSON.stringify(result))
